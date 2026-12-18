import { afterAll, beforeEach, describe, expect, type Mock, test, vi } from "vitest";
import type { OrganisePlan } from "../emailOrganising";
import { defaultSchedule, type Workflow, type WorkflowRunResult } from "../workflows";
import { memoryStorage } from "./testUtils";

const { planOrganiseFolderMock, resolveFolderPathMock, generateReportMock } = vi.hoisted(() => ({
  planOrganiseFolderMock: vi.fn(),
  resolveFolderPathMock: vi.fn(),
  generateReportMock: vi.fn(),
}));

vi.mock("../emailOrganising", async () => {
  const actual = await vi.importActual<typeof import("../emailOrganising")>("../emailOrganising");
  return {
    ...actual,
    listAccountInfos: vi.fn(async () => [
      { id: "work", name: "Work", type: "imap" },
      { id: "home", name: "Home", type: "imap" },
      { id: "local", name: "Local Folders", type: "none" },
    ]),
    planOrganiseFolder: planOrganiseFolderMock,
    resolveFolderPath: resolveFolderPathMock,
  };
});

vi.mock("../reportGeneration", () => ({ generateReport: generateReportMock }));

vi.mock("../optionsParams", async () => {
  const actual = await vi.importActual<typeof import("../optionsParams")>("../optionsParams");
  return { ...actual, getPluginOptions: vi.fn(async () => actual.DEFAULT_OPTIONS) };
});

import { resumeWorkflowRun, startWorkflowRun, toReportRequest, type WorkflowRunUi } from "../workflowRunner";

const originalBrowser = global.browser;

const singlePlan = (accountId: string, messageId: number): OrganisePlan => ({
  entries: [{ messageId, author: "a", subject: "s", proposedFolderIndex: 0, viaPreFilter: false, sourceIndex: 0 }],
  folders: [{ path: "/Done", name: "Done", accountId }],
  resolvedFolders: [{ accountId, path: "/Done", name: "Done" }],
  sources: [{ accountId, path: "/INBOX", name: "Inbox" }],
});

const morning: Workflow = {
  id: "wf",
  name: "Morning",
  organise: [
    { folder: { accountId: "work", path: "/INBOX" } },
    { folder: { accountId: "home", path: "/INBOX" } },
    { folder: { accountId: "home", path: "/Gone" } },
  ],
  reports: [
    {
      name: "Todos",
      prompt: "List todos",
      days: 1,
      sinceLastRun: false,
      folderOnly: false,
      folder: null,
      accountIds: ["work"],
    },
  ],
  schedule: defaultSchedule(),
};

