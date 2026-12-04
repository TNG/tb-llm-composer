import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { applyOrganisePlan, mergeOrganisePlans, type OrganisePlan } from "../emailOrganising";
import {
  defaultSchedule,
  deleteWorkflow,
  getWorkflow,
  getWorkflows,
  reportStepTitle,
  saveWorkflow,
  type Workflow,
} from "../workflows";

const originalBrowser = global.browser;

/** A minimal in-memory storage area with the browser.storage get/set/remove semantics used here. */
function memoryStorage(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: vi.fn(async (keys: string | string[]) => {
      const list = Array.isArray(keys) ? keys : [keys];
      return Object.fromEntries(list.filter((key) => key in data).map((key) => [key, data[key]]));
    }),
    set: vi.fn(async (items: Record<string, unknown>) => {
      Object.assign(data, items);
    }),
    remove: vi.fn(async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) delete data[key];
    }),
  };
}

const workflow = (id: string, name = id): Workflow => ({
  id,
  name,
  organise: [],
  reports: [],
  schedule: defaultSchedule(),
});

afterAll(() => {
  global.browser = originalBrowser;
});

describe("workflow storage", () => {
  let sync: ReturnType<typeof memoryStorage>;
  let local: ReturnType<typeof memoryStorage>;
  beforeEach(() => {
    sync = memoryStorage();
    local = memoryStorage();
    global.browser = { storage: { sync, local } } as unknown as typeof browser;
  });

  test("saves each workflow under its own key and keeps the creation order", async () => {
    await saveWorkflow(workflow("a", "Morning"));
    await saveWorkflow(workflow("b", "Evening"));
    await saveWorkflow({ ...workflow("a"), name: "Morning run" });

    expect(sync.data.workflowIds).toEqual(["a", "b"]);
    expect(Object.keys(sync.data)).toEqual(expect.arrayContaining(["workflow:a", "workflow:b"]));
    expect((await getWorkflows()).map((wf) => wf.name)).toEqual(["Morning run", "Evening"]);
  });

  test("deleting removes both the index entry and the data", async () => {
    await saveWorkflow(workflow("a"));
    await saveWorkflow(workflow("b"));
    local.data["workflowRunTimes:a"] = { lastStartedAt: "2026-01-01T00:00:00Z" };
    await deleteWorkflow("a");

    expect(sync.data.workflowIds).toEqual(["b"]);
    expect(sync.data["workflow:a"]).toBeUndefined();
    expect(await getWorkflow("a")).toBeNull();
    expect(local.data["workflowRunTimes:a"]).toBeUndefined();
  });

  test("normalises partial or broken stored data instead of failing", async () => {
    sync.data.workflowIds = ["ok", "missing"];
    sync.data["workflow:ok"] = {
      id: "ok",
      name: "  ",
      organise: [{ folder: { accountId: "acc", path: "/INBOX" } }, { folder: null }],
      reports: [{ prompt: "Todos", days: -3, folderOnly: true, folder: null }, { name: "no prompt" }],
    };

    const [loaded, ...rest] = await getWorkflows();
    expect(rest).toEqual([]);
    expect(loaded.name).toBe("Untitled workflow");
    expect(loaded.organise).toEqual([{ folder: { accountId: "acc", path: "/INBOX" } }]);
    // A folder-only report without a folder falls back to an all-accounts search.
    expect(loaded.reports).toEqual([
      { name: "", prompt: "Todos", days: 1, sinceLastRun: false, folderOnly: false, folder: null, accountIds: [] },
    ]);
    // Workflows saved before schedules existed are manual-only, and nothing counts as missed.
    expect(loaded.schedule).toMatchObject({ kind: "off", changedAt: new Date(0).toISOString() });
  });

  test("normalises a stored schedule", async () => {
    sync.data.workflowIds = ["s"];
    sync.data["workflow:s"] = {
      id: "s",
      name: "S",
      organise: [],
      reports: [],
      schedule: { kind: "daily", time: "25:00", weekdays: [5, 1, 1, 9], intervalHours: -1, catchUp: false },
    };
    const [loaded] = await getWorkflows();
    expect(loaded.schedule).toMatchObject({
      kind: "daily",
      time: "08:00",
      weekdays: [1, 5],
      intervalHours: 4,
      catchUp: false,
    });
  });

  test("report step titles fall back to the prompt, then to the position", () => {
    const step = {
      name: "",
      prompt: "",
      days: 1,
      sinceLastRun: false,
      folderOnly: false,
      folder: null,
      accountIds: [],
    };
    expect(reportStepTitle({ ...step, name: " Digest " }, 0)).toBe("Digest");
    expect(reportStepTitle({ ...step, prompt: "List my open todos" }, 0)).toBe("List my open todos");
    expect(reportStepTitle(step, 2)).toBe("Report 3");
  });
});

