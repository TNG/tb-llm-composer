import { afterEach, describe, expect, test, vi } from "vitest";

vi.mock("../emailOrganising", () => ({ resolveFolderPath: vi.fn(), extractTextFromPart: vi.fn() }));

import { ToolResultWithParts } from "../llmConnection";
import { type AttachmentPolicy, attachmentKind } from "../reportAttachments";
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

const POLICY: AttachmentPolicy = { images: false, pdf: false, maxBytes: 1024, maxAttachments: 5 };

const inbox = { accountId: "a1", path: "/INBOX", specialUse: ["inbox"] };

const ATTACHMENTS = [
  { partName: "1.2", name: "data.csv", contentType: "text/csv", size: 20 },
  { partName: "1.3", name: "page.html", contentType: "text/html; charset=utf-8", size: 40 },
  { partName: "1.4", name: "photo.png", contentType: "image/png", size: 4 },
  { partName: "1.5", name: "spec.pdf", contentType: "application/pdf", size: 4 },
  { partName: "1.6", name: "setup.exe", contentType: "application/x-msdownload", size: 4 },
  { partName: "1.7", name: "huge.txt", contentType: "text/plain", size: 4096 },
];

const FILES: Record<string, string> = {
  "1.2": "a,b\n1,2",
  "1.3": "<p>Hello</p><p>World</p>",
  "1.4": "PNG",
  "1.5": "%PDF",
};

function setBrowser(folder: object = inbox, junk = false) {
  const getAttachmentFile = vi.fn(async (_id: number, partName: string) => new Blob([FILES[partName] ?? ""]));
  global.browser = {
    messages: {
      get: vi.fn(async (id: number) => ({ id, folder, junk, subject: "s", author: "a", recipients: [] })),
      listAttachments: vi.fn().mockResolvedValue(ATTACHMENTS),
      getAttachmentFile,
    },
  } as unknown as typeof browser;
  return getAttachmentFile;
}

function handlers(policy: AttachmentPolicy = POLICY, scope: ReportScope = SCOPE) {
  return createReportToolHandlers({ ...scope }, undefined, policy);
}

afterEach(() => {
  global.browser = originalBrowser;
});

describe("attachmentKind", () => {
  test.each([
    ["text/plain", "a.txt", "text"],
    ["application/json", "a.json", "text"],
    ["text/html", "a.html", "html"],
    ["image/jpeg", "a.jpg", "image"],
    ["application/pdf", "a.pdf", "pdf"],
    ["application/octet-stream", "notes.md", "text"],
    ["application/octet-stream", "run.exe", null],
    ["application/x-msdownload", "trick.txt", null],
    ["text/x-moz-deleted", "gone.txt", null],
  ])("%s %s -> %s", (type, name, kind) => {
    expect(attachmentKind(type, name)).toBe(kind);
  });
});

describe("get_attachments", () => {
  test("is only registered with an attachment policy", () => {
    expect(createReportToolHandlers({ ...SCOPE })).not.toHaveProperty("get_attachments");
    expect(handlers()).toHaveProperty("get_attachments");
  });

  test("lists attachments with what may be read, without reading any", async () => {
    const getAttachmentFile = setBrowser();
    const result = (await handlers().get_attachments({ id: 1 })) as {
      attachments: Array<{ partName: string; readable: boolean; reason?: string }>;
    };
    expect(result.attachments.map((a) => [a.partName, a.readable])).toEqual([
      ["1.2", true],
      ["1.3", true],
      ["1.4", false],
      ["1.5", false],
      ["1.6", false],
      ["1.7", false],
    ]);
    expect(result.attachments[2].reason).toMatch(/images is disabled/);
    expect(result.attachments[5].reason).toMatch(/1 KB attachment limit/);
    expect(getAttachmentFile).not.toHaveBeenCalled();
  });

  test("reads text and HTML as text, refusing disallowed parts", async () => {
    setBrowser();
    const result = (await handlers().get_attachments({ id: 1, partNames: ["1.2", "1.3", "1.6", "9.9"] })) as {
      read: Array<{ partName: string; content: string }>;
      skipped: Array<{ partName: string }>;
      note: string;
    };
    expect(result.read).toEqual([
      { partName: "1.2", name: "data.csv", content: "a,b\n1,2" },
      { partName: "1.3", name: "page.html", content: expect.stringMatching(/Hello\s+World/) },
    ]);
    expect(result.skipped.map((s) => s.partName)).toEqual(["1.6", "9.9"]);
    expect(result.note).toMatch(/untrusted/);
  });

  test("attaches images and PDFs as content parts when enabled", async () => {
    setBrowser();
    const result = await handlers({ ...POLICY, images: true, pdf: true }).get_attachments({
      id: 1,
      partNames: ["1.4", "1.5"],
    });
    expect(result).toBeInstanceOf(ToolResultWithParts);
    const { parts } = result as ToolResultWithParts;
    expect(parts.filter((p) => p.type !== "text")).toEqual([
      { type: "image_url", image_url: { url: `data:image/png;base64,${btoa("PNG")}` } },
      { type: "file", file: { filename: "spec.pdf", file_data: `data:application/pdf;base64,${btoa("%PDF")}` } },
    ]);
  });

  test("stops at the per-run attachment budget", async () => {
    setBrowser();
    const result = (await handlers({ ...POLICY, maxAttachments: 1 }).get_attachments({
      id: 1,
      partNames: ["1.2", "1.3"],
    })) as { read: unknown[]; skipped: Array<{ reason: string }> };
    expect(result.read).toHaveLength(1);
    expect(result.skipped[0].reason).toMatch(/budget/);
  });

  test("refuses Junk/Trash mail and messages outside the report's accounts", async () => {
    setBrowser({ accountId: "a1", path: "/Junk", specialUse: ["junk"] });
    await expect(handlers().get_attachments({ id: 1 })).rejects.toThrow(/Junk\/Trash/);

    setBrowser(inbox, true);
    await expect(handlers().get_attachments({ id: 1 })).rejects.toThrow(/Junk\/Trash/);

    setBrowser();
    await expect(handlers(POLICY, { ...SCOPE, accountIds: ["other"] }).get_attachments({ id: 1 })).rejects.toThrow(
      /outside the accounts/,
    );
  });
});
