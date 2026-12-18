import {
  applyOrganisePlan,
  createFolderPathResolver,
  getActiveMailFolder,
  getAllFolderPaths,
  listAccountInfos,
  type MoveSource,
  type OrganiseAssignment,
  type OrganiseFolderOption,
  type OrganisePlan,
  type OrganisePlanEntry,
  type OrganiseResult,
  organiseFolder,
  planOrganiseFolder,
} from "./emailOrganising";
import { handleKeepAliveAlarm } from "./keepAlive";
import { executeLlmAction, type LlmPluginAction, writeSummaryAnswer } from "./llmButtonClickHandling";
import type { AgenticProgress, LlmApiRequestMessage } from "./llmConnection";
import {
  addLlmActionsToMenu,
  cancelJobMenuEntry,
  EDIT_WORKFLOWS_MENU_ID,
  enableSummarizeMenuEntryIfReply,
  handleMenuClickListener,
  RUN_WORKFLOW_MENU_PREFIX,
  refreshWorkflowMenu,
  restoreActionMenu,
  showJobProgressMenu,
  updateJobProgressMenu,
  WORKFLOW_RESULTS_MENU_ID,
} from "./menu";
import { notifyOnError, timedNotification } from "./notifications";
import { getPluginOptions } from "./optionsParams";
import { deleteFromOriginalTabCache, migrateLegacyTabCache, storeOriginalReplyText } from "./originalTabConversation";
import { createPopupWindow, extensionPageUrl } from "./popupSize";
import type { ReportFile } from "./reportFiles";
import {
  continueReport,
  continueReportWithoutSearch,
  generateReport,
  type ReportRequest,
  rebuildSessionFromReport,
  withEditedReport,
} from "./reportGeneration";
import type { ReportScope } from "./reportTools";
import { sessionStore, takeStored } from "./sessionStore";
import { forgetSummaryWindow, loadSummary } from "./summaryWindow";
import {
  discardWorkflowRun,
  resumeWorkflowRun,
  startWorkflowRun,
  type WorkflowRunOutcome,
  type WorkflowRunState,
  type WorkflowRunUi,
} from "./workflowRunner";
import { isRunDue, nextRunTime } from "./workflowSchedule";
import {
  getWorkflow,
  getWorkflowRunTimes,
  getWorkflows,
  isWorkflowStorageKey,
  type Workflow,
  type WorkflowRunResult,
} from "./workflows";

import Tab = browser.tabs.Tab;
import OnClickData = browser.menus.OnClickData;

// it is VERY important that this is the first line of the file.
// Otherwise, the shortcuts may not work if the background script is not running (which is after 90s of idling or so)
browser.commands.onCommand.addListener((command: string, tab: Tab) => {
  // The toolbar-action commands aren't compose actions; route them to their handlers.
  if (command === "organise-folder") return void toggleOrganiseFolder(tab?.windowId);
  if (command === "create-report") return void openReportWindow({ windowId: tab?.windowId });
  return void executeLlmAction(command as LlmPluginAction, tab);
});

// Keep the background page alive during long-running LLM requests
browser.alarms.onAlarm.addListener(handleKeepAliveAlarm);
browser.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name.startsWith(SCHEDULE_ALARM_PREFIX))
    void onScheduleAlarm(alarm.name.slice(SCHEDULE_ALARM_PREFIX.length));
});
browser.runtime.onStartup.addListener(() => void syncWorkflowSchedules(true));
// Alarms survive the background's suspension, so besides startup they only need deriving after an
// install/update (which clears them) and on workflow edits (below).
browser.runtime.onInstalled.addListener(() => void syncWorkflowSchedules(false));

browser.tabs.onCreated.addListener(async (tab: Tab) => {
  if (!tab.id) return;
  const tabDetails = await browser.compose.getComposeDetails(tab.id);
  await Promise.all([storeOriginalReplyText(tab.id, tabDetails), enableSummarizeMenuEntryIfReply(tabDetails)]);
});

browser.tabs.onRemoved.addListener(deleteFromOriginalTabCache);
void migrateLegacyTabCache().catch((e) => console.warn("LLM-CONVO-CACHE: could not migrate the old cache", e));

