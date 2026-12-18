import { afterEach, describe, expect, test, vi } from "vitest";

const { resolveFolderPathMock, extractTextFromPartMock } = vi.hoisted(() => ({
  resolveFolderPathMock: vi.fn(),
  extractTextFromPartMock: vi.fn(),
}));

vi.mock("../emailOrganising", () => ({
  resolveFolderPath: resolveFolderPathMock,
  extractTextFromPart: extractTextFromPartMock,
}));

import { isExcludedFolder, isExcludedMessage, loadExcludedFolders } from "../reportExclusions";
import { createReportToolHandlers, type ReportScope } from "../reportTools";

const originalBrowser = global.browser;

const SCOPE: ReportScope = {
  folderOnly: false,
  folder: null,
  defaultDays: 30,
  maxSearchResults: 50,
  maxMessageBodies: 25,
  maxTotalBodyChars: 60000,
  accountIds: [],
};

const inbox = { accountId: "a1", path: "/INBOX", specialUse: ["inbox"] };
const junk = { accountId: "a1", path: "/Junk", specialUse: ["junk"] };
const trash = { accountId: "a1", path: "/Trash", specialUse: ["trash"] };
const trashChild = { accountId: "a1", path: "/Trash/Old" };

function header(id: number, folder: object, extra: object = {}) {
  return { id, folder, subject: `s${id}`, author: "x@example.com", recipients: [], junk: false, ...extra };
}

function setBrowser(messages: Record<string, unknown>): void {
  global.browser = {
    folders: {
      query: vi.fn(async ({ specialUse }: { specialUse: string[] }) =>
        specialUse[0] === "junk" ? [junk] : specialUse[0] === "trash" ? [trash] : [],
      ),
    },
    messages: { continueList: vi.fn(), get: vi.fn(), getFull: vi.fn(), ...messages },
  } as unknown as typeof browser;
}

afterEach(() => {
  global.browser = originalBrowser;
  vi.clearAllMocks();
});

describe("reportExclusions", () => {
  test("excludes Junk/Trash folders, their subfolders, and junk-marked messages", async () => {
    setBrowser({});
    const excluded = await loadExcludedFolders();
    expect(isExcludedFolder(inbox as browser.folders.MailFolder, excluded)).toBe(false);
    expect(isExcludedFolder(junk as browser.folders.MailFolder, [])).toBe(true);
    expect(isExcludedFolder(trashChild as browser.folders.MailFolder, excluded)).toBe(true);
    expect(isExcludedFolder({ accountId: "a2", path: "/Trash/Old" } as browser.folders.MailFolder, excluded)).toBe(
      false,
    );
    expect(
      isExcludedMessage(header(1, inbox, { junk: true }) as unknown as browser.messages.MessageHeader, excluded),
    ).toBe(true);
  });

  test("search_messages and aggregate_messages skip excluded messages", async () => {
    const query = vi.fn().mockResolvedValue({
      messages: [header(1, inbox), header(2, junk), header(3, trashChild), header(4, inbox, { junk: true })],
    });
    setBrowser({ query });
    const handlers = createReportToolHandlers({ ...SCOPE });

    const search = (await handlers.search_messages({})) as { hits: Array<{ id: number }> };
    expect(search.hits.map((h) => h.id)).toEqual([1]);

    const aggregate = (await handlers.aggregate_messages({ groupBy: "author" })) as { totalMatched: number };
    expect(aggregate.totalMatched).toBe(1);
  });

  test("get_messages refuses excluded messages without reading their body", async () => {
    extractTextFromPartMock.mockReturnValue("body");
    const get = vi.fn(async (id: number) => header(id, id === 2 ? junk : inbox));
    const getFull = vi.fn().mockResolvedValue({ body: "body" });
    setBrowser({ get, getFull });

    const result = (await createReportToolHandlers({ ...SCOPE }).get_messages({ ids: [1, 2] })) as {
      messages: Array<{ id: number }>;
      skipped: Array<{ id: number; reason: string }>;
    };

    expect(result.messages.map((m) => m.id)).toEqual([1]);
    expect(result.skipped).toEqual([{ id: 2, reason: expect.stringMatching(/Junk\/Trash/) }]);
    expect(getFull).toHaveBeenCalledTimes(1);
  });

  test("get_thread refuses an excluded message", async () => {
    setBrowser({ get: vi.fn().mockResolvedValue(header(5, trash)) });
    await expect(createReportToolHandlers({ ...SCOPE }).get_thread({ id: 5 })).rejects.toThrow(/Junk\/Trash/);
  });

  test("a folder-only report on a Junk folder fails", async () => {
    resolveFolderPathMock.mockResolvedValue({ ...junk, id: "junk-id" });
    setBrowser({ query: vi.fn().mockResolvedValue({ messages: [] }) });
    const handlers = createReportToolHandlers({
      ...SCOPE,
      folderOnly: true,
      folder: { accountId: "a1", path: "/Junk" },
    });
    await expect(handlers.search_messages({})).rejects.toThrow(/Junk\/Trash folder/);
  });
});
