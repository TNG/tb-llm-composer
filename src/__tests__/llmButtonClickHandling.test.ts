import fs from "node:fs";
import path from "node:path";
import { afterAll, afterEach, describe, expect, type MockInstance, test, vi } from "vitest";
import {
  compose,
  type LlmPluginAction,
  llmActionClickHandler,
  stripThinkTag,
  summarize,
  writeSummaryAnswer,
} from "../llmButtonClickHandling";
import {
  type LlmApiRequestMessage,
  LlmRoles,
  type LlmTextCompletionResponse,
  sendContentToLlm,
  type TgiErrorResponse,
} from "../llmConnection";
import { addLlmActionsToMenu, handleMenuClickListener } from "../menu";
import { deleteFromOriginalTabCache, updateOriginalTabCache } from "../originalTabConversation";
import { deleteSummary, loadSummary, openSummaryWindow } from "../summaryWindow";
import { mockBrowser, mockBrowserMenus, waitFor } from "./testUtils";

import Tab = browser.tabs.Tab;
import WebExtensionManifest = browser._manifest.WebExtensionManifest;

const MOCK_TAB_ID = 99999999;
const MOCK_TAB: Tab = {
  id: MOCK_TAB_ID,
  index: 0,
  highlighted: true,
  active: true,
};
const MOCK_RESPONSE_LLM_TEXT = "MOCK_RESPONSE_LLM_TEXT";

vi.mock("../llmConnection", async () => ({
  ...(await vi.importActual("../llmConnection")),
  sendContentToLlm: vi.fn(),
}));

vi.mock("../summaryWindow", () => ({
  openSummaryWindow: vi.fn(),
  loadSummary: vi.fn(),
  deleteSummary: vi.fn(),
}));

const originalBrowser = global.browser;

