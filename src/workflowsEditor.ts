import {
  type AccountInfo,
  isLocalFoldersAccount,
  loadAccountsWithFallback,
  loadFolderPathsWithFallback,
  reportAccounts as reportAccountList,
} from "./emailOrganising";
import { getPluginOptions } from "./optionsParams";
import { rememberPopupSize } from "./popupSize";
import { getSavedPrompts, type SavedPrompt } from "./reportPrompts";
import { getButtonElement, getInputElement } from "./utils";
import { isRunDue, nextRunTime } from "./workflowSchedule";
import {
  createEmptyWorkflow,
  deleteWorkflow,
  type FolderRef,
  getWorkflowRunTimes,
  getWorkflows,
  saveWorkflow,
  type Workflow,
  type WorkflowReportStep,
  type WorkflowScheduleKind,
} from "./workflows";

// Edits are saved automatically shortly after the last change (storage.sync limits write frequency).
const SAVE_DELAY_MS = 600;

let workflows: Workflow[] = [];
let selected: Workflow | null = null;
let accounts: AccountInfo[] = [];
// Accounts offered for report scopes (Local Folders only when the report options include it).
let reportAccounts: AccountInfo[] = [];
let savedPrompts: SavedPrompt[] = [];
let defaultDays = 1;
let saveTimer: ReturnType<typeof setTimeout> | undefined;
const folderPathsByAccount = new Map<string, Promise<string[]>>();

const listEl = document.querySelector<HTMLDivElement>("#workflow-list");
const editorEl = document.querySelector<HTMLElement>("#editor");
const emptyEl = document.querySelector<HTMLElement>("#empty");
const statusEl = document.querySelector<HTMLParagraphElement>("#status");
const organiseStepsEl = document.querySelector<HTMLDivElement>("#organise-steps");
const reportStepsEl = document.querySelector<HTMLDivElement>("#report-steps");
const scheduleEl = document.querySelector<HTMLDivElement>("#schedule");
const nameInput = getInputElement("#workflow-name");
const runBtn = getButtonElement("#run-btn");

init().catch((e) => {
  console.error("WORKFLOW-EDITOR: initialization failed", e);
  setStatus("Could not load the workflows.");
});

async function init(): Promise<void> {
  rememberPopupSize("workflows");
  const [options, loadedAccounts, prompts, saved] = await Promise.all([
    getPluginOptions(),
    loadAccountsWithFallback().catch((e) => {
      console.error("WORKFLOW-EDITOR: could not load accounts", e);
      return [];
    }),
    getSavedPrompts(),
    getWorkflows(),
  ]);
  defaultDays = options.reportDefaultDays;
  accounts = loadedAccounts;
  reportAccounts = reportAccountList(accounts, options.reportIncludeLocalFolders);
  savedPrompts = prompts;
  workflows = saved;

  getButtonElement("#new-workflow-btn").addEventListener("click", () => void onNewWorkflow());
  getButtonElement("#delete-btn").addEventListener("click", () => void onDeleteWorkflow());
  getButtonElement("#add-organise-btn").addEventListener("click", () => void onAddOrganiseStep());
  getButtonElement("#add-report-btn").addEventListener("click", onAddReportStep);
  runBtn.addEventListener("click", () => void onRun());
  nameInput.addEventListener("input", () => {
    if (!selected) return;
    selected.name = nameInput.value;
    renderList();
    scheduleSave();
  });
  // Save pending edits before the window goes away.
  window.addEventListener("pagehide", () => void flushSave());

  select(workflows[0] ?? null);
}

/** Folder paths of an account, loaded once per account. */
function folderPaths(accountId: string): Promise<string[]> {
  let paths = folderPathsByAccount.get(accountId);
  if (!paths) {
    paths = loadFolderPathsWithFallback(accountId).catch((e) => {
      console.error("WORKFLOW-EDITOR: could not load folders", e);
      return [];
    });
    folderPathsByAccount.set(accountId, paths);
  }
  return paths;
}

/** The account's inbox if it has one, else its first folder — a sensible default source. */
async function defaultFolderPath(accountId: string): Promise<string> {
  const paths = await folderPaths(accountId);
  return paths.find((path) => /^\/inbox$/i.test(path)) ?? paths.find((path) => path !== "/") ?? paths[0] ?? "";
}

