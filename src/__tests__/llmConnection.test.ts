import { afterAll, describe, expect, test, vi } from "vitest";
import {
  type LlmApiRequestMessage,
  LlmRoles,
  type LlmToolDefinition,
  runAgenticLlm,
  sendContentToLlm,
  TOOL_PARTS_PREAMBLE,
  ToolResultWithParts,
} from "../llmConnection";
import { getMockResponseBody, mockBrowser, mockBrowserAndFetch } from "./testUtils";

const originalBrowser = global.browser;
const originalFetch = global.fetch;

const MOCK_CONTEXT: LlmApiRequestMessage = {
  content: "Test content",
  role: LlmRoles.SYSTEM,
};
const MOCK_PROMPT: LlmApiRequestMessage = {
  content: "Test prompt",
  role: LlmRoles.USER,
};
const MOCK_MODEL_URL = "https://mock.llm.test/v1/chat/completions";
const abortSignal = new AbortController().signal;

describe("Testing sentContentToLlm", () => {
  afterAll(() => {
    global.browser = originalBrowser;
    global.fetch = originalFetch;
  });

  test.each([[undefined], [""]])("throws if the model is %s", async (model) => {
    mockBrowserAndFetch({ responseBody: getMockResponseBody(), options: { model } });

    await expect(sendContentToLlm([MOCK_CONTEXT, MOCK_PROMPT], abortSignal, "compose")).rejects.toThrow(
      "Missing LLM model, set it in the options panel.",
    );
  });

  test("without token, ok response", async () => {
    const mockResponseBody = getMockResponseBody();
    mockBrowserAndFetch({ responseBody: mockResponseBody, options: { model: MOCK_MODEL_URL } });

    const result = await sendContentToLlm([MOCK_CONTEXT, MOCK_PROMPT], abortSignal, "compose");

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      MOCK_MODEL_URL,
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [MOCK_CONTEXT, MOCK_PROMPT] }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(result).toEqual(mockResponseBody);
  });

  test("with token, ok response", async () => {
    const mockToken = "testToken";
    const mockResponseBody = getMockResponseBody();
    mockBrowserAndFetch({
      responseBody: mockResponseBody,
      options: { api_token: mockToken, model: MOCK_MODEL_URL },
    });

    const result = await sendContentToLlm([MOCK_CONTEXT, MOCK_PROMPT], abortSignal, "compose");

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      MOCK_MODEL_URL,
      expect.objectContaining({
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${mockToken}` },
        body: JSON.stringify({ messages: [MOCK_CONTEXT, MOCK_PROMPT] }),
        signal: expect.any(AbortSignal),
      }),
    );
    expect(result).toEqual(mockResponseBody);
  });

  test("appends the chat route when the options hold only the API base URL", async () => {
    mockBrowserAndFetch({ responseBody: getMockResponseBody(), options: { model: "https://mock.llm.test/v1" } });

    await sendContentToLlm([MOCK_CONTEXT, MOCK_PROMPT], abortSignal, "compose");

    expect(global.fetch).toHaveBeenCalledWith(MOCK_MODEL_URL, expect.objectContaining({ method: "POST" }));
  });

  test.each([
    [true, "https://other.llm.test/v1/chat/completions", "otherToken"],
    [false, MOCK_MODEL_URL, undefined],
  ])("uses the feature's own endpoint only in advanced mode (advanced=%s)", async (advanced, expectedUrl, token) => {
    mockBrowserAndFetch({
      responseBody: getMockResponseBody(),
      options: {
        model: MOCK_MODEL_URL,
        showAdvancedOptions: advanced,
        featureEndpoints: {
          summarize: {
            enabled: true,
            model: "https://other.llm.test/v1",
            api_token: "otherToken",
            params: { temperature: 0 },
          },
        },
      },
    });

    await sendContentToLlm([MOCK_CONTEXT, MOCK_PROMPT], abortSignal, "summarize");

    expect(global.fetch).toHaveBeenCalledWith(
      expectedUrl,
      expect.objectContaining({
        headers: token
          ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` }
          : { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [MOCK_CONTEXT, MOCK_PROMPT], ...(advanced ? { temperature: 0 } : {}) }),
      }),
    );
  });

  test("error response", async () => {
    mockBrowserAndFetch({ responseBody: "NOT_OK_RESPONSE", options: { model: MOCK_MODEL_URL } });

    await expect(sendContentToLlm([MOCK_CONTEXT, MOCK_PROMPT], abortSignal, "compose")).rejects.toThrow(
      `LLM-CONNECTION: Error response from ${MOCK_MODEL_URL}: Error response from LLM API`,
    );
  });

  test("throws an actionable error and does not fetch when host permission is missing", async () => {
    mockBrowserAndFetch({ responseBody: getMockResponseBody(), options: { model: MOCK_MODEL_URL } });
    vi.mocked(global.browser.permissions.contains).mockResolvedValue(false);

    await expect(sendContentToLlm([MOCK_CONTEXT, MOCK_PROMPT], abortSignal, "compose")).rejects.toThrow(
      `Missing permission to access ${MOCK_MODEL_URL}`,
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });
});

