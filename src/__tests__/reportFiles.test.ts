import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createFileHandler,
  mergeReportFiles,
  type ReportFile,
  sanitiseFileName,
  saveReportFiles,
} from "../reportFiles";

const originalBrowser = global.browser;

afterEach(() => {
  global.browser = originalBrowser;
  vi.useRealTimers();
});

describe("sanitiseFileName", () => {
  test.each([
    ["report.md", "report.md"],
    ["../../etc/passwd.txt", "passwd.txt"],
    ["C:\\Windows\\evil.csv", "evil.csv"],
    ["..hidden.json", "hidden.json"],
    ['a<b>:"c|d?*.ics', "a_b___c_d__.ics"],
    ["Data.CSV", "Data.csv"],
  ])("%s -> %s", (input, expected) => {
    expect(sanitiseFileName(input)).toBe(expected);
  });

  test.each(["run.exe", "script.js", "noextension", ".md", "trailing.txt/"])("rejects %s", (input) => {
    expect(() => sanitiseFileName(input)).toThrow();
  });

  test("shortens long names but keeps the extension", () => {
    const name = sanitiseFileName(`${"x".repeat(300)}.csv`);
    expect(name.length).toBe(100);
    expect(name.endsWith(".csv")).toBe(true);
  });
});

describe("create_file", () => {
  test("collects files, replacing one of the same name, up to the per-run limit", async () => {
    const files: ReportFile[] = [];
    const handler = createFileHandler(files);
    await handler({ name: "a.csv", content: "1" });
    await handler({ name: "a.csv", content: "2" });
    expect(files).toEqual([{ name: "a.csv", mimeType: "text/csv", content: "2" }]);

    for (let i = 0; i < 9; i++) await handler({ name: `f${i}.txt`, content: "" });
    await expect(handler({ name: "one-too-many.txt", content: "" })).rejects.toThrow(/At most 10/);
    await expect(handler({ name: "big.txt", content: "x".repeat(200_001) })).rejects.toThrow(/exceeds/);
  });

  test("merges newer files over older ones by name", () => {
    const a = { name: "a.csv", mimeType: "text/csv", content: "old" };
    const b = { name: "b.md", mimeType: "text/markdown", content: "b" };
    expect(mergeReportFiles([a, b], [{ ...a, content: "new" }])).toEqual([b, { ...a, content: "new" }]);
  });
});

describe("saveReportFiles", () => {
  test("asks for the downloads permission and saves into llm-composer/<date>/", async () => {
    const download = vi.fn().mockResolvedValue(1);
    const request = vi.fn().mockResolvedValue(true);
    global.browser = { permissions: { request }, downloads: { download } } as unknown as typeof browser;

    await saveReportFiles([{ name: "../x.csv", mimeType: "text/csv", content: "1" }]);

    expect(request).toHaveBeenCalledWith({ permissions: ["downloads"] });
    expect(download).toHaveBeenCalledWith(
      expect.objectContaining({
        filename: expect.stringMatching(/^llm-composer\/\d{4}-\d{2}-\d{2}\/x\.csv$/),
        saveAs: false,
      }),
    );
  });

  test("writes nothing when the permission is refused", async () => {
    const download = vi.fn();
    global.browser = {
      permissions: { request: vi.fn().mockResolvedValue(false) },
      downloads: { download },
    } as unknown as typeof browser;

    await expect(saveReportFiles([{ name: "x.csv", mimeType: "text/csv", content: "1" }])).rejects.toThrow(
      /permission/,
    );
    expect(download).not.toHaveBeenCalled();
  });
});