// The toolbar action menu (organise/report) and the compose_action menu
// (compose/summarize) share the browser.menus namespace. Route the action-menu
// entries here; delegate everything else to the LLM action handler.
browser.menus.onClicked.addListener((info: OnClickData, tab?: Tab) => {
  const menuItemId = `${info.menuItemId}`;
  // "organise-folder" starts a run; the cancel entry (shown while a job is in progress) aborts it.
  if (menuItemId === "organise-folder") return void toggleOrganiseFolder(tab?.windowId);
  if (menuItemId === cancelJobMenuEntry.id) return void cancelRunningJob();
  if (menuItemId === "create-report") return void openReportWindow({ windowId: tab?.windowId });
  if (menuItemId.startsWith(RUN_WORKFLOW_MENU_PREFIX)) {
    return void runWorkflow(menuItemId.slice(RUN_WORKFLOW_MENU_PREFIX.length));
  }
  if (menuItemId === EDIT_WORKFLOWS_MENU_ID) return void openWorkflowEditor();
  if (menuItemId === WORKFLOW_RESULTS_MENU_ID) return void openWorkflowResults();
  return handleMenuClickListener(info, tab);
});

// Keep the schedule alarms and the workflow submenu in sync with edits made in the workflow editor. The
// editor autosaves on every change, so only react to what affects them: the list, names and schedules.
// While a job runs the submenu is hidden; restoreActionMenu rebuilds it from storage afterwards.
browser.storage.onChanged.addListener((changes: Record<string, browser.storage.StorageChange>, areaName: string) => {
  if (areaName !== "sync") return;
  const changed = (field: keyof Workflow) =>
    Object.entries(changes).some(
      ([key, { oldValue, newValue }]) =>
        isWorkflowStorageKey(key) &&
        (!key.startsWith("workflow:") ||
          JSON.stringify((oldValue as Workflow | undefined)?.[field]) !==
            JSON.stringify((newValue as Workflow | undefined)?.[field])),
    );
  if (changed("schedule")) void syncWorkflowSchedules(false);
  if (changed("name") && !runningJob) {
    void refreshWorkflowMenu().catch((e) => console.warn("WORKFLOW: could not refresh the menu", e));
  }
});

// ── Running job (organise run or workflow) ─────────────────────────────────────
// Only one job runs at a time. While it runs, the toolbar entries are replaced by a single progress
// entry that cancels it; the organise shortcut also cancels whatever job is running.
let runningJob: AbortController | null = null;
// Resolved when a job ends, for work waiting for the job slot.
let jobEndWaiters: (() => void)[] = [];

// Job UI changes run one at a time. Progress updates are fired without awaiting, so otherwise an update
// that started before endJob could set the busy icon/title again after the idle state was restored.
let jobUiQueue: Promise<void> = Promise.resolve();

function queueJobUi(change: () => Promise<void>): Promise<void> {
  jobUiQueue = jobUiQueue.then(change).catch((e) => console.warn("JOB: could not update the job UI", e));
  return jobUiQueue;
}

/** Start the job UI (loading icon + progress/cancel entry) and return the job's controller. */
async function beginJob(status: string): Promise<AbortController> {
  const controller = new AbortController();
  runningJob = controller;
  await queueJobUi(async () => {
    if (runningJob !== controller) return;
    await setJobActionState(status);
    await showJobProgressMenu(cancelTitle(status));
  });
  return controller;
}

/** Show `status` on the action button and the cancel entry, if `controller` is still the running job. */
function updateJob(controller: AbortController, status: string): Promise<void> {
  return queueJobUi(async () => {
    // Checked when the change runs, not when it was requested: the job may have ended meanwhile.
    if (runningJob !== controller) return;
    await setJobTitle(status);
    await updateJobProgressMenu(cancelTitle(status));
  });
}

function cancelTitle(status: string): string {
  return `Cancel — ${status}`;
}

/** End the job UI once per job. */
async function endJob(controller: AbortController): Promise<void> {
  // Guard on controller identity so a superseding job or a duplicate call is a no-op.
  if (runningJob !== controller) return;
  runningJob = null;
  await queueJobUi(async () => {
    // A new job may have started (and drawn its UI) before this change ran.
    if (runningJob) return;
    await setJobActionState(null);
    await restoreActionMenu();
  });
  const waiters = jobEndWaiters;
  jobEndWaiters = [];
  for (const resolve of waiters) resolve();
}

function cancelRunningJob(): void {
  // Only signal the abort here. The job's own cleanup clears runningJob and restores the action
  // icon/menu — guarded by controller identity, so nulling it here would leave the UI stuck.
  runningJob?.abort(new DOMException("User cancelled", "AbortError"));
}

