import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const { runAgenticLlmMock, assertSearchCapabilitiesMock, createReportToolHandlersMock } = vi.hoisted(() => ({
  runAgenticLlmMock: vi.fn(),
  assertSearchCapabilitiesMock: vi.fn(),
  createReportToolHandlersMock: vi.fn(),
}));

vi.mock("../llmConnection", () => ({
  LlmRoles: { SYSTEM: "system", USER: "user", ASSISTANT: "assistant", TOOL: "tool" },
  runAgenticLlm: runAgenticLlmMock,
}));

vi.mock("../reportTools", async () => ({
  accountSetKey: (await vi.importActual<typeof import("../reportTools")>("../reportTools")).accountSetKey,
  assertSearchCapabilities: assertSearchCapabilitiesMock,
  createReportToolHandlers: createReportToolHandlersMock,
  reportToolDefinitions: [{ type: "function", function: { name: "search_messages" } }],
}));

vi.mock("../optionsParams", async () => {
  const actual = await vi.importActual<typeof import("../optionsParams")>("../optionsParams");
  return {
    ...actual,
    getPluginOptions: vi.fn(async () => ({ ...actual.DEFAULT_OPTIONS })),
  };
});

import { getPluginOptions } from "../optionsParams";
import {
  continueReport,
  generateReport,
  type ReportRequest,
  rebuildSessionFromReport,
  withEditedReport,
} from "../reportGeneration";
import type { ReportScope } from "../reportTools";

const abortSignal = new AbortController().signal;

const BASE_REQUEST: ReportRequest = {
  prompt: "Make me a todo list",
  days: 14,
  folderOnly: true,
  folder: { accountId: "a", path: "/INBOX" },
};

const BASE_SCOPE: ReportScope = {
  folderOnly: true,
  folder: { accountId: "a", path: "/INBOX" },
  defaultDays: 14,
  maxSearchResults: 50,
  maxMessageBodies: 25,
  maxTotalBodyChars: 60000,
  accountIds: [],
};

/** runAgenticLlm now returns the final text plus the full conversation. */
function agenticResult(report: string, messages: unknown[] = []) {
  return { report, messages };
}

