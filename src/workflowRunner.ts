import {
  type AccountInfo,
  isLocalFoldersAccount,
  listAccountInfos,
  mergeOrganisePlans,
  type OrganisePlan,
  type OrganiseResult,
  planOrganiseFolder,
  resolveFolderPath,
} from "./emailOrganising";
import type { AgenticProgress } from "./llmConnection";
import { getPluginOptions } from "./optionsParams";
import { generateReport, type ReportRequest } from "./reportGeneration";
import {
  getWorkflowRunTimes,
  LAST_RESULT_KEY,
  reportStepTitle,
  updateWorkflowRunTimes,
  type Workflow,
  type WorkflowOrganiseOutcome,
  type WorkflowReportOutcome,
  type WorkflowReportStep,
  type WorkflowRunResult,
} from "./workflows";

/**
 * Workflow runs, in two phases split by the combined organise review:
 * 1. {@link startWorkflowRun} plans every organise step (classification only). If anything would move, the
 *    run state is persisted and the review popup opens; the background may be suspended meanwhile.
 * 2. {@link resumeWorkflowRun} records what the review did (applied or skipped) and runs the reports.
 * Without planned moves, phase 2 follows immediately.
 */

/** A run waiting for its combined review; persisted because the background may be suspended meanwhile. */
export interface WorkflowRunState {
  runId: string;
  workflowId: string;
  workflowName: string;
  startedAt: string;
  organise: WorkflowOrganiseOutcome[];
  reports: WorkflowReportStep[];
}

/** Callbacks into the background UI (toolbar progress, popups). */
export interface WorkflowRunUi {
  onStatus(text: string): void | Promise<void>;
  /** Open the combined review for `plan`; the run continues via {@link resumeWorkflowRun}. */
  openReview(plan: OrganisePlan, sourceLabels: string[], run: WorkflowRunState): Promise<void>;
  showResults(result: WorkflowRunResult): Promise<void>;
}

export type WorkflowRunOutcome = "awaiting-review" | "finished" | "aborted";

// storage.session survives background suspension but is cleared on restart; fall back to storage.local.
const runStore = () => browser.storage.session ?? browser.storage.local;
const runStateKey = (runId: string) => `workflowRun:${runId}`;

async function saveRunState(state: WorkflowRunState): Promise<void> {
  await runStore().set({ [runStateKey(state.runId)]: state });
}

/** Load and remove a pending run, so a review can only resume it once. */
async function takeRunState(runId: string): Promise<WorkflowRunState | undefined> {
  const key = runStateKey(runId);
  const stored = await runStore().get(key);
  const state = stored?.[key] as WorkflowRunState | undefined;
  if (state) await runStore().remove(key);
  return state;
}

function isAbortError(e: unknown): boolean {
  return (e as Error)?.name === "AbortError";
}

function folderLabel(accounts: AccountInfo[], accountId: string, path: string): string {
  const account = accounts.find((a) => a.id === accountId);
  return `${account?.name ?? accountId} / ${path}`;
}

/** Plan every organise step, then open the combined review or go straight on to the reports. */
export async function startWorkflowRun(
  workflow: Workflow,
  signal: AbortSignal,
  ui: WorkflowRunUi,
): Promise<WorkflowRunOutcome> {
  const accounts = await listAccountInfos();
  const state: WorkflowRunState = {
    runId: crypto.randomUUID(),
    workflowId: workflow.id,
    workflowName: workflow.name,
    startedAt: new Date().toISOString(),
    organise: [],
    reports: workflow.reports,
  };
  // Recorded at the start so a failing or cancelled scheduled run is not retried over and over.
  await updateWorkflowRunTimes(workflow.id, { lastStartedAt: state.startedAt });
  const plans: OrganisePlan[] = [];
  const sourceLabels: string[] = [];
  const total = workflow.organise.length;

  for (const [index, step] of workflow.organise.entries()) {
    if (signal.aborted) return "aborted";
    const label = folderLabel(accounts, step.folder.accountId, step.folder.path);
    const status = (percent: number) => ui.onStatus(`Organise ${label} (${index + 1}/${total}) ${percent}%`);
    try {
      const folder = await resolveFolderPath(step.folder.path, step.folder.accountId);
      if (!folder) {
        state.organise.push({ label, status: "error", error: "Folder not found." });
        continue;
      }
      await status(0);
      const plan = await planOrganiseFolder(folder, signal, status, true);
      // Planning stops early on abort and returns what it has; never review a partial plan.
      if (signal.aborted) return "aborted";
      if (!plan || plan.entries.length === 0) {
        state.organise.push({ label, status: "empty" });
        continue;
      }
      state.organise.push({ label, status: "planned", planned: plan.entries.length, sourceIndex: plans.length });
      plans.push(plan);
      sourceLabels.push(label);
    } catch (e) {
      if (isAbortError(e) || signal.aborted) return "aborted";
      console.error(`WORKFLOW: organise step ${label} failed`, e);
      state.organise.push({ label, status: "error", error: (e as Error).message });
    }
  }

  if (plans.length > 0) {
    await saveRunState(state);
    await ui.openReview(mergeOrganisePlans(plans), sourceLabels, state);
    return "awaiting-review";
  }
  return runReports(state, signal, ui);
}