function accountName(accountId: string): string {
  return accounts.find((a) => a.id === accountId)?.name ?? accountId;
}

// ── Persistence ────────────────────────────────────────────────────────────────

function scheduleSave(): void {
  setStatus("Unsaved changes…");
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => void flushSave(), SAVE_DELAY_MS);
}

/** Save pending edits now; resolves to false when saving failed (the error is shown as the status). */
async function flushSave(): Promise<boolean> {
  if (saveTimer === undefined) return true;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  if (!selected) return true;
  try {
    // The write is issued synchronously (no index read first: the editor's list is the index), so it
    // still goes out when called from pagehide.
    await saveWorkflow(
      selected,
      workflows.map((workflow) => workflow.id),
    );
    setStatus("Saved.");
    return true;
  } catch (e) {
    console.error("WORKFLOW-EDITOR: save failed", e);
    setStatus(`Could not save: ${(e as Error).message}`);
    return false;
  }
}

// ── Workflow list ──────────────────────────────────────────────────────────────

function select(workflow: Workflow | null): void {
  selected = workflow;
  renderList();
  if (editorEl) editorEl.hidden = !workflow;
  if (emptyEl) emptyEl.hidden = !!workflow;
  if (!workflow) return;
  nameInput.value = workflow.name;
  setStatus("");
  renderSchedule();
  renderOrganiseSteps();
  renderReportSteps();
}

function renderList(): void {
  if (!listEl) return;
  listEl.replaceChildren(
    ...workflows.map((workflow) => {
      const item = document.createElement("button");
      item.type = "button";
      item.className = "workflow-item";
      item.textContent = workflow.name || "Untitled workflow";
      item.setAttribute("aria-current", `${workflow === selected}`);
      item.addEventListener("click", () => {
        void flushSave().then(() => select(workflow));
      });
      return item;
    }),
  );
}

async function onNewWorkflow(): Promise<void> {
  await flushSave();
  const workflow = createEmptyWorkflow(`Workflow ${workflows.length + 1}`);
  workflows.push(workflow);
  await saveWorkflow(workflow);
  select(workflow);
  nameInput.select();
}

async function onDeleteWorkflow(): Promise<void> {
  if (!selected || !window.confirm(`Delete workflow "${selected.name}"?`)) return;
  clearTimeout(saveTimer);
  saveTimer = undefined;
  await deleteWorkflow(selected.id);
  workflows = workflows.filter((workflow) => workflow !== selected);
  select(workflows[0] ?? null);
}

async function onRun(): Promise<void> {
  if (!selected) return;
  if (!(await flushSave())) return;
  if (selected.organise.length === 0 && selected.reports.length === 0) {
    setStatus("Add a folder or a report first.");
    return;
  }
  await browser.runtime.sendMessage({ type: "run-workflow", workflowId: selected.id });
  setStatus("Started — follow its progress on the LLM Composer toolbar button.");
}

// ── Step list helpers ──────────────────────────────────────────────────────────

/** Up / down / remove buttons for the step at `index` of `steps`, re-rendering via `rerender`. */
function stepButtons<T>(steps: T[], index: number, rerender: () => void): HTMLDivElement {
  const container = document.createElement("div");
  container.className = "step-buttons";
  const move = (offset: number) => {
    const [step] = steps.splice(index, 1);
    steps.splice(index + offset, 0, step);
    rerender();
    scheduleSave();
  };
  container.append(
    smallButton("↑", "Move up", index === 0, () => move(-1)),
    smallButton("↓", "Move down", index === steps.length - 1, () => move(1)),
    smallButton("✕", "Remove", false, () => {
      steps.splice(index, 1);
      rerender();
      scheduleSave();
    }),
  );
  return container;
}

function smallButton(label: string, title: string, disabled: boolean, onClick: () => void): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.title = title;
  button.setAttribute("aria-label", title);
  button.disabled = disabled;
  button.addEventListener("click", onClick);
  return button;
}