describe("reportGeneration", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-06-05T12:00:00Z"));
    runAgenticLlmMock.mockReset().mockResolvedValue(agenticResult("Final report"));
    assertSearchCapabilitiesMock.mockReset().mockResolvedValue(undefined);
    createReportToolHandlersMock.mockReset().mockReturnValue({ search_messages: vi.fn() });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.mocked(getPluginOptions).mockReset?.();
  });

  test("validates search capabilities before running the loop", async () => {
    await generateReport(BASE_REQUEST, abortSignal);
    expect(assertSearchCapabilitiesMock).toHaveBeenCalledTimes(1);
  });

  test("throws (and does not run the loop) if search capabilities are missing", async () => {
    assertSearchCapabilitiesMock.mockRejectedValue(new Error("Email search is not available"));
    await expect(generateReport(BASE_REQUEST, abortSignal)).rejects.toThrow(/Email search is not available/);
    expect(runAgenticLlmMock).not.toHaveBeenCalled();
  });

  test("passes tools, handlers, abort signal and maxSteps to the agentic loop", async () => {
    await generateReport(BASE_REQUEST, abortSignal);

    expect(runAgenticLlmMock).toHaveBeenCalledTimes(1);
    const [messages, tools, handlers, signal, maxSteps] = runAgenticLlmMock.mock.calls[0];
    expect(tools).toEqual([{ type: "function", function: { name: "search_messages" } }]);
    expect(handlers).toEqual({ search_messages: expect.any(Function) });
    expect(signal).toBe(abortSignal);
    expect(maxSteps).toBe(20); // DEFAULT_OPTIONS.reportMaxSteps
    expect(messages[0].role).toBe("system");
    expect(messages.some((m: { content: string }) => m.content.includes("Make me a todo list"))).toBe(true);
    expect(
      messages.some((m: { content: string }) =>
        m.content.includes("Default date range (computed now): 2026-05-22 to 2026-06-05."),
      ),
    ).toBe(true);
    expect(messages.some((m: { content: string }) => m.content.includes("Report run date: 2026-06-05."))).toBe(true);
  });

  test("returns the report plus the conversation and scope for continuation", async () => {
    runAgenticLlmMock.mockResolvedValue(
      agenticResult("Final report", [{ role: "assistant", content: "Final report" }]),
    );
    const session = await generateReport(BASE_REQUEST, abortSignal);
    expect(session.report).toBe("Final report");
    expect(session.messages).toHaveLength(1);
    expect(session.scope).toMatchObject({ folderOnly: true, folder: { accountId: "a", path: "/INBOX" } });
  });

  test("continueReport appends the follow-up to the existing conversation", async () => {
    const priorMessages = [
      { role: "system", content: "sys" },
      { role: "assistant", content: "First report" },
    ] as unknown as Parameters<typeof continueReport>[0]["messages"];
    const scope = { ...BASE_SCOPE };

    const session = await continueReport(
      { messages: priorMessages, scope },
      { ...BASE_REQUEST, prompt: "Add deadlines" },
      abortSignal,
    );

    const [messages] = runAgenticLlmMock.mock.calls[0];
    // Prior turns are preserved and only the new follow-up is appended (the scope is unchanged).
    expect(messages.slice(0, 2)).toEqual(priorMessages);
    expect(messages).toHaveLength(3);
    const lastMessage = messages[messages.length - 1];
    expect(lastMessage.role).toBe("user");
    expect(lastMessage.content).toContain("Add deadlines");
    expect(session.scope).toBe(scope); // same object, so the tool-result cache carries over
  });

  test("continueReport applies a changed time window and tells the model about it", async () => {
    const scope = { ...BASE_SCOPE, defaultDays: 30 };

    const session = await continueReport(
      { messages: [], scope },
      { ...BASE_REQUEST, days: 45, prompt: "Also the older set" },
      abortSignal,
    );

    expect(session.scope).toMatchObject({ defaultDays: 45, maxSearchResults: 50 });
    expect(session.scope).not.toBe(scope);
    const [messages] = runAgenticLlmMock.mock.calls[0];
    expect(messages[0].content).toContain("The search scope has changed");
    expect(messages[0].content).toContain("last 45 day(s)");
    expect(messages[1].content).toContain("Also the older set");
  });

  test("names the searched accounts in the scope preamble", async () => {
    await generateReport(
      { ...BASE_REQUEST, folderOnly: false, folder: null, accountIds: ["a", "b"], accountNames: ["Work", "Home"] },
      abortSignal,
    );

    const [messages] = runAgenticLlmMock.mock.calls[0];
    const preamble = messages.map((m: { content: string }) => m.content).join("\n");
    expect(preamble).toContain('Search scope: all folders of the accounts "Work", "Home".');
    expect(createReportToolHandlersMock.mock.calls[0][0]).toMatchObject({ accountIds: ["a", "b"] });
  });

  test("continueReport starts a new scope when the selected accounts change", async () => {
    const scope = { ...BASE_SCOPE, folderOnly: false, folder: null, accountIds: ["b", "a"] };
    const request = { ...BASE_REQUEST, folderOnly: false, folder: null };

    // Same accounts in another order: unchanged.
    const same = await continueReport({ messages: [], scope }, { ...request, accountIds: ["a", "b"] }, abortSignal);
    expect(same.scope).toBe(scope);

    const changed = await continueReport({ messages: [], scope }, { ...request, accountIds: ["a"] }, abortSignal);
    expect(changed.scope).toMatchObject({ accountIds: ["a"] });
    expect(runAgenticLlmMock.mock.calls[1][0][0].content).toContain("The search scope has changed");
  });

  test("rebuilds a lost session with the displayed report as the last assistant turn", async () => {
    const session = await rebuildSessionFromReport(BASE_REQUEST, "Previous report body");

    const last = session.messages[session.messages.length - 1];
    expect(last).toEqual({ role: "assistant", content: "Previous report body" });
    expect(session.messages[0].role).toBe("system");
    // The scope the refinement inherits still matches the request.
    expect(session.scope).toMatchObject({
      folderOnly: true,
      folder: { accountId: "a", path: "/INBOX" },
      defaultDays: 14,
    });
    // Rebuilding is pure prompt assembly — it must not kick off an agentic run.
    expect(runAgenticLlmMock).not.toHaveBeenCalled();
  });

  test("fails instead of returning an empty report", async () => {
    runAgenticLlmMock.mockResolvedValue(agenticResult(""));
    await expect(generateReport(BASE_REQUEST, abortSignal)).rejects.toThrow(/returned an empty report/);
  });

  test("says so when think-tag stripping leaves nothing behind", async () => {
    runAgenticLlmMock.mockResolvedValue(agenticResult("<think>only reasoning</think>"));
    await expect(generateReport(BASE_REQUEST, abortSignal)).rejects.toThrow(/reasoning only/);
  });

  test("strips <think> tags from the report by default", async () => {
    runAgenticLlmMock.mockResolvedValue(agenticResult("<think>reasoning</think>Clean report"));
    const session = await generateReport(BASE_REQUEST, abortSignal);
    expect(session.report).toBe("Clean report");
  });

  test("keeps <think> tags when strip_think_tag is disabled", async () => {
    vi.mocked(getPluginOptions).mockResolvedValue({
      reportMaxSteps: 8,
      reportMaxSearchResults: 50,
      strip_think_tag: false,
      // biome-ignore lint/suspicious/noExplicitAny: minimal options stub for the test
    } as any);
    runAgenticLlmMock.mockResolvedValue(agenticResult("<think>keep</think>Report"));

    const session = await generateReport(BASE_REQUEST, abortSignal);
    expect(session.report).toContain("<think>keep</think>");
  });
});

describe("withEditedReport", () => {
  test("appends the user's edited report as the current version", () => {
    const session = { messages: [{ role: "assistant", content: "Model text" }] } as unknown as Parameters<
      typeof withEditedReport
    >[0];
    expect(withEditedReport(session, undefined)).toBe(session);
    const edited = withEditedReport(session, "My text");
    expect(edited.messages).toHaveLength(2);
    expect(edited.messages[1]).toMatchObject({ role: "user", content: expect.stringMatching(/edited.*\n\nMy text$/s) });
    expect(session.messages).toHaveLength(1);
  });
});