describe("combined organise plans", () => {
  const folder = (accountId: string, path: string) => ({ id: `${accountId}:${path}`, accountId, path, name: path });
  const plan = (accountId: string, sourcePath: string, messageId: number): OrganisePlan => ({
    entries: [
      { messageId, author: "a", subject: "s", proposedFolderIndex: 1, viaPreFilter: false, sourceIndex: 0 },
      {
        messageId: messageId + 1,
        author: "a",
        subject: "s",
        proposedFolderIndex: null,
        viaPreFilter: true,
        sourceIndex: 0,
      },
    ],
    folders: [
      { path: "/Work", name: "Work", accountId },
      { path: "/News", name: "News", accountId },
    ],
    resolvedFolders: [folder(accountId, "/Work"), folder(accountId, "/News")],
    sources: [{ accountId, path: sourcePath, name: sourcePath }],
  });

  test("merging re-indexes sources and shares destinations within an account", () => {
    const merged = mergeOrganisePlans([
      plan("work", "/INBOX", 1),
      plan("work", "/Other", 10),
      plan("home", "/INBOX", 20),
    ]);

    expect(merged.sources.map((s) => `${s.accountId}${s.path}`)).toEqual(["work/INBOX", "work/Other", "home/INBOX"]);
    // Two sources in the "work" account share its two destinations; "home" adds its own.
    expect(merged.folders.map((f) => `${f.accountId}${f.path}`)).toEqual([
      "work/Work",
      "work/News",
      "home/Work",
      "home/News",
    ]);
    expect(merged.resolvedFolders.map((f) => f?.id)).toEqual(["work:/Work", "work:/News", "home:/Work", "home:/News"]);
    expect(merged.entries.map((e) => [e.messageId, e.sourceIndex, e.proposedFolderIndex])).toEqual([
      [1, 0, 1],
      [2, 0, null],
      [10, 1, 1],
      [11, 1, null],
      [20, 2, 3],
      [21, 2, null],
    ]);
  });

  test("applying moves each source's emails and reports tallies per source", async () => {
    const move = vi.fn().mockResolvedValue(undefined);
    global.browser = { messages: { move } } as unknown as typeof browser;
    const merged = mergeOrganisePlans([plan("work", "/INBOX", 1), plan("home", "/INBOX", 20)]);

    const results = await applyOrganisePlan(
      [
        { messageId: 1, folderIndex: 1 },
        { messageId: 2, folderIndex: null },
        { messageId: 20, folderIndex: 3 },
        { messageId: 21, folderIndex: 2 },
      ],
      merged.entries,
      merged.resolvedFolders,
      merged.sources,
      new AbortController().signal,
      true,
    );

    expect(results).toEqual([
      { moved: 1, keptInPlace: 1, errors: 0, aborted: false },
      { moved: 2, keptInPlace: 0, errors: 0, aborted: false },
    ]);
    expect(move).toHaveBeenCalledWith([1], "work:/News");
    expect(move).toHaveBeenCalledWith([20], "home:/News");
    expect(move).toHaveBeenCalledWith([21], "home:/Work");
  });
});