describe("The llmActionClickHandler", () => {
  afterAll(() => {
    global.browser = originalBrowser;
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  test("calls compose without signature", async () => {
    mockBrowser({});
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(sendContentToLlm).toHaveBeenCalledTimes(2);
    expectComposerButtonSetAndReset();

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      plainTextBody: `${MOCK_RESPONSE_LLM_TEXT}`,
    });
  });

  test("calls compose with signature", async () => {
    const mockSignature = "MOCK_SIGNATURE";
    mockBrowser({ signature: mockSignature });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(sendContentToLlm).toHaveBeenCalledTimes(2);
    expectComposerButtonSetAndReset();

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      plainTextBody: `${MOCK_RESPONSE_LLM_TEXT}\n\n--\n${mockSignature}`,
    });
  });

  test("writes the generated email as HTML when the composer is in HTML mode", async () => {
    mockBrowser({ signature: "Jane & co", isPlainText: false });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      body: `<p>${MOCK_RESPONSE_LLM_TEXT}</p><div class="moz-signature">-- <br>Jane &amp; co</div>`,
    });
  });

  test("keeps an HTML reply's quote as HTML below the generated email", async () => {
    const quoteHtml = "<blockquote>Hi <b>there</b></blockquote>";
    mockBrowser({ body: `<html><body>${quoteHtml}</body></html>`, isPlainText: false, composeDetailsType: "reply" });
    await updateOriginalTabCache(MOCK_TAB_ID, { html: quoteHtml, identityId: "MOCK_IDENTITY_ID" });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      body: `<p>${MOCK_RESPONSE_LLM_TEXT}</p>${quoteHtml}`,
    });
    await deleteFromOriginalTabCache(MOCK_TAB_ID);
  });

  test("calls compose with a plain-text version of an HTML signature", async () => {
    mockBrowser({ signature: "<b>Jane</b><br>ACME" });
    vi.mocked(browser.identities.get).mockReturnValue({
      name: "Jane",
      signature: "<b>Jane</b><br>ACME",
      signatureIsPlainText: false,
    } as unknown as ReturnType<typeof browser.identities.get>);
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      plainTextBody: `${MOCK_RESPONSE_LLM_TEXT}\n\n--\nJane\nACME`,
    });
  });

  test("writes a reply with the current identity's signature after the From identity was switched", async () => {
    // The quote was cached when the reply opened with the other identity, so it holds that signature.
    const cachedQuote = (signature: string) => `-- \n${signature}\n\nOn Monday Bob wrote:\n> Hi`;
    mockBrowser({
      signature: "New Sig",
      subject: "Re: Hi",
      composeDetailsType: "reply",
      otherIdentities: [{ id: "other-identity", signature: "Old Sig" }],
    });
    await updateOriginalTabCache(MOCK_TAB_ID, { content: cachedQuote("Old Sig"), identityId: "other-identity" });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    try {
      await llmActionClickHandler(MOCK_TAB, compose);
    } finally {
      await deleteFromOriginalTabCache(MOCK_TAB_ID);
    }

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      plainTextBody: `${MOCK_RESPONSE_LLM_TEXT}\n\n${cachedQuote("New Sig")}`,
    });
  });

  test("does not generate a subject when one is already present", async () => {
    mockBrowser({ subject: "MUCK_SUBJECT" });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(sendContentToLlm).toHaveBeenCalledTimes(1);
    expectComposerButtonSetAndReset();

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      plainTextBody: `${MOCK_RESPONSE_LLM_TEXT}`,
    });
  });

  test("notifies errors", async () => {
    mockBrowser({});
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getErrorResponse());

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(global.browser.notifications.create).toHaveBeenCalledTimes(1);
    expect(global.browser.notifications.create).toHaveBeenCalledWith({
      message: "LLM responded with an error: Test Error",
      title: "Thunderbird LLM Extension Error",
      type: "basic",
    });
    expectMenuEntriesToBe("compose", "summarize");
  });

  test("calls summarize ", async () => {
    mockBrowser({});
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    const mockPreviousConversation = "Test previous conversation";

    await llmActionClickHandler(MOCK_TAB, async (tabId: number) => summarize(tabId, mockPreviousConversation));

    expect(sendContentToLlm).toHaveBeenCalledTimes(1);
    expectComposerButtonSetAndReset();

    expect(openSummaryWindow).toHaveBeenCalledWith(MOCK_TAB_ID, { summary: MOCK_RESPONSE_LLM_TEXT, openPoints: [] });
    expect(browser.compose.setComposeDetails).not.toHaveBeenCalled();
  });

  test("Cancel request aborts request", async () => {
    mockBrowser({});
    // Seed the menus as the background script does on startup, so the toolbar
    // action entries are present throughout the compose/cancel toggle.
    await addLlmActionsToMenu();
    fetchMock.mockOnce(() => {
      console.log("fetch was mocked, stalling for 500 ms");
      return new Promise((resolve) => {
        setTimeout(resolve, 500);
        const response: TgiErrorResponse = {
          error: {
            type: "TestError",
            message: "test error, should never be returned, this request should be aborted",
          },
        };
        return response;
      });
    });
    // noinspection ES6MissingAwait
    (sendContentToLlm as unknown as MockInstance).mockImplementation(
      async (messages: Array<LlmApiRequestMessage>, abortSignal: AbortSignal) => {
        console.log("run with message", messages);
        await fetch("https://fake-url.com/llm", { signal: abortSignal });
      },
    );
    llmActionClickHandler(MOCK_TAB, compose);
    await waitFor(() => {
      expectMenuEntriesToBe("cancel");
    });
    await handleMenuClickListener({ menuItemId: "cancel" } as browser.menus.OnClickData, MOCK_TAB);
    await waitFor(() => {
      expectMenuEntriesToBe("compose", "summarize");
    });
    expectComposerButtonSetAndReset();
    // user should not be notified if they canceled the request themselves
    expect(global.browser.notifications.create).not.toHaveBeenCalled();
  });

  test("does not summarize a forward, even though its message is cached", async () => {
    mockBrowser({ composeDetailsType: "forward" });
    await updateOriginalTabCache(MOCK_TAB_ID, { content: "Forwarded message" });

    await handleMenuClickListener({ menuItemId: "summarize" } as browser.menus.OnClickData, MOCK_TAB);

    expect(sendContentToLlm).not.toHaveBeenCalled();
    await deleteFromOriginalTabCache(MOCK_TAB_ID);
  });
});

const THINK_TAG_CONTENT = "<think>some internal reasoning</think>";
const RESPONSE_WITHOUT_THINK = "The actual response text";
const RESPONSE_WITH_THINK = `${THINK_TAG_CONTENT}${RESPONSE_WITHOUT_THINK}`;