/** Update only the action title while a job runs (the loading icon is already set). */
async function setJobTitle(status: string) {
  try {
    await browser.action.setTitle({ title: status });
  } catch (e) {
    console.warn("JOB: Could not update action title:", e);
  }
}

/** Update the action icon/title: a loading state showing `status`, or idle for null. */
async function setJobActionState(status: string | null) {
  try {
    if (status !== null) {
      await browser.action.setTitle({ title: status });
      await browser.action.setIcon({ path: { 32: "icons/loader-32px.gif" } });
    } else {
      // Read the title from the manifest so the " (dev)" suffix is present in dev
      // builds and stripped in production, matching the compose_action behaviour.
      const defaultTitle = browser.runtime.getManifest().action?.default_title ?? "LLM Composer";
      await browser.action.setTitle({ title: defaultTitle });
      await browser.action.setIcon({
        path: { 16: "icons/icon-16px.png", 32: "icons/icon-32px.png", 64: "icons/icon-64px.png" },
      });
    }
  } catch (e) {
    console.warn("ORGANISE: Could not update action icon/title:", e);
  }
}

// ── Organise-folder action ─────────────────────────────────────────────────────

/**
 * Start organising the folder shown in `windowId` (the window the action was started from), or cancel
 * the running job if one exists.
 */
async function toggleOrganiseFolder(windowId?: number): Promise<void> {
  const options = await getPluginOptions();
  const confirmBeforeMoving = options.confirmMovesBeforeApplying ?? true;

  // Checked right before claiming the slot (no await in between), so two triggers cannot both start.
  if (runningJob) {
    console.log("ORGANISE: Aborting the running job");
    cancelRunningJob();
    return;
  }
  const abortController = await beginJob("Organising… 0%");
  const onProgress = (percent: number) => updateJob(abortController, `Organising… ${percent}%`);

  await notifyOnError(async () => {
    try {
      const source = await getActiveMailFolder(windowId);
      if (confirmBeforeMoving) {
        // Classify only, then let the user confirm/adjust in a popup before anything moves.
        const plan = await planOrganiseFolder(source, abortController.signal, onProgress);
        // Classification is done and the popup takes over from here, so end the "Organising…" UI NOW,
        // while the background is still active. Deferring to `finally` is unsafe: opening the popup
        // hands focus to the new window and MV3 may suspend the idle background before the deferred
        // menu/icon calls flush — leaving the progress entry stuck.
        await endJob(abortController);
        if (plan && !abortController.signal.aborted) {
          if (plan.entries.length === 0) {
            await timedNotification("Organise Folder", "No movable emails in this folder.", 5000);
          } else {
            await openConfirmWindow(
              plan,
              plan.sources.map((source) => source.name),
            );
          }
        }
      } else {
        // Classify and move automatically, in batches.
        await organiseFolder(source, abortController.signal, onProgress);
      }
    } finally {
      // Safety net for the automatic path and for any error/abort before the popup handoff.
      await endJob(abortController);
    }
  });
}

// ── Workflows ──────────────────────────────────────────────────────────────────
// A run plans all organise steps under the job UI, then (if anything would move) ends the job UI and
// opens the combined review. Confirming or closing the review resumes the run under a new job UI for
// the reports (see applyConfirmedPlan / windows.onRemoved).

/** UI callbacks for a workflow run driven by `controller`. */
function workflowRunUi(controller: AbortController, workflowName: string): WorkflowRunUi {
  return {
    onStatus: (text) => updateJob(controller, `${workflowName}: ${text}`),
    openReview: async (plan: OrganisePlan, sourceLabels: string[], run: WorkflowRunState) => {
      // End the job UI before handing focus to the popup (see toggleOrganiseFolder).
      await endJob(controller);
      await openConfirmWindow(plan, sourceLabels, { runId: run.runId, workflowName: run.workflowName });
    },
    showResults: async (result: WorkflowRunResult) => {
      // The run is over once its results are stored; do not leave the job UI waiting on the window.
      await endJob(controller);
      await openWorkflowResults(result);
    },
  };
}

/** Run a saved workflow from its start. */
async function runWorkflow(workflowId: string): Promise<void> {
  const workflow = await getWorkflow(workflowId);
  if (!workflow) {
    await timedNotification("Workflow", "This workflow no longer exists.", 5000);
    return;
  }
  const run = startWorkflow(workflow);
  if (!run) {
    await timedNotification("Workflow", "Another run is in progress — cancel it first.", 5000);
    return;
  }
  await run;
}