const TOOLS: LlmToolDefinition[] = [
  {
    type: "function",
    function: { name: "search_messages", description: "search", parameters: { type: "object", properties: {} } },
  },
];

function okJson(body: unknown): Partial<Response> {
  return { ok: true, json: vi.fn().mockResolvedValue(body) };
}

function toolCallResponse(name: string, args: string) {
  return {
    id: "resp-tool",
    created: 1,
    model: "m",
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "call-1", type: "function", function: { name, arguments: args } }],
        },
        finish_reason: "tool_calls",
      },
    ],
    finish_reason: "tool_calls",
  };
}

function finalResponse(content: string) {
  return {
    id: "resp-final",
    created: 1,
    model: "m",
    usage: { prompt_tokens: 8, completion_tokens: 4, total_tokens: 12 },
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    finish_reason: "stop",
  };
}

describe("runAgenticLlm", () => {
  afterAll(() => {
    global.browser = originalBrowser;
    global.fetch = originalFetch;
  });

  test("executes tool calls and returns the final answer", async () => {
    mockBrowser({ options: { model: MOCK_MODEL_URL } });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(okJson(toolCallResponse("search_messages", '{"query":"hi"}')))
      .mockResolvedValueOnce(okJson(finalResponse("All done")));

    const handler = vi.fn().mockResolvedValue([{ id: 1 }]);
    const result = await runAgenticLlm(
      [{ content: "do it", role: LlmRoles.USER }],
      TOOLS,
      { search_messages: handler },
      abortSignal,
      8,
    );

    expect(handler).toHaveBeenCalledWith({ query: "hi" });
    expect(result.report).toBe("All done");
    // The returned conversation ends with the final assistant answer (so it can be continued).
    expect(result.messages.at(-1)).toMatchObject({ role: "assistant", content: "All done" });
    expect(global.fetch).toHaveBeenCalledTimes(2);

    // Second request must include the assistant tool-call message and the tool result.
    const secondBody = JSON.parse(vi.mocked(global.fetch).mock.calls[1][1]?.body as string);
    const roles = secondBody.messages.map((m: { role: string }) => m.role);
    expect(roles).toContain("assistant");
    expect(roles).toContain("tool");
  });

  test("sends a tool's file parts in a user message after the tool results", async () => {
    mockBrowser({ options: { model: MOCK_MODEL_URL } });
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(okJson(toolCallResponse("search_messages", "{}")))
      .mockResolvedValueOnce(okJson(finalResponse("Seen")));
    const image = { type: "image_url" as const, image_url: { url: "data:image/png;base64,AAAA" } };
    const handler = vi.fn().mockResolvedValue(new ToolResultWithParts({ read: 1 }, [image]));

    await runAgenticLlm([{ content: "go", role: LlmRoles.USER }], TOOLS, { search_messages: handler }, abortSignal, 4);

    const secondBody = JSON.parse(vi.mocked(global.fetch).mock.calls[1][1]?.body as string);
    const [toolResult, parts] = secondBody.messages.slice(-2);
    expect(toolResult).toMatchObject({ role: "tool", content: '{"read":1}' });
    expect(parts).toEqual({ role: "user", content: [{ type: "text", text: TOOL_PARTS_PREAMBLE }, image] });
  });

  test("runs one step's tool calls concurrently, keeps result order, and drops think text from history", async () => {
    mockBrowser({ options: { model: MOCK_MODEL_URL } });
    const step = {
      ...toolCallResponse("search_messages", "{}"),
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: "<think>long reasoning</think>",
            tool_calls: [
              { id: "slow", type: "function", function: { name: "search_messages", arguments: '{"n":1}' } },
              { id: "fast", type: "function", function: { name: "search_messages", arguments: '{"n":2}' } },
            ],
          },
          finish_reason: "tool_calls",
        },
      ],
    };
    global.fetch = vi
      .fn()
      .mockResolvedValueOnce(okJson(step))
      .mockResolvedValueOnce(okJson(finalResponse("done")));

    const started: number[] = [];
    let releaseSlow: () => void = () => {};
    const handler = vi.fn(async (args: Record<string, unknown>) => {
      started.push(args.n as number);
      if (args.n === 1) await new Promise<void>((resolve) => (releaseSlow = resolve));
      return { n: args.n };
    });
    const run = runAgenticLlm(
      [{ content: "go", role: LlmRoles.USER }],
      TOOLS,
      { search_messages: handler },
      abortSignal,
      4,
    );
    await vi.waitFor(() => expect(started).toEqual([1, 2])); // the second call starts before the first ends
    releaseSlow();
    const result = await run;

    const toolMessages = result.messages.filter((m) => m.role === "tool");
    expect(toolMessages.map((m) => m.tool_call_id)).toEqual(["slow", "fast"]);
    expect(result.messages.find((m) => m.tool_calls)?.content).toBe("");
  });

  test("switches off model thinking when reportDisableThinking is set, keeping user template kwargs", async () => {
    mockBrowser({
      options: {
        model: MOCK_MODEL_URL,
        reportDisableThinking: true,
        params: { chat_template_kwargs: { custom: 1 } },
      },
    });
    global.fetch = vi.fn().mockResolvedValueOnce(okJson(finalResponse("ok")));

    await runAgenticLlm([{ content: "hi", role: LlmRoles.USER }], TOOLS, {}, abortSignal, 2);

    const body = JSON.parse(vi.mocked(global.fetch).mock.calls[0][1]?.body as string);
    expect(body.chat_template_kwargs).toEqual({ custom: 1, enable_thinking: false });
  });

  test("returns immediately when the model answers without tool calls", async () => {
    mockBrowser({ options: { model: MOCK_MODEL_URL } });
    global.fetch = vi.fn().mockResolvedValueOnce(okJson(finalResponse("Quick answer")));

    const result = await runAgenticLlm([{ content: "hi", role: LlmRoles.USER }], TOOLS, {}, abortSignal, 8);
    expect(result.report).toBe("Quick answer");
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  test("throws when the endpoint rejects the tool-calling request", async () => {
    mockBrowser({ options: { model: MOCK_MODEL_URL } });
    global.fetch = vi.fn().mockResolvedValue({ ok: false, text: async () => "tools unsupported" });

    await expect(runAgenticLlm([{ content: "hi", role: LlmRoles.USER }], TOOLS, {}, abortSignal, 8)).rejects.toThrow(
      /may not support tool calling/,
    );
  });

  test("throws after exceeding maxSteps without a final answer", async () => {
    mockBrowser({ options: { model: MOCK_MODEL_URL } });
    global.fetch = vi.fn().mockResolvedValue(okJson(toolCallResponse("search_messages", "{}")));

    const handler = vi.fn().mockResolvedValue([]);
    await expect(
      runAgenticLlm([{ content: "hi", role: LlmRoles.USER }], TOOLS, { search_messages: handler }, abortSignal, 2),
    ).rejects.toThrow(/maximum of 2 steps/);
  });
});