describe("stripThinkTag", () => {
  test("removes a think tag from the beginning of a string", () => {
    expect(stripThinkTag(RESPONSE_WITH_THINK)).toBe(RESPONSE_WITHOUT_THINK);
  });

  test("removes a think tag from the middle of a string", () => {
    expect(stripThinkTag(`Before${THINK_TAG_CONTENT}After`)).toBe("BeforeAfter");
  });

  test("removes multiple think tags", () => {
    expect(stripThinkTag(`${THINK_TAG_CONTENT}middle${THINK_TAG_CONTENT}end`)).toBe("middleend");
  });

  test("is case-insensitive", () => {
    expect(stripThinkTag("<THINK>reasoning</THINK>result")).toBe("result");
  });

  test("handles multiline content inside think tag", () => {
    expect(stripThinkTag("<think>\nline1\nline2\n</think>result")).toBe("result");
  });

  test("leaves string unchanged when there is no think tag", () => {
    expect(stripThinkTag(RESPONSE_WITHOUT_THINK)).toBe(RESPONSE_WITHOUT_THINK);
  });

  test("removes an unterminated think tag that spans to end of string", () => {
    expect(stripThinkTag("<think>partial reasoning")).toBe("");
  });

  test("removes an unterminated trailing think tag leaving preceding text intact", () => {
    expect(stripThinkTag("text <think>partial")).toBe("text ");
  });
});

describe("Think-tag stripping in compose", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  test("strips think tag from email body when strip_think_tag is true", async () => {
    mockBrowser({ options: { strip_think_tag: true }, subject: "existing subject" });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse(RESPONSE_WITH_THINK));

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      plainTextBody: RESPONSE_WITHOUT_THINK,
    });
  });

  test("keeps think tag in email body when strip_think_tag is false", async () => {
    mockBrowser({ options: { strip_think_tag: false }, subject: "existing subject" });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse(RESPONSE_WITH_THINK));

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      plainTextBody: RESPONSE_WITH_THINK,
    });
  });

  test("strips think tag from subject when strip_think_tag is true", async () => {
    mockBrowser({ options: { strip_think_tag: true } });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse(RESPONSE_WITH_THINK));

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      subject: RESPONSE_WITHOUT_THINK,
    });
  });

  test("keeps think tag in subject when strip_think_tag is false", async () => {
    mockBrowser({ options: { strip_think_tag: false } });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse(RESPONSE_WITH_THINK));

    await llmActionClickHandler(MOCK_TAB, compose);

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      subject: RESPONSE_WITH_THINK,
    });
  });
});

describe("Think-tag stripping in summarize", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  const mockPreviousConversation = "Test previous conversation";

  test("strips think tag from summary when strip_think_tag is true", async () => {
    mockBrowser({ options: { strip_think_tag: true } });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse(RESPONSE_WITH_THINK));

    await llmActionClickHandler(MOCK_TAB, async (tabId: number) => summarize(tabId, mockPreviousConversation));

    expect(openSummaryWindow).toHaveBeenCalledWith(MOCK_TAB_ID, { summary: RESPONSE_WITHOUT_THINK, openPoints: [] });
  });

  test("keeps think tag in summary when strip_think_tag is false", async () => {
    mockBrowser({ options: { strip_think_tag: false } });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse(RESPONSE_WITH_THINK));

    await llmActionClickHandler(MOCK_TAB, async (tabId: number) => summarize(tabId, mockPreviousConversation));

    expect(openSummaryWindow).toHaveBeenCalledWith(MOCK_TAB_ID, { summary: RESPONSE_WITH_THINK, openPoints: [] });
  });

  test.each([
    [true, RESPONSE_WITH_THINK],
    [false, RESPONSE_WITHOUT_THINK],
  ])("honours the summarize-specific setting only in advanced mode (advanced=%s)", async (advanced, expected) => {
    mockBrowser({
      options: {
        strip_think_tag: true,
        showAdvancedOptions: advanced,
        stripThinkTagByFeature: { summarize: false, compose: true },
      },
    });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse(RESPONSE_WITH_THINK));

    await llmActionClickHandler(MOCK_TAB, async (tabId: number) => summarize(tabId, mockPreviousConversation));

    expect(openSummaryWindow).toHaveBeenCalledWith(MOCK_TAB_ID, { summary: expected, openPoints: [] });
  });
});