/**
 * Claim the job slot for `workflow` and run it. Returns null, starting nothing, when another job runs.
 * Not async: the check and the claim (beginJob sets runningJob synchronously) happen with no await between.
 */
function startWorkflow(workflow: Workflow, scheduled = false): Promise<void> | null {
  if (runningJob) return null;
  const claimed = beginJob(`${workflow.name}: starting…`);
  return (async () => {
    const controller = await claimed;
    if (scheduled) await timedNotification("Workflow", `Scheduled run of "${workflow.name}" started.`, 5000);
    await runWorkflowJob(controller, workflow.name, () =>
      startWorkflowRun(workflow, controller.signal, workflowRunUi(controller, workflow.name)),
    );
  })();
}

/** Continue a workflow after its review: `results` of the applied moves, or null when skipped. */
async function continueWorkflow(runId: string, workflowName: string, results: OrganiseResult[] | null): Promise<void> {
  if (runningJob) {
    // Only reachable if another job was started while the review was open; let it finish first.
    await timedNotification("Workflow", `"${workflowName}" waits until the running job ends.`, 5000);
    while (runningJob) await new Promise<void>((resolve) => jobEndWaiters.push(resolve));
  }
  const controller = await beginJob(`${workflowName}: reports…`);
  await runWorkflowJob(controller, workflowName, () =>
    resumeWorkflowRun(runId, results, controller.signal, workflowRunUi(controller, workflowName)),
  );
}

async function runWorkflowJob(
  controller: AbortController,
  workflowName: string,
  run: () => Promise<WorkflowRunOutcome | undefined>,
): Promise<void> {
  await notifyOnError(async () => {
    try {
      const outcome = await run();
      if (outcome === "aborted") await timedNotification("Workflow", `"${workflowName}" was cancelled.`, 5000);
    } finally {
      await endJob(controller);
    }
  });
}

// ── Workflow schedules ─────────────────────────────────────────────────────────
// One alarm per scheduled workflow, set to its next run. Alarms do not survive a Thunderbird restart, so
// they are re-derived from the stored schedules and run times on startup, install/update and schedule
// edits. Missed runs (and "startup" workflows) are caught up only on runtime.onStartup, after a delay
// that lets accounts sync.

const SCHEDULE_ALARM_PREFIX = "workflow-schedule:";
const STARTUP_DELAY_MINUTES = 1;
const BUSY_RETRY_MINUTES = 5;

// Syncs run one at a time: overlapping syncs would otherwise race on the same alarms.
let scheduleSync: Promise<void> = Promise.resolve();

/** Bring the schedule alarms in line with the saved workflows; `atStartup` also queues due runs. */
function syncWorkflowSchedules(atStartup: boolean): Promise<void> {
  scheduleSync = scheduleSync.then(() => doSyncWorkflowSchedules(atStartup));
  return scheduleSync;
}

async function doSyncWorkflowSchedules(atStartup: boolean): Promise<void> {
  try {
    const now = new Date();
    const scheduled = (await getWorkflows()).filter((workflow) => workflow.schedule.kind !== "off");
    const [alarms, runTimes] = await Promise.all([
      browser.alarms.getAll(),
      Promise.all(scheduled.map((workflow) => getWorkflowRunTimes(workflow.id))),
    ]);
    const existingAlarms = new Map(
      alarms.filter((alarm) => alarm.name.startsWith(SCHEDULE_ALARM_PREFIX)).map((alarm) => [alarm.name, alarm]),
    );
    for (const [index, { id, schedule }] of scheduled.entries()) {
      const name = SCHEDULE_ALARM_PREFIX + id;
      const existing = existingAlarms.get(name);
      existingAlarms.delete(name);
      const times = runTimes[index];
      const due = isRunDue(schedule, times, now);
      if (atStartup && due && (schedule.kind === "startup" || schedule.catchUp)) {
        browser.alarms.create(name, { delayInMinutes: STARTUP_DELAY_MINUTES });
        continue;
      }
      // A due workflow with an alarm already queued is a pending catch-up or busy retry: keep it.
      if (due && existing) continue;
      const next = nextRunTime(schedule, times, now);
      if (!next) {
        if (existing) await browser.alarms.clear(name);
      } else if (!existing || Math.abs(existing.scheduledTime - next.getTime()) > 1000) {
        browser.alarms.create(name, { when: next.getTime() });
      }
    }
    // What is left belongs to deleted or unscheduled workflows.
    await Promise.all([...existingAlarms.keys()].map((name) => browser.alarms.clear(name)));
  } catch (e) {
    console.error("WORKFLOW: could not update the schedules", e);
  }
}