/**
 * Continue a run after its review: `results` are the per-source tallies of the applied moves (index-
 * aligned with the combined plan's sources), or null when the review was cancelled and nothing moved.
 * Returns undefined when the run is unknown (already resumed, or lost to a restart).
 */
export async function resumeWorkflowRun(
  runId: string,
  results: OrganiseResult[] | null,
  signal: AbortSignal,
  ui: WorkflowRunUi,
): Promise<WorkflowRunOutcome | undefined> {
  const state = await takeRunState(runId);
  if (!state) {
    console.warn(`WORKFLOW: run ${runId} is no longer pending`);
    return undefined;
  }
  for (const outcome of state.organise) {
    if (outcome.status !== "planned") continue;
    if (results === null) {
      outcome.status = "skipped";
    } else {
      outcome.status = "applied";
      outcome.result = results[outcome.sourceIndex ?? -1];
    }
  }
  return runReports(state, signal, ui);
}

/** Drop a pending run without running its reports (e.g. its review could not be opened). */
export async function discardWorkflowRun(runId: string): Promise<void> {
  await takeRunState(runId);
}

/** Run the report steps in order, then store and show the results. */
async function runReports(state: WorkflowRunState, signal: AbortSignal, ui: WorkflowRunUi): Promise<"finished"> {
  const options = await getPluginOptions();
  const allAccounts = await listAccountInfos();
  const listed = options.reportIncludeLocalFolders
    ? allAccounts
    : allAccounts.filter((account) => !isLocalFoldersAccount(account));
  const listsEveryAccount = listed.length === allAccounts.length;
  const { lastCompletedStartedAt } = await getWorkflowRunTimes(state.workflowId);
  const now = new Date();

  const reports: WorkflowReportOutcome[] = [];
  for (const [index, step] of state.reports.entries()) {
    const title = reportStepTitle(step, index);
    const request = toReportRequest(step, listed, listsEveryAccount, lastCompletedStartedAt, now);
    if (signal.aborted) {
      reports.push({ title, request, error: "Cancelled." });
      continue;
    }
    const label = `Report "${title}" (${index + 1}/${state.reports.length})`;
    const onProgress = (progress: AgenticProgress) =>
      void ui.onStatus(`${label} · ${progress.llmCalls} LLM call${progress.llmCalls === 1 ? "" : "s"}`);
    try {
      await ui.onStatus(label);
      const session = await generateReport(request, signal, onProgress);
      reports.push(
        session.report.trim()
          ? { title, request, report: session.report }
          : { title, request, error: "The model returned an empty report." },
      );
    } catch (e) {
      if (!isAbortError(e)) console.error(`WORKFLOW: report "${title}" failed`, e);
      reports.push({ title, request, error: isAbortError(e) ? "Cancelled." : (e as Error).message });
    }
  }

  const result: WorkflowRunResult = {
    runId: state.runId,
    workflowId: state.workflowId,
    workflowName: state.workflowName,
    startedAt: state.startedAt,
    finishedAt: new Date().toISOString(),
    organise: state.organise,
    reports,
    aborted: signal.aborted,
  };
  await browser.storage.local.set({ [LAST_RESULT_KEY]: result });
  // The next "since last run" window starts where this run started, so nothing in between is missed.
  if (!result.aborted) await updateWorkflowRunTimes(state.workflowId, { lastCompletedStartedAt: state.startedAt });
  await ui.showResults(result);
  return "finished";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** The step's time window: since `lastRunAt` when asked for and known, else its fixed number of days. */
function timeWindow(
  step: WorkflowReportStep,
  lastRunAt: string | undefined,
  now: Date,
): Pick<ReportRequest, "days" | "since"> {
  const since = step.sinceLastRun && lastRunAt ? Date.parse(lastRunAt) : Number.NaN;
  if (Number.isNaN(since) || since >= now.getTime()) return { days: step.days };
  // Fractional days work throughout the report tools; rounded to keep the scope readable.
  return { days: Math.max(0.01, Math.round(((now.getTime() - since) / DAY_MS) * 100) / 100), since: lastRunAt };
}

/**
 * Build the report request for a step, with the same account semantics as the report window: no
 * restriction when every listed account is searched (and none is hidden), else an explicit list.
 * `lastRunAt` is when the workflow's last completed run started (for "since last run" steps).
 */
export function toReportRequest(
  step: WorkflowReportStep,
  listedAccounts: AccountInfo[],
  listsEveryAccount: boolean,
  lastRunAt?: string,
  now = new Date(),
): ReportRequest {
  const nameOf = (id: string) => listedAccounts.find((a) => a.id === id)?.name ?? id;
  const range = timeWindow(step, lastRunAt, now);
  if (step.folderOnly && step.folder) {
    return {
      prompt: step.prompt,
      ...range,
      folderOnly: true,
      folder: step.folder,
      accountIds: [step.folder.accountId],
      accountNames: [nameOf(step.folder.accountId)],
    };
  }
  const chosen = listedAccounts.filter((a) => step.accountIds.length === 0 || step.accountIds.includes(a.id));
  const restrict = chosen.length < listedAccounts.length || !listsEveryAccount;
  return {
    prompt: step.prompt,
    ...range,
    folderOnly: false,
    folder: null,
    accountIds: restrict ? chosen.map((a) => a.id) : [],
    accountNames: restrict ? chosen.map((a) => a.name) : [],
  };
}
