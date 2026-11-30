import type { OrganiseResult } from "./emailOrganising";
import type { ReportRequest } from "./reportGeneration";

/**
 * Saved workflows: a named sequence of organise steps (each on its own source folder) followed by report
 * steps, run with one click. Persisted in browser.storage.sync as one key per workflow plus an index key,
 * since the 8 KB per-item sync quota would otherwise be hit by long report prompts.
 */

/** An account-qualified folder: paths alone repeat across accounts (every IMAP account has /INBOX). */
export interface FolderRef {
  accountId: string;
  path: string;
}

export interface WorkflowOrganiseStep {
  folder: FolderRef;
  /** Named organise rule set; undefined = the global rules (the only option for now). */
  ruleSetId?: string;
}

/** A report generation, mirroring the report window's scope controls (see ReportRequest). */
export interface WorkflowReportStep {
  name: string;
  prompt: string;
  days: number;
  folderOnly: boolean;
  /** The single folder searched when `folderOnly`. */
  folder: FolderRef | null;
  /** Accounts searched when not folder-only; empty = every listed account. */
  accountIds: string[];
}

export interface Workflow {
  id: string;
  name: string;
  /** Run first, in order; all their moves are reviewed together before any report runs. */
  organise: WorkflowOrganiseStep[];
  /** Run after the organise steps, in order. */
  reports: WorkflowReportStep[];
}

// ── Run results (written by workflowRunner, read by the results and report windows) ──

/** What happened to one organise step. */
export interface WorkflowOrganiseOutcome {
  /** "Account / path" of the source folder. */
  label: string;
  status: "empty" | "error" | "planned" | "applied" | "skipped";
  /** Emails in the step's plan (status planned/applied/skipped). */
  planned?: number;
  /** Index of this step's source in the combined plan (status planned). */
  sourceIndex?: number;
  result?: OrganiseResult;
  error?: string;
}

export interface WorkflowReportOutcome {
  title: string;
  request: ReportRequest;
  report?: string;
  error?: string;
}

export interface WorkflowRunResult {
  runId: string;
  workflowId: string;
  workflowName: string;
  startedAt: string;
  finishedAt: string;
  organise: WorkflowOrganiseOutcome[];
  reports: WorkflowReportOutcome[];
  /** True when the user cancelled the run before every step finished. */
  aborted: boolean;
}

export const LAST_RESULT_KEY = "workflowLastResult";

/** The most recent finished run, for the results window (kept across restarts). */
export async function getLastWorkflowResult(): Promise<WorkflowRunResult | undefined> {
  const stored = await browser.storage.local.get(LAST_RESULT_KEY);
  return stored?.[LAST_RESULT_KEY] as WorkflowRunResult | undefined;
}

const INDEX_KEY = "workflowIds";
const workflowKey = (id: string) => `workflow:${id}`;

/** True for a storage.sync key holding workflow data, so listeners can react to workflow edits only. */
export function isWorkflowStorageKey(key: string): boolean {
  return key === INDEX_KEY || key.startsWith("workflow:");
}

async function getWorkflowIds(): Promise<string[]> {
  const stored = await browser.storage.sync.get(INDEX_KEY);
  const ids = stored?.[INDEX_KEY];
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/** All saved workflows, in the user's order. Entries whose data is missing are skipped. */
export async function getWorkflows(): Promise<Workflow[]> {
  const ids = await getWorkflowIds();
  if (ids.length === 0) return [];
  const stored = await browser.storage.sync.get(ids.map(workflowKey));
  return ids.map((id) => normaliseWorkflow(stored?.[workflowKey(id)])).filter((wf): wf is Workflow => wf !== null);
}

export async function getWorkflow(id: string): Promise<Workflow | null> {
  const stored = await browser.storage.sync.get(workflowKey(id));
  return normaliseWorkflow(stored?.[workflowKey(id)]);
}

/** Create or update a workflow; new workflows are appended to the order. */
export async function saveWorkflow(workflow: Workflow): Promise<void> {
  const ids = await getWorkflowIds();
  const update: Record<string, unknown> = { [workflowKey(workflow.id)]: workflow };
  if (!ids.includes(workflow.id)) update[INDEX_KEY] = [...ids, workflow.id];
  await browser.storage.sync.set(update);
}

export async function deleteWorkflow(id: string): Promise<void> {
  const ids = await getWorkflowIds();
  await browser.storage.sync.set({ [INDEX_KEY]: ids.filter((existing) => existing !== id) });
  await browser.storage.sync.remove(workflowKey(id));
}

export function createEmptyWorkflow(name: string): Workflow {
  return { id: crypto.randomUUID(), name, organise: [], reports: [] };
}

/** Defensive read of stored data, so a partial or older shape never breaks the menu or the runner. */
function normaliseWorkflow(value: unknown): Workflow | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Partial<Workflow>;
  if (typeof raw.id !== "string" || !raw.id) return null;
  return {
    id: raw.id,
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name : "Untitled workflow",
    organise: Array.isArray(raw.organise) ? raw.organise.filter((step) => isFolderRef(step?.folder)) : [],
    reports: Array.isArray(raw.reports)
      ? raw.reports
          .filter((step) => step && typeof step.prompt === "string")
          .map((step) => ({
            name: typeof step.name === "string" ? step.name : "",
            prompt: step.prompt,
            days: Number.isFinite(step.days) && step.days > 0 ? step.days : 1,
            folderOnly: step.folderOnly === true && isFolderRef(step.folder),
            folder: isFolderRef(step.folder) ? step.folder : null,
            accountIds: Array.isArray(step.accountIds)
              ? step.accountIds.filter((id): id is string => typeof id === "string")
              : [],
          }))
      : [],
  };
}

function isFolderRef(value: unknown): value is FolderRef {
  const ref = value as FolderRef | null | undefined;
  return !!ref && typeof ref.accountId === "string" && typeof ref.path === "string" && !!ref.path;
}

/** Display name for a report step (its name, else the start of its prompt). */
export function reportStepTitle(step: WorkflowReportStep, index: number): string {
  if (step.name.trim()) return step.name.trim();
  const prompt = step.prompt.trim().replace(/\s+/g, " ");
  if (!prompt) return `Report ${index + 1}`;
  return prompt.length > 40 ? `${prompt.slice(0, 40)}…` : prompt;
}