/** A schedule alarm fired: run the workflow if it is (still) due, and queue its next run. */
async function onScheduleAlarm(workflowId: string): Promise<void> {
  const [workflow, times] = await Promise.all([getWorkflow(workflowId), getWorkflowRunTimes(workflowId)]);
  if (!workflow || workflow.schedule.kind === "off") return;
  const name = SCHEDULE_ALARM_PREFIX + workflowId;
  const now = new Date();
  if (!isRunDue(workflow.schedule, times, now)) {
    await syncWorkflowSchedules(false);
    return;
  }
  const run = startWorkflow(workflow, true);
  if (!run) {
    console.log(`WORKFLOW: "${workflow.name}" is due but another job runs; retrying later`);
    browser.alarms.create(name, { delayInMinutes: BUSY_RETRY_MINUTES });
    return;
  }
  const next = nextRunTime(workflow.schedule, { ...times, lastStartedAt: now.toISOString() }, now);
  if (next) browser.alarms.create(name, { when: next.getTime() });
  await run;
}

async function openWorkflowEditor(): Promise<void> {
  await createPopupWindow("workflows", extensionPageUrl("workflows.html"));
}

/** Open the results window for the last run (a finished run is already stored when this is called). */
async function openWorkflowResults(result?: WorkflowRunResult): Promise<void> {
  if (result) {
    const failed = result.reports.filter((report) => report.error).length;
    await timedNotification(
      "Workflow",
      `"${result.workflowName}" finished${failed ? ` — ${failed} report(s) failed` : ""}.`,
      5000,
    );
  }
  await createPopupWindow("workflowResults", extensionPageUrl("workflowResults.html"));
}

// ── Organise-folder confirmation popup ──────────────────────────────────────────
// The pending plan is persisted (not just held in memory) because MV3 may suspend the background page
// while the confirmation window is open; an in-memory map would be lost by the time the user clicks OK.
// Only serialisable data is stored (entries + folder metadata + sources); destination folders are
// re-resolved from their paths at apply time.
interface StoredConfirmPlan {
  entries: OrganisePlanEntry[];
  folders: OrganiseFolderOption[];
  sources: MoveSource[];
  sourceLabels: string[];
  /** Set for a workflow's combined review: the run continues once the plan is applied or dismissed. */
  workflow?: { runId: string; workflowName: string };
}

const confirmPlanStorageKey = (planKey: string) => `organiseConfirmPlan:${planKey}`;
// Maps an open confirmation window to its plan key, so closing the window cancels the plan (and resumes
// its workflow). Persisted too: the background may have been suspended by the time the window closes.
const confirmWindowStorageKey = (windowId: number) => `organiseConfirmWindow:${windowId}`;

async function saveConfirmPlan(planKey: string, plan: StoredConfirmPlan): Promise<void> {
  await sessionStore().set({ [confirmPlanStorageKey(planKey)]: plan });
}

/** Load and forget the plan key of a closed confirmation window. */
function takeConfirmWindowPlanKey(windowId: number): Promise<string | undefined> {
  return takeStored<string>(confirmWindowStorageKey(windowId));
}

/** A confirmation window closed: an unapplied plan is cancelled, and its workflow continues without moves. */
async function onConfirmWindowClosed(windowId: number): Promise<void> {
  const planKey = await takeConfirmWindowPlanKey(windowId);
  if (planKey === undefined) return;
  const plan = await loadConfirmPlan(planKey);
  // Applying deletes the plan first, so a missing plan means it was applied (or is being applied).
  if (!plan) return;
  await deleteConfirmPlan(planKey);
  if (plan.workflow) {
    console.log(`WORKFLOW: review dismissed — skipping all moves of run ${plan.workflow.runId}`);
    await continueWorkflow(plan.workflow.runId, plan.workflow.workflowName, null);
  }
}

async function loadConfirmPlan(planKey: string): Promise<StoredConfirmPlan | undefined> {
  const key = confirmPlanStorageKey(planKey);
  const stored = await sessionStore().get(key);
  return stored?.[key] as StoredConfirmPlan | undefined;
}