describe("workflow runs", () => {
  let session: ReturnType<typeof memoryStorage>;
  let local: ReturnType<typeof memoryStorage>;
  let ui: {
    onStatus: Mock<WorkflowRunUi["onStatus"]>;
    openReview: Mock<WorkflowRunUi["openReview"]>;
    showResults: Mock<WorkflowRunUi["showResults"]>;
  };

  beforeEach(() => {
    session = memoryStorage();
    local = memoryStorage();
    global.browser = { storage: { session, local } } as unknown as typeof browser;
    ui = {
      onStatus: vi.fn<WorkflowRunUi["onStatus"]>(),
      openReview: vi.fn<WorkflowRunUi["openReview"]>(),
      showResults: vi.fn<WorkflowRunUi["showResults"]>(),
    };
    planOrganiseFolderMock.mockReset();
    resolveFolderPathMock.mockReset();
    generateReportMock.mockReset();
    resolveFolderPathMock.mockImplementation(async (path: string, accountId: string) =>
      path === "/Gone" ? null : { accountId, path, name: path },
    );
    generateReportMock.mockResolvedValue({ report: "- todo", files: [], messages: [], scope: {} });
  });

  afterAll(() => {
    global.browser = originalBrowser;
  });

  test("plans every folder, then waits for one combined review before any report", async () => {
    planOrganiseFolderMock.mockImplementation(async (folder: { accountId: string }) =>
      singlePlan(folder.accountId, folder.accountId === "work" ? 1 : 2),
    );

    const outcome = await startWorkflowRun(morning, new AbortController().signal, ui);

    expect(outcome).toBe("awaiting-review");
    expect(generateReportMock).not.toHaveBeenCalled();
    expect(ui.openReview).toHaveBeenCalledTimes(1);
    const [plan, labels] = ui.openReview.mock.calls[0];
    expect(plan.sources).toHaveLength(2);
    expect(plan.entries.map((e: { sourceIndex: number }) => e.sourceIndex)).toEqual([0, 1]);
    expect(labels).toEqual(["Work / /INBOX", "Home / /INBOX"]);
    // The run state survives a background suspension until the review resumes it.
    expect(Object.keys(session.data)).toHaveLength(1);
  });

  test("confirming the review records per-folder tallies and runs the reports", async () => {
    planOrganiseFolderMock.mockImplementation(async (folder: { accountId: string }) => singlePlan(folder.accountId, 1));
    await startWorkflowRun(morning, new AbortController().signal, ui);
    const runId = ui.openReview.mock.calls[0][2].runId;

    const tallies = [
      { moved: 1, keptInPlace: 0, errors: 0, aborted: false },
      { moved: 0, keptInPlace: 1, errors: 0, aborted: false },
    ];
    expect(await resumeWorkflowRun(runId, tallies, new AbortController().signal, ui)).toBe("finished");

    const result = ui.showResults.mock.calls[0][0] as WorkflowRunResult;
    expect(result.organise.map((o) => o.status)).toEqual(["applied", "applied", "error"]);
    expect(result.organise[1].result).toEqual(tallies[1]);
    expect(result.organise[2].error).toBe("Folder not found.");
    expect(result.reports).toEqual([expect.objectContaining({ title: "Todos", report: "- todo" })]);
    expect(local.data.workflowLastResult).toEqual(result);
    // A run resumes once only: a second review event (e.g. the window closing afterwards) is ignored.
    expect(await resumeWorkflowRun(runId, null, new AbortController().signal, ui)).toBeUndefined();
    expect(generateReportMock).toHaveBeenCalledTimes(1);
  });

  test("dismissing the review skips every move but still runs the reports", async () => {
    planOrganiseFolderMock.mockImplementation(async (folder: { accountId: string }) => singlePlan(folder.accountId, 1));
    await startWorkflowRun(morning, new AbortController().signal, ui);
    const runId = ui.openReview.mock.calls[0][2].runId;

    await resumeWorkflowRun(runId, null, new AbortController().signal, ui);

    const result = ui.showResults.mock.calls[0][0] as WorkflowRunResult;
    expect(result.organise.map((o) => o.status)).toEqual(["skipped", "skipped", "error"]);
    expect(generateReportMock).toHaveBeenCalledTimes(1);
  });

  test("goes straight to the reports when nothing would move", async () => {
    planOrganiseFolderMock.mockResolvedValue(null);

    expect(await startWorkflowRun(morning, new AbortController().signal, ui)).toBe("finished");
    expect(ui.openReview).not.toHaveBeenCalled();
    const result = ui.showResults.mock.calls[0][0] as WorkflowRunResult;
    expect(result.organise.map((o) => o.status)).toEqual(["empty", "empty", "error"]);
  });

  test("skips the review when every planned email stays in place", async () => {
    planOrganiseFolderMock.mockImplementation(async (folder: { accountId: string }) => {
      const plan = singlePlan(folder.accountId, 1);
      return { ...plan, entries: plan.entries.map((entry) => ({ ...entry, proposedFolderIndex: null })) };
    });

    expect(await startWorkflowRun(morning, new AbortController().signal, ui)).toBe("finished");
    expect(ui.openReview).not.toHaveBeenCalled();
    const result = ui.showResults.mock.calls[0][0] as WorkflowRunResult;
    expect(result.organise.map((o) => o.status)).toEqual(["applied", "applied", "error"]);
    expect(result.organise[0].result).toEqual({ moved: 0, keptInPlace: 1, errors: 0, aborted: false });
  });

  test("a report whose accounts are all gone fails instead of searching every account", async () => {
    planOrganiseFolderMock.mockResolvedValue(null);
    const gone = { ...morning, reports: [{ ...morning.reports[0], accountIds: ["removed"] }] };

    await startWorkflowRun(gone, new AbortController().signal, ui);

    expect(generateReportMock).not.toHaveBeenCalled();
    const result = ui.showResults.mock.calls[0][0] as WorkflowRunResult;
    expect(result.reports[0].error).toMatch(/available/);
    expect(result.reports[0].request.accountIds).toEqual(["removed"]);
  });

  test("cancelling while planning stops the run without a review or reports", async () => {
    const controller = new AbortController();
    planOrganiseFolderMock.mockImplementation(async (folder: { accountId: string }) => {
      controller.abort();
      return singlePlan(folder.accountId, 1);
    });

    expect(await startWorkflowRun(morning, controller.signal, ui)).toBe("aborted");
    expect(ui.openReview).not.toHaveBeenCalled();
    expect(generateReportMock).not.toHaveBeenCalled();
  });

  test("a failing report is recorded and the next one still runs", async () => {
    planOrganiseFolderMock.mockResolvedValue(null);
    generateReportMock.mockRejectedValueOnce(new Error("endpoint down"));
    const twoReports = { ...morning, reports: [morning.reports[0], { ...morning.reports[0], name: "Digest" }] };

    await startWorkflowRun(twoReports, new AbortController().signal, ui);

    const result = ui.showResults.mock.calls[0][0] as WorkflowRunResult;
    expect(result.reports.map((r) => [r.title, r.error ?? r.report])).toEqual([
      ["Todos", "endpoint down"],
      ["Digest", "- todo"],
    ]);
  });
});