describe("writeSummaryAnswer", () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  test("prepends the instructions to the body and runs compose", async () => {
    mockBrowser({ plainTextBody: "\n\n> quoted conversation" });
    browser.tabs.get = vi.fn().mockResolvedValue(MOCK_TAB);
    (loadSummary as unknown as MockInstance).mockResolvedValue({ tabId: MOCK_TAB_ID, summary: "s", openPoints: [] });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    const result = await writeSummaryAnswer("key", "Say yes");

    expect(result).toEqual({ ok: true });
    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      plainTextBody: "Say yes\n\n> quoted conversation",
    });
    expect(deleteSummary).toHaveBeenCalledWith("key");
    await waitFor(() => expect(sendContentToLlm).toHaveBeenCalled());
  });

  test("prepends the instructions to an HTML body, keeping it as HTML", async () => {
    mockBrowser({ body: "<html><body><blockquote>quoted</blockquote></body></html>", isPlainText: false });
    browser.tabs.get = vi.fn().mockResolvedValue(MOCK_TAB);
    (loadSummary as unknown as MockInstance).mockResolvedValue({ tabId: MOCK_TAB_ID, summary: "s", openPoints: [] });
    (sendContentToLlm as unknown as MockInstance).mockResolvedValue(getTestResponse());

    await writeSummaryAnswer("key", "Say <yes>");

    expect(browser.compose.setComposeDetails).toHaveBeenCalledWith(MOCK_TAB_ID, {
      body: "<p>Say &lt;yes&gt;</p><blockquote>quoted</blockquote>",
    });
    await waitFor(() => expect(sendContentToLlm).toHaveBeenCalled());
  });

  test("fails when the summary is gone", async () => {
    mockBrowser({});
    (loadSummary as unknown as MockInstance).mockResolvedValue(undefined);

    const result = await writeSummaryAnswer("key", "Say yes");

    expect(result.ok).toBe(false);
    expect(sendContentToLlm).not.toHaveBeenCalled();
  });
});

describe("The LlmPluginAction type", () => {
  test("matches the commands defined in the manifest.json config", () => {
    const manifestFile = path.resolve(__dirname, "../../manifest.json");
    const manifestJson = JSON.parse(fs.readFileSync(manifestFile, "utf-8")) as WebExtensionManifest;
    const shortcuts = manifestJson.commands;

    const existingActions: LlmPluginAction[] = ["compose", "summarize", "cancel"];
    // Toolbar-action commands are routed directly in background.ts, not through executeLlmAction.
    const toolbarActions = ["organise-folder", "create-report"];

    for (const shortcut in shortcuts) {
      expect([...existingActions, ...toolbarActions]).toContain(shortcut);
    }
  });
});

function getTestResponse(content: string = MOCK_RESPONSE_LLM_TEXT): LlmTextCompletionResponse {
  return {
    status: 200,
    id: "testId",
    created: 123,
    model: "testModel",
    choices: [
      {
        message: { content, role: LlmRoles.USER },
        index: 0,
        prefill: ["Test prefill"],
        logprobs: [0.1],
        finish_reason: "length",
      },
    ],
    finish_reason: "length",
  };
}

function getErrorResponse(): TgiErrorResponse {
  return {
    error: {
      message: "Test Error",
      type: "Test Type",
      code: "Test Code",
    },
  };
}

function expectComposerButtonSetAndReset() {
  expect(global.browser.composeAction.disable).not.toHaveBeenCalled();
  expect(global.browser.composeAction.setIcon).toHaveBeenCalledTimes(2);
  expect(global.browser.composeAction.setTitle).toHaveBeenCalledTimes(2);
  expect(global.browser.composeAction.setIcon).toHaveBeenNthCalledWith(1, {
    path: { 32: "icons/loader-32px.gif" },
    tabId: MOCK_TAB_ID,
  });
  expect(global.browser.composeAction.setTitle).toHaveBeenNthCalledWith(1, {
    title: "Cancel Request",
    tabId: MOCK_TAB_ID,
  });
  expect(global.browser.composeAction.setIcon).toHaveBeenNthCalledWith(2, {
    path: { 64: "icons/icon-64px.png" },
    tabId: MOCK_TAB_ID,
  });
  expect(global.browser.composeAction.setTitle).toHaveBeenNthCalledWith(2, {
    tabId: MOCK_TAB_ID,
    title: "To LLM (dev)",
  });
}

function expectMenuEntriesToBe(...entries: LlmPluginAction[]): void {
  // The toolbar action menu entries (incl. the workflow submenu, empty here) persist regardless of the
  // compose/cancel toggle, so they are always expected alongside the compose_action entries.
  const toolbarEntries = ["organise-folder", "create-report", "workflows", "edit-workflows", "workflow-results"];
  expect(mockBrowserMenus.sort()).toEqual([...entries, ...toolbarEntries].sort());
}