async function deleteConfirmPlan(planKey: string): Promise<void> {
  await sessionStore().remove(confirmPlanStorageKey(planKey));
}

/** Open the confirmation popup for a plan and persist it so the window can fetch and apply it. */
async function openConfirmWindow(
  plan: OrganisePlan,
  sourceLabels: string[],
  workflow?: StoredConfirmPlan["workflow"],
): Promise<void> {
  // Persist under a generated handoff key that travels in the URL, so the plan exists before the popup
  // loads (no read-before-write race) and is never lost if the created window has no id.
  const planKey = crypto.randomUUID();
  await saveConfirmPlan(planKey, {
    entries: plan.entries,
    folders: plan.folders,
    sources: plan.sources,
    sourceLabels,
    workflow,
  });

  const url = extensionPageUrl("organiseConfirm.html", new URLSearchParams({ planKey }));
  try {
    const win = await createPopupWindow("organiseConfirm", url);
    if (win.id !== undefined) {
      await sessionStore().set({ [confirmWindowStorageKey(win.id)]: planKey });
    } else if (workflow) {
      console.warn("WORKFLOW: review window has no id; closing it will not resume the run");
    }
  } catch (e) {
    await deleteConfirmPlan(planKey);
    if (workflow) await discardWorkflowRun(workflow.runId);
    throw e;
  }
}

/** Apply the user-confirmed assignments for a confirmation window (then continue its workflow, if any). */
async function applyConfirmedPlan(
  planKey: string,
  assignments: OrganiseAssignment[],
): Promise<{ ok: boolean; error?: string }> {
  const plan = await loadConfirmPlan(planKey);
  if (!plan) {
    return { ok: false, error: "This organisation plan is no longer available." };
  }
  // Claim the plan first, so closing the window while the moves run cannot also resume its workflow.
  await deleteConfirmPlan(planKey);
  let results: OrganiseResult[];
  try {
    // Re-resolve the destination folders from their paths (index-aligned with the folder options).
    // Prefer the account each path was resolved in when the plan was made (paths repeat across accounts).
    const resolveFolder = createFolderPathResolver();
    const resolvedFolders = await Promise.all(
      plan.folders.map((folder) => resolveFolder(folder.path, folder.accountId ?? plan.sources[0]?.accountId)),
    );
    const abortController = new AbortController();
    // A workflow reports its moves in the results window instead of a notification.
    results = await applyOrganisePlan(
      assignments,
      plan.entries,
      resolvedFolders,
      plan.sources,
      abortController.signal,
      plan.workflow !== undefined,
    );
  } catch (e) {
    console.warn("ORGANISE: failed to apply confirmed plan", e);
    // Put the plan back so the user can retry, or close the window to cancel.
    await saveConfirmPlan(planKey, plan);
    return { ok: false, error: (e as Error).message };
  }
  if (plan.workflow) {
    // Detached: the popup awaits this reply before closing, while the reports may take minutes.
    void continueWorkflow(plan.workflow.runId, plan.workflow.workflowName, results);
  }
  return { ok: true };
}

// ── Create-report flow ────────────────────────────────────────────────────────
// One AbortController per report window, keyed by the window id.
const reportAbortControllers = new Map<number, AbortController>();

// Ongoing agent conversation per report window, so refinements can continue it instead of
// starting over. Cleared when the user starts a new report or the window closes.
const reportSessions = new Map<number, { messages: LlmApiRequestMessage[]; scope: ReportScope }>();

/**
 * Open the report window, seeding it with the folder shown in `windowId` (the window it was started
 * from) via URL params — or, with `workflowReport`, with that report of the last workflow run (its
 * scope and text) to refine it.
 */
async function openReportWindow({
  workflowReport,
  windowId,
}: {
  workflowReport?: number;
  windowId?: number;
}): Promise<void> {
  const params = new URLSearchParams();
  if (workflowReport !== undefined) {
    params.set("workflowReport", `${workflowReport}`);
  } else {
    const folder = await getActiveMailFolder(windowId);
    if (folder?.accountId) params.set("accountId", folder.accountId);
    if (folder?.path) params.set("path", folder.path);
    if (folder?.name) params.set("name", folder.name);
  }
  await createPopupWindow("report", extensionPageUrl("reports.html", params));
}

