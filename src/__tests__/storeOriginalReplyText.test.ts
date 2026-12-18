// @vitest-environment jsdom
import {
  clearOriginalTabCache,
  getOriginalTabConversation,
  getOriginalTabConversationCacheContent,
  getOriginalTabQuoteForIdentity,
  migrateLegacyTabCache,
  storeOriginalReplyText,
  updateOriginalTabCache,
} from "../originalTabConversation";
import { mockBrowser } from "./testUtils";

import Tab = browser.tabs.Tab;

import { afterAll, afterEach, describe, expect, test, vi } from "vitest";

const originalBrowser = global.browser;

describe("The storeOriginalReplyTextAndSummarize", () => {
  afterAll(() => {
    global.browser = originalBrowser;
  });

  afterEach(async () => {
    vi.clearAllMocks();
    await clearOriginalTabCache();
  });

  test("does not stores original tab conversation when composeDetails.type is not reply", async () => {
    mockBrowser({
      plainTextBody: "Previous Conversation",
      composeDetailsType: "draft",
    });
    expect(await getOriginalTabConversationCacheContent()).toEqual({});

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({});
  });

  test("does not stores original tab conversation when there is no plainTextBody", async () => {
    mockBrowser({ composeDetailsType: "reply" });
    expect(await getOriginalTabConversationCacheContent()).toEqual({});

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({});
  });

  test("stores original tab conversation when composeDetails.type is reply", async () => {
    mockBrowser({
      plainTextBody: "Previous Conversation",
      composeDetailsType: "reply",
    });
    expect(await getOriginalTabConversationCacheContent()).toEqual({});

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({
      [testTab.id as number]: { content: "Previous Conversation", identityId: "MOCK_IDENTITY_ID" },
    });
  });

  test("stores a forward's inline message", async () => {
    mockBrowser({ plainTextBody: "-------- Forwarded Message --------\nHi", composeDetailsType: "forward" });

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({
      [testTab.id as number]: { content: "-------- Forwarded Message --------\nHi", identityId: "MOCK_IDENTITY_ID" },
    });
  });

  test("removes leftover original tab conversation for the given id when composeDetails.type is not reply", async () => {
    mockBrowser({
      plainTextBody: "Previous Conversation",
      composeDetailsType: "draft",
    });
    (await getOriginalTabConversationCacheContent())[testTab.id as number] = { content: "Previous Conversation" };

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({});
  });

  test("stores original tab conversation without leading and tailing white spaces", async () => {
    mockBrowser({
      plainTextBody: " \t\n" + "Previous Conversation" + " \t\n",
      composeDetailsType: "reply",
    });
    expect(await getOriginalTabConversationCacheContent()).toEqual({});

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({
      [testTab.id as number]: { content: "Previous Conversation", identityId: "MOCK_IDENTITY_ID" },
    });
  });

  test("stores original tab conversation including the tailing signature", async () => {
    const signature = "My\nAwesome\nSignature";
    const plainTextBodyNoLeadingNewLine = `Previous Conversation\n\n-- \n${signature}`;
    const plainTextBody = `\n${plainTextBodyNoLeadingNewLine}`;
    mockBrowser({ plainTextBody, signature, composeDetailsType: "reply" });
    expect(await getOriginalTabConversationCacheContent()).toEqual({});

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({
      [testTab.id as number]: { content: plainTextBodyNoLeadingNewLine, identityId: "MOCK_IDENTITY_ID" },
    });
  });

  test("stores original tab conversation including the leading signature", async () => {
    const signature = "My\nAwesome\nSignature";
    const plainTextBodyNoLeadingNewLines = `${signature}\nPrevious Conversation`;
    const plainTextBody = `\n\n${plainTextBodyNoLeadingNewLines}`;
    mockBrowser({ plainTextBody, signature, composeDetailsType: "reply" });
    expect(await getOriginalTabConversationCacheContent()).toEqual({});

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({
      [testTab.id as number]: { content: plainTextBodyNoLeadingNewLines, identityId: "MOCK_IDENTITY_ID" },
    });
  });

  test("stores an HTML reply's quote as the HTML of its body, and reads it back as text", async () => {
    mockBrowser({
      body: '<html><head><meta charset="UTF-8"></head><body><blockquote><p>Previous <b>Conversation</b></p><p>Bye</p></blockquote></body></html>',
      isPlainText: false,
      composeDetailsType: "reply",
    });

    await storeTestTab();

    expect(await getOriginalTabConversationCacheContent()).toEqual({
      [testTab.id as number]: {
        identityId: "MOCK_IDENTITY_ID",
        html: "<blockquote><p>Previous <b>Conversation</b></p><p>Bye</p></blockquote>",
      },
    });
    expect(await getOriginalTabConversation(testTab.id as number)).toBe("Previous Conversation\nBye");
  });

  test("migrates the old shared cache to per-tab keys for open tabs, then removes it", async () => {
    mockBrowser({});
    browser.tabs.query = vi.fn().mockResolvedValue([testTab]);
    await browser.storage.local.set({
      ORIGINAL_TAB_CONVERSATION: { [testTab.id as number]: "Open tab's quote", 42: { content: "Closed tab's quote" } },
    });

    await migrateLegacyTabCache();

    expect(await getOriginalTabConversationCacheContent()).toEqual({
      [testTab.id as number]: { content: "Open tab's quote" },
    });
    expect((await browser.storage.local.get("ORIGINAL_TAB_CONVERSATION")).ORIGINAL_TAB_CONVERSATION).toBeUndefined();
  });

  describe("getOriginalTabQuoteForIdentity", () => {
    const quote = (sig: string) => `-- 
${sig}

On Monday Bob wrote:
> Hi
> -- 
> Colleague Sig`;
    const current = { id: "MOCK_IDENTITY_ID", signature: "New Sig" } as browser.identities.MailIdentity;

    test("swaps only the signature of the identity the reply was opened as", async () => {
      mockBrowser({
        otherIdentities: [
          // Listed first: guessing from all identities would wrongly swap this signature in the quote.
          { id: "colleague", signature: "Colleague Sig" },
          { id: "opened", signature: "Old Sig" },
        ],
      });
      await updateOriginalTabCache(testTab.id as number, { content: quote("Old Sig"), identityId: "opened" });

      expect(await getOriginalTabQuoteForIdentity(testTab.id as number, current)).toEqual({
        content: quote("New Sig"),
      });
    });

    test("returns a quote cached without its identity unchanged", async () => {
      mockBrowser({ otherIdentities: [{ id: "opened", signature: "Old Sig" }] });
      await updateOriginalTabCache(testTab.id as number, { content: quote("Old Sig") });

      expect(await getOriginalTabQuoteForIdentity(testTab.id as number, current)).toEqual({
        content: quote("Old Sig"),
      });
    });

    test("swaps the composer's own signature block in an HTML quote, not the quoted message's", async () => {
      mockBrowser({});
      const quoted = '<blockquote><div class="moz-signature">-- <br>Colleague Sig</div></blockquote>';
      await updateOriginalTabCache(testTab.id as number, {
        html: `<div class="moz-signature">-- <br><b>Old</b> Sig</div>${quoted}`,
        identityId: "opened",
      });

      const swapped = await getOriginalTabQuoteForIdentity(
        testTab.id as number,
        {
          id: "MOCK_IDENTITY_ID",
          signature: "New <Sig>",
          signatureIsPlainText: true,
        } as browser.identities.MailIdentity,
      );

      expect(swapped?.html).toBe(`<div class="moz-signature">-- <br>New &lt;Sig&gt;</div>${quoted}`);
      expect(swapped?.content).toBe("--\nNew <Sig>\n--\nColleague Sig");
    });

    test("drops the signature block of an HTML quote when the new identity has none", async () => {
      mockBrowser({});
      await updateOriginalTabCache(testTab.id as number, {
        html: '<p>Hi</p><div class="moz-signature">-- <br>Old Sig</div>',
        identityId: "opened",
      });

      const swapped = await getOriginalTabQuoteForIdentity(
        testTab.id as number,
        {
          id: "MOCK_IDENTITY_ID",
        } as browser.identities.MailIdentity,
      );

      expect(swapped?.html).toBe("<p>Hi</p>");
    });
  });
});

async function storeTestTab() {
  const tabId = testTab.id as number;
  await storeOriginalReplyText(tabId, await browser.compose.getComposeDetails(tabId));
}

const testTab: Tab = {
  id: 12312093,
  index: 0,
  highlighted: true,
  active: true,
  type: "messageCompose",
};
