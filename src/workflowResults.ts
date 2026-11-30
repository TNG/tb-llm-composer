import type { OrganiseResult } from "./emailOrganising";
import { rememberPopupSize } from "./popupSize";
import { renderReportHtml, stripCitations } from "./reportMarkdown";
import {
  getLastWorkflowResult,
  LAST_RESULT_KEY,
  type WorkflowOrganiseOutcome,
  type WorkflowRunResult,
} from "./workflows";

const titleEl = document.querySelector<HTMLHeadingElement>("#title");
const subtitleEl = document.querySelector<HTMLParagraphElement>("#subtitle");
const statusEl = document.querySelector<HTMLParagraphElement>("#status");
const resultsEl = document.querySelector<HTMLElement>("#results");

init().catch((e) => {
  console.error("WORKFLOW-RESULTS: initialization failed", e);
  setStatus("Could not load the workflow results.");
});

async function init(): Promise<void> {
  rememberPopupSize("workflowResults");
  resultsEl?.addEventListener("click", (event) => void onResultsClick(event));
  // A run finishing while this window is open replaces what it shows.
  browser.storage.onChanged.addListener((changes: Record<string, unknown>, areaName: string) => {
    if (areaName === "local" && LAST_RESULT_KEY in changes) void load();
  });
  await load();
}

async function load(): Promise<void> {
  const result = await getLastWorkflowResult();
  if (!result) {
    setStatus("No workflow has run yet.");
    resultsEl?.replaceChildren();
    return;
  }
  render(result);
}

function render(result: WorkflowRunResult): void {
  if (titleEl) titleEl.textContent = `Workflow "${result.workflowName}"`;
  document.title = `Workflow results — ${result.workflowName}`;
  const finished = new Date(result.finishedAt).toLocaleString();
  if (subtitleEl) subtitleEl.textContent = `${result.aborted ? "Cancelled" : "Finished"} ${finished}.`;
  setStatus("");
  if (!resultsEl) return;
  resultsEl.replaceChildren();

  if (result.organise.length > 0) {
    const card = createCard("Organise");
    const list = document.createElement("ul");
    list.className = "organise-list";
    for (const outcome of result.organise) {
      const item = document.createElement("li");
      item.textContent = `${outcome.label}: ${describeOrganise(outcome)}`;
      if (outcome.status === "error") item.className = "error";
      list.appendChild(item);
    }
    card.appendChild(list);
    resultsEl.appendChild(card);
  }

  result.reports.forEach((report, index) => {
    const card = createCard(report.title);
    if (report.report) {
      const text = report.report;
      addHeaderButton(card, "Copy", () => void copyReport(text));
      addHeaderButton(card, "Save .md", () => saveReport(report.title, text));
      addHeaderButton(card, "Refine…", () => void openInReportWindow(index));
      const article = document.createElement("article");
      article.className = "report-rendered";
      article.appendChild(renderReportHtml(text));
      card.appendChild(article);
    } else {
      const error = document.createElement("p");
      error.className = "error";
      error.textContent = report.error ?? "No report.";
      card.appendChild(error);
    }
    resultsEl.appendChild(card);
  });

  if (result.organise.length === 0 && result.reports.length === 0) setStatus("This workflow has no steps.");
}

/** One-line summary of an organise step's outcome. */
function describeOrganise(outcome: WorkflowOrganiseOutcome): string {
  switch (outcome.status) {
    case "empty":
      return "nothing to organise";
    case "error":
      return `failed — ${outcome.error ?? "unknown error"}`;
    case "skipped":
      return `${outcome.planned ?? 0} email(s) reviewed, moves skipped`;
    case "planned":
      return `${outcome.planned ?? 0} email(s) awaiting review`;
    case "applied":
      return outcome.result ? describeTallies(outcome.result) : "moves applied";
  }
}

function describeTallies(result: OrganiseResult): string {
  const errors = result.errors > 0 ? `, ${result.errors} failed` : "";
  return `${result.moved} moved, ${result.keptInPlace} kept in place${errors}${result.aborted ? " (aborted)" : ""}`;
}

function createCard(title: string): HTMLElement {
  const card = document.createElement("section");
  card.className = "card";
  const header = document.createElement("div");
  header.className = "card-header";
  const heading = document.createElement("h2");
  heading.textContent = title;
  header.appendChild(heading);
  card.appendChild(header);
  return card;
}

function addHeaderButton(card: HTMLElement, label: string, onClick: () => void): void {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = label;
  button.addEventListener("click", onClick);
  card.querySelector(".card-header")?.appendChild(button);
}

async function copyReport(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(stripCitations(text));
    setStatus("Report copied to clipboard.");
  } catch (e) {
    setStatus(`Could not copy: ${(e as Error).message}`);
  }
}

/** Download a report as markdown (citations stripped: their ids only resolve in this session). */
function saveReport(title: string, text: string): void {
  const blob = new Blob([stripCitations(text)], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${fileSlug(title)}-${new Date().toISOString().slice(0, 10)}.md`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  setStatus("Report saved.");
}

/** A filesystem-safe lowercase name derived from a report title. */
function fileSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return slug || "report";
}

async function openInReportWindow(index: number): Promise<void> {
  try {
    await browser.runtime.sendMessage({ type: "open-workflow-report", index });
  } catch (e) {
    setStatus(`Could not open the report window: ${(e as Error).message}`);
  }
}

/** Open or reply to the email behind a clicked citation chip. */
async function onResultsClick(event: Event): Promise<void> {
  const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(".email-open, .email-reply");
  if (!button) return;
  const id = Number(button.dataset.emailId);
  if (!Number.isFinite(id)) return;
  const reply = button.classList.contains("email-reply");
  const response = (await browser.runtime
    .sendMessage({ type: reply ? "reply-email" : "open-email", id })
    .catch((e: unknown) => ({ error: (e as Error).message }))) as { ok?: true; error?: string } | undefined;
  if (response?.error) setStatus(response.error);
}

function setStatus(text: string): void {
  if (statusEl) statusEl.textContent = text;
}