async function runReport(
  windowId: number,
  request: ReportRequest,
  continueConversation: boolean,
  noSearch: boolean,
  currentReport?: string,
  editedReport?: string,
): Promise<void> {
  // Cancel any previous run for this window before starting a new one.
  reportAbortControllers.get(windowId)?.abort(new DOMException("Superseded by a new report", "AbortError"));

  const abortController = new AbortController();
  reportAbortControllers.set(windowId, abortController);
  const onProgress = (progress: AgenticProgress) => {
    // Fire-and-forget progress updates to the originating report window. If the
    // window is gone there is no receiver; ignore the resulting rejection.
    void browser.runtime.sendMessage({ type: "report-progress", windowId, progress }).catch(() => {});
  };
  try {
    // This event page can be suspended between runs, dropping the in-memory conversation. When that
    // happens the popup still holds the report text, so rebuild a session from it rather than silently
    // restarting a full agentic search — which would ignore the report the user asked us to refine.
    const stored = reportSessions.get(windowId);
    // A rebuilt session already ends with the displayed (edited) text; a stored one learns about the edit.
    const existing = stored
      ? withEditedReport(stored, editedReport)
      : continueConversation && currentReport?.trim()
        ? await rebuildSessionFromReport(request, currentReport)
        : undefined;
    let session: Awaited<ReturnType<typeof generateReport>>;
    if (continueConversation && existing) {
      // "Refine without search" rewrites the existing report via a plain chat (no tools); the normal
      // refine continues the agentic conversation with search tools available.
      session = noSearch
        ? await continueReportWithoutSearch(existing, request.prompt, abortController.signal, onProgress)
        : await continueReport(existing, request, abortController.signal, onProgress);
    } else {
      session = await generateReport(request, abortController.signal, onProgress);
    }
    // Persist the conversation so the next refinement continues it.
    reportSessions.set(windowId, { messages: session.messages, scope: session.scope });
    postReportResult(windowId, { report: session.report, files: session.files });
  } catch (e) {
    if ((e as Error).name === "AbortError") {
      postReportResult(windowId, { error: "Report generation was cancelled." });
    } else {
      console.error("REPORT: generation failed:", e);
      postReportResult(windowId, { error: (e as Error).message });
    }
  } finally {
    if (reportAbortControllers.get(windowId) === abortController) {
      reportAbortControllers.delete(windowId);
    }
  }
}

/**
 * Deliver a finished report (or error) to its window over a fire-and-forget message — NOT as the
 * reply to the original generate-report call. Keeping the request channel open for the whole
 * (potentially minutes-long) run risks it being torn down mid-generation ("Actor 'Conduits'
 * destroyed…"), which would hang the popup; this decouples the result from that channel's lifetime.
 */
function postReportResult(windowId: number, payload: { report?: string; files?: ReportFile[]; error?: string }): void {
  void browser.runtime.sendMessage({ type: "report-result", windowId, ...payload }).catch(() => {});
}

// Clean up an in-flight report and its conversation when the window is closed.
browser.windows.onRemoved.addListener((windowId: number) => {
  const controller = reportAbortControllers.get(windowId);
  if (controller) {
    controller.abort(new DOMException("Report window closed", "AbortError"));
    reportAbortControllers.delete(windowId);
  }
  reportSessions.delete(windowId);
  // Closing the confirmation window without applying cancels the plan (nothing was moved).
  void onConfirmWindowClosed(windowId).catch((e) => console.warn("ORGANISE: confirm window cleanup failed", e));
  forgetSummaryWindow(windowId);
});

// Register menu entries without blocking listener registration; this keeps
// click handlers responsive when MV3 wakes the background script on demand.
void addLlmActionsToMenu().catch((e) => {
  console.error("BACKGROUND: Failed to add LLM actions to menu:", e);
});

if (!browser.action) {
  console.error("ORGANISE: browser.action is not available in this Thunderbird version.");
  timedNotification("LLM Composer", "The action button requires Thunderbird 128 or later.", 10000);
}

// ── Runtime messages (options page + report window) ────────────────────────────
type RuntimeRequestMessage =
  | { type: "get-folder-paths"; accountId?: string }
  | { type: "get-accounts" }
  | {
      type: "generate-report";
      windowId: number;
      request: ReportRequest;
      continueConversation?: boolean;
      noSearch?: boolean;
      /** The report currently shown in the popup, used to rebuild a session lost to a suspend. */
      currentReport?: string;
      /** Set when the user edited the report since the model wrote it: the version to refine. */
      editedReport?: string;
    }
  | { type: "cancel-report"; windowId: number }
  | { type: "reset-report"; windowId: number }
  | { type: "open-email"; id: number }
  | { type: "reply-email"; id: number }
  | { type: "get-organise-plan"; planKey: string }
  | { type: "apply-organise-plan"; planKey: string; assignments: OrganiseAssignment[] }
  | { type: "get-summary"; summaryKey: string }
  | { type: "write-summary-answer"; summaryKey: string; instructions: string }
  | { type: "run-workflow"; workflowId: string }
  | { type: "open-workflow-report"; index: number };