describe("report requests from workflow steps", () => {
  const accounts = [
    { id: "work", name: "Work", type: "imap" },
    { id: "home", name: "Home", type: "imap" },
  ];
  const step = {
    name: "",
    prompt: "p",
    days: 2,
    sinceLastRun: false,
    folderOnly: false,
    folder: null,
    accountIds: [] as string[],
  };

  test("no account restriction when every listed account is searched", () => {
    expect(toReportRequest(step, accounts, 2)).toMatchObject({ accountIds: [], folderOnly: false });
    expect(toReportRequest({ ...step, accountIds: ["work", "home"] }, accounts, 2).accountIds).toEqual([]);
  });

  test("an explicit list when only some accounts are chosen, or some are hidden", () => {
    expect(toReportRequest({ ...step, accountIds: ["home"] }, accounts, 2)).toMatchObject({
      accountIds: ["home"],
      accountNames: ["Home"],
    });
    expect(toReportRequest(step, accounts, 3).accountIds).toEqual(["work", "home"]);
  });

  test("a single-folder step searches that folder's account", () => {
    const folder = { accountId: "home", path: "/INBOX/GitHub" };
    expect(toReportRequest({ ...step, folderOnly: true, folder }, accounts, 2)).toEqual({
      prompt: "p",
      days: 2,
      folderOnly: true,
      folder,
      accountIds: ["home"],
      accountNames: ["Home"],
    });
  });

  test("a since-last-run step covers the time since the last completed run, else its days", () => {
    const now = new Date("2026-12-04T09:00:00Z");
    const last = "2026-12-03T21:00:00Z";
    expect(toReportRequest({ ...step, sinceLastRun: true }, accounts, 2, last, now)).toMatchObject({
      days: 0.5,
      since: last,
    });
    const firstRun = toReportRequest({ ...step, sinceLastRun: true }, accounts, 2, undefined, now);
    expect(firstRun.days).toBe(2);
    expect(firstRun.since).toBeUndefined();
    expect(toReportRequest(step, accounts, 2, last, now).days).toBe(2);
  });
});