function accountSelect(
  options: AccountInfo[],
  value: string,
  onChange: (accountId: string) => void,
): HTMLSelectElement {
  const select = document.createElement("select");
  select.setAttribute("aria-label", "Account");
  for (const account of options) {
    const option = document.createElement("option");
    option.value = account.id;
    option.textContent = account.name;
    select.appendChild(option);
  }
  if (value && !options.some((a) => a.id === value)) {
    // Keep a step pointing at a hidden or removed account visible instead of silently changing it.
    const option = document.createElement("option");
    option.value = value;
    option.textContent = `${accountName(value)} (unavailable)`;
    select.appendChild(option);
  }
  select.value = value;
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

/** A folder dropdown for `accountId`, filled asynchronously; keeps an unknown current path selectable. */
function folderSelect(accountId: string, value: string, onChange: (path: string) => void): HTMLSelectElement {
  const select = document.createElement("select");
  select.className = "grow";
  select.setAttribute("aria-label", "Folder");
  void folderPaths(accountId).then((paths) => {
    const all = value && !paths.includes(value) ? [value, ...paths] : paths;
    select.replaceChildren(
      ...all.map((path) => {
        const option = document.createElement("option");
        option.value = path;
        option.textContent = paths.includes(path) ? path : `${path} (not found)`;
        return option;
      }),
    );
    select.value = value;
  });
  select.addEventListener("change", () => onChange(select.value));
  return select;
}

// ── Schedule ───────────────────────────────────────────────────────────────────

// Monday first; values are Date.getDay() numbers.
const WEEKDAYS: [string, number][] = [
  ["Mon", 1],
  ["Tue", 2],
  ["Wed", 3],
  ["Thu", 4],
  ["Fri", 5],
  ["Sat", 6],
  ["Sun", 0],
];

function renderSchedule(): void {
  if (!scheduleEl || !selected) return;
  const schedule = selected.schedule;
  const changed = (rerender: boolean) => {
    // Times before an edit never count as missed, so changing the schedule cannot trigger a catch-up.
    schedule.changedAt = new Date().toISOString();
    if (rerender) renderSchedule();
    else void renderNextRun();
    scheduleSave();
  };

  const kind = document.createElement("select");
  kind.setAttribute("aria-label", "Run automatically");
  kind.append(
    new Option("Never (manual only)", "off"),
    new Option("When Thunderbird starts (once a day)", "startup"),
    new Option("Daily at a set time", "daily"),
    new Option("Every few hours", "interval"),
  );
  kind.value = schedule.kind;
  kind.addEventListener("change", () => {
    schedule.kind = kind.value as WorkflowScheduleKind;
    changed(true);
  });

  const row = document.createElement("div");
  row.className = "schedule-row";
  row.append(kind);

  if (schedule.kind === "daily") {
    const time = document.createElement("input");
    time.type = "time";
    time.setAttribute("aria-label", "Time of day");
    time.value = schedule.time;
    time.addEventListener("change", () => {
      if (!time.value) return;
      schedule.time = time.value;
      changed(false);
    });
    const days = checkboxGroup(WEEKDAYS, schedule.weekdays, (weekdays) => {
      schedule.weekdays = weekdays.sort();
      changed(false);
    });
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = "(none ticked = every day)";
    row.append("at", time, days, hint);
  } else if (schedule.kind === "interval") {
    const hours = document.createElement("input");
    hours.type = "number";
    hours.min = "1";
    hours.className = "days";
    hours.setAttribute("aria-label", "Hours between runs");
    hours.value = `${schedule.intervalHours}`;
    hours.addEventListener("change", () => {
      schedule.intervalHours = hours.valueAsNumber >= 1 ? Math.round(hours.valueAsNumber) : 1;
      hours.value = `${schedule.intervalHours}`;
      changed(false);
    });
    row.append("every", hours, "hours");
  }

  const parts: HTMLElement[] = [row];
  if (schedule.kind === "daily" || schedule.kind === "interval") {
    const label = document.createElement("label");
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = schedule.catchUp;
    box.addEventListener("change", () => {
      schedule.catchUp = box.checked;
      changed(false);
    });
    label.append(box, " If Thunderbird was closed at that time, run shortly after it starts");
    parts.push(label);
  }
  const next = document.createElement("p");
  next.id = "next-run";
  next.className = "hint";
  parts.push(next);
  scheduleEl.replaceChildren(...parts);
  void renderNextRun();
}

/** "Last run … · next run …" under the schedule controls. */
async function renderNextRun(): Promise<void> {
  const workflow = selected;
  if (!workflow) return;
  const times = await getWorkflowRunTimes(workflow.id);
  const el = document.querySelector<HTMLParagraphElement>("#next-run");
  if (!el || workflow !== selected) return;
  const format = (date: Date) => date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
  const parts = [times.lastStartedAt ? `Last run: ${format(new Date(times.lastStartedAt))}` : "Not run yet"];
  const now = new Date();
  if (workflow.schedule.kind === "startup") {
    parts.push(
      `next run: ${isRunDue(workflow.schedule, times, now) ? "at the next start" : "at the first start tomorrow"}`,
    );
  } else {
    const next = nextRunTime(workflow.schedule, times, now);
    if (next) parts.push(`next run: ${format(next)}`);
  }
  el.textContent = `${parts.join(" · ")}.`;
}

/**
 * Account + folder dropdowns for `folder`. `set` stores a changed folder; switching the account picks
 * that account's default folder and re-renders via `rerender`.
 */
function folderPicker(
  accountOptions: AccountInfo[],
  folder: FolderRef,
  set: (folder: FolderRef) => void,
  rerender: () => void,
): HTMLSelectElement[] {
  return [
    accountSelect(accountOptions, folder.accountId, async (accountId) => {
      set({ accountId, path: await defaultFolderPath(accountId) });
      rerender();
      scheduleSave();
    }),
    folderSelect(folder.accountId, folder.path, (path) => {
      set({ ...folder, path });
      scheduleSave();
    }),
  ];
}

/** A row of labelled checkboxes over `items` ([label, value]); `onChange` gets the new selection. */
function checkboxGroup<T>(items: [string, T][], selected: T[], onChange: (values: T[]) => void): HTMLDivElement {
  const group = document.createElement("div");
  group.className = "account-checks";
  let values = [...selected];
  for (const [text, value] of items) {
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = values.includes(value);
    box.addEventListener("change", () => {
      values = box.checked ? [...values, value] : values.filter((v) => v !== value);
      onChange([...values]);
    });
    const label = document.createElement("label");
    label.append(box, ` ${text}`);
    group.appendChild(label);
  }
  return group;
}

// ── Organise steps ─────────────────────────────────────────────────────────────

function renderOrganiseSteps(): void {
  if (!organiseStepsEl || !selected) return;
  const steps = selected.organise;
  organiseStepsEl.replaceChildren(
    ...steps.map((step, index) => {
      const row = document.createElement("div");
      row.className = "step";
      row.append(
        ...folderPicker(accounts, step.folder, (folder) => (step.folder = folder), renderOrganiseSteps),
        stepButtons(steps, index, renderOrganiseSteps),
      );
      return row;
    }),
  );
}

async function onAddOrganiseStep(): Promise<void> {
  if (!selected) return;
  // Default to the first account not used yet, so "one inbox per account" takes one click each.
  const used = new Set(selected.organise.map((step) => step.folder.accountId));
  const account = accounts.find((a) => !used.has(a.id) && !isLocalFoldersAccount(a)) ?? accounts[0];
  if (!account) {
    setStatus("No mail accounts found.");
    return;
  }
  selected.organise.push({ folder: { accountId: account.id, path: await defaultFolderPath(account.id) } });
  renderOrganiseSteps();
  scheduleSave();
}

// ── Report steps ───────────────────────────────────────────────────────────────

function renderReportSteps(): void {
  if (!reportStepsEl || !selected) return;
  const steps = selected.reports;
  reportStepsEl.replaceChildren(...steps.map((step, index) => buildReportStep(steps, step, index)));
}

function labelled(text: string, control: HTMLElement): [HTMLLabelElement, HTMLElement] {
  const label = document.createElement("label");
  label.textContent = text;
  const id = `field-${crypto.randomUUID()}`;
  control.id = id;
  label.htmlFor = id;
  return [label, control];
}

function buildReportStep(steps: WorkflowReportStep[], step: WorkflowReportStep, index: number): HTMLDivElement {
  const card = document.createElement("div");
  card.className = "report-step";

  const header = document.createElement("div");
  header.className = "row full";
  const name = document.createElement("input");
  name.type = "text";
  name.className = "grow";
  name.placeholder = "Name, e.g. Todo summary";
  name.setAttribute("aria-label", "Report name");
  name.value = step.name;
  name.addEventListener("input", () => {
    step.name = name.value;
    scheduleSave();
  });
  header.append(name, stepButtons(steps, index, renderReportSteps));

  const prompt = document.createElement("textarea");
  prompt.placeholder = "What should the report cover?";
  prompt.value = step.prompt;
  prompt.addEventListener("input", () => {
    step.prompt = prompt.value;
    scheduleSave();
  });

  const promptRow = document.createElement("div");
  promptRow.className = "full";
  promptRow.appendChild(prompt);
  if (savedPrompts.length > 0) {
    const load = document.createElement("select");
    load.setAttribute("aria-label", "Load a saved prompt");
    load.append(new Option("Load saved prompt…", ""), ...savedPrompts.map((p) => new Option(p.name, p.name)));
    load.addEventListener("change", () => {
      const chosen = savedPrompts.find((p) => p.name === load.value);
      if (!chosen) return;
      step.prompt = chosen.text;
      if (!step.name.trim()) step.name = chosen.name;
      renderReportSteps();
      scheduleSave();
    });
    promptRow.appendChild(load);
  }

  card.append(header, promptRow, ...labelled("Time window", buildTimeWindow(step)), ...buildScopeControls(step));
  return card;
}

/** "Last N days", or "since the last run" with N days as the first run's window. */
function buildTimeWindow(step: WorkflowReportStep): HTMLDivElement {
  const mode = document.createElement("select");
  mode.append(new Option("Last days", "days"), new Option("Since the last run", "since"));
  mode.value = step.sinceLastRun ? "since" : "days";
  mode.addEventListener("change", () => {
    step.sinceLastRun = mode.value === "since";
    renderReportSteps();
    scheduleSave();
  });

  const days = document.createElement("input");
  days.type = "number";
  days.min = "1";
  days.className = "days";
  days.setAttribute("aria-label", "Days in the past");
  days.value = `${step.days}`;
  days.addEventListener("change", () => {
    step.days = days.valueAsNumber > 0 ? Math.round(days.valueAsNumber) : 1;
    days.value = `${step.days}`;
    scheduleSave();
  });

  const row = document.createElement("div");
  row.className = "row";
  row.append(mode, ...(step.sinceLastRun ? ["(first run:", days, "days)"] : [days, "days"]));
  return row;
}

/** "Search in": a single folder, or a set of accounts (all folders); none ticked = every account. */
function buildScopeControls(step: WorkflowReportStep): HTMLElement[] {
  const mode = document.createElement("select");
  mode.append(new Option("Accounts (all folders)", "accounts"), new Option("A single folder", "folder"));
  mode.value = step.folderOnly ? "folder" : "accounts";
  mode.addEventListener("change", async () => {
    step.folderOnly = mode.value === "folder";
    if (step.folderOnly && !step.folder) {
      const accountId = step.accountIds[0] ?? reportAccounts[0]?.id ?? accounts[0]?.id ?? "";
      step.folder = { accountId, path: await defaultFolderPath(accountId) };
    }
    renderReportSteps();
    scheduleSave();
  });

  const detail = document.createElement("div");
  detail.className = "row";
  if (step.folderOnly && step.folder) {
    detail.append(...folderPicker(reportAccounts, step.folder, (folder) => (step.folder = folder), renderReportSteps));
  } else {
    const items = reportAccounts.map((account): [string, string] => [account.name, account.id]);
    const checks = checkboxGroup(items, step.accountIds, (accountIds) => {
      step.accountIds = accountIds;
      scheduleSave();
    });
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = "(none ticked = all accounts)";
    detail.append(checks, hint);
  }
  return [...labelled("Search in", mode), document.createElement("span"), detail];
}

function onAddReportStep(): void {
  if (!selected) return;
  selected.reports.push({
    name: "",
    prompt: "",
    days: defaultDays,
    sinceLastRun: false,
    folderOnly: false,
    folder: null,
    accountIds: [],
  });
  renderReportSteps();
  scheduleSave();
}

function setStatus(text: string): void {
  if (statusEl) statusEl.textContent = text;
}