function isRuntimeRequestMessage(value: unknown): value is RuntimeRequestMessage {
  if (!value || typeof value !== "object") return false;
  const type = (value as { type?: unknown }).type;
  return (
    type === "get-folder-paths" ||
    type === "get-accounts" ||
    type === "generate-report" ||
    type === "cancel-report" ||
    type === "reset-report" ||
    type === "open-email" ||
    type === "reply-email" ||
    type === "get-organise-plan" ||
    type === "apply-organise-plan" ||
    type === "get-summary" ||
    type === "write-summary-answer" ||
    type === "run-workflow" ||
    type === "open-workflow-report"
  );
}

/** Open a cited email in a message tab. Ids are session-scoped, so a stale id fails gracefully. */
async function openEmail(id: number): Promise<{ ok: true } | { error: string }> {
  try {
    await browser.messageDisplay.open({ messageId: id, location: "tab", active: true });
    return { ok: true };
  } catch (e) {
    console.error(`REPORT: could not open email id=${id}:`, e);
    return { error: "That email could not be opened — it may have been moved or deleted." };
  }
}

/** Start a reply to a cited email in a new compose tab. */
async function replyToEmail(id: number): Promise<{ ok: true } | { error: string }> {
  try {
    await browser.compose.beginReply(id, "replyToSender");
    return { ok: true };
  } catch (e) {
    console.error(`REPORT: could not reply to email id=${id}:`, e);
    return { error: "Could not start a reply — the email may have been moved or deleted." };
  }
}

// Handle requests that need background-context APIs.
browser.runtime.onMessage.addListener((message: unknown) => {
  if (!isRuntimeRequestMessage(message)) {
    return false;
  }

  switch (message.type) {
    case "get-folder-paths":
      return getAllFolderPaths(message.accountId);

    case "get-accounts":
      return listAccountInfos();

    case "generate-report":
      // Run detached and ack immediately; the outcome is delivered later via a `report-result`
      // message (see postReportResult) so the popup never awaits a long-lived request channel.
      void runReport(
        message.windowId,
        message.request,
        message.continueConversation ?? false,
        message.noSearch ?? false,
        message.currentReport,
        message.editedReport,
      );
      return Promise.resolve({ ok: true });

    case "cancel-report": {
      const controller = reportAbortControllers.get(message.windowId);
      controller?.abort(new DOMException("User cancelled report", "AbortError"));
      reportAbortControllers.delete(message.windowId);
      return Promise.resolve({ ok: true });
    }

    case "reset-report": {
      // Drop the stored conversation so the next report starts a fresh agent conversation.
      reportSessions.delete(message.windowId);
      return Promise.resolve({ ok: true });
    }

    case "open-email":
      return openEmail(message.id);

    case "reply-email":
      return replyToEmail(message.id);

    case "get-organise-plan":
      return loadConfirmPlan(message.planKey).then((plan) => ({
        // `found` lets the popup tell an expired/missing plan apart from a valid but empty one.
        found: plan !== undefined,
        entries: plan?.entries ?? [],
        folders: plan?.folders ?? [],
        sources: plan?.sources ?? [],
        sourceLabels: plan?.sourceLabels ?? [],
        workflowName: plan?.workflow?.workflowName,
      }));

    case "apply-organise-plan":
      return applyConfirmedPlan(message.planKey, message.assignments);

    case "get-summary":
      return loadSummary(message.summaryKey).then((summary) => ({
        found: summary !== undefined,
        summary: summary?.summary ?? "",
        openPoints: summary?.openPoints ?? [],
      }));

    case "write-summary-answer":
      return writeSummaryAnswer(message.summaryKey, message.instructions);

    case "run-workflow":
      // Detached: a run can take minutes and opens its own windows.
      void runWorkflow(message.workflowId);
      return Promise.resolve({ ok: true });

    case "open-workflow-report":
      return openReportWindow({ workflowReport: message.index }).then(() => ({ ok: true }));

    default:
      return false;
  }
});
