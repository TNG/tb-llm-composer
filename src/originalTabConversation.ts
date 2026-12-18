import { getPlainTextSignature, replaceSignature } from "./emailHelpers";
import { getHtmlBodyContent, htmlToPlainText } from "./utils";

import Tab = browser.tabs.Tab;

const cacheName = "ORIGINAL_TAB_CONVERSATION";

/**
 * A reply's quote as cached when its composer opened, with the identity it was opened as: `content` for
 * a plain text composer, `html` (the contents of <body>) for an HTML one.
 */
export interface CachedReply {
  content?: string;
  html?: string;
  identityId?: string;
}

export async function getOriginalTabConversationCacheContent(): Promise<{
  [key: number]: CachedReply | string;
}> {
  const rawCache = await browser.storage.local.get(cacheName);
  return rawCache[cacheName] || {};
}

/** The cached entry for `tabId`, with its quote as text (derived from the HTML for HTML composers). */
async function getCachedReply(tabId: number): Promise<(CachedReply & { content: string }) | undefined> {
  console.log("LLM-CONVO-CACHE: Retrieving original convo for tab", tabId);
  const entry = (await getOriginalTabConversationCacheContent())[tabId];
  // Entries cached by earlier versions are the bare quote, without the identity.
  if (typeof entry === "string") return { content: entry };
  return entry && { ...entry, content: entry.content ?? htmlToPlainText(entry.html ?? "") };
}

export async function getOriginalTabConversation(tabId: number): Promise<string | undefined> {
  return (await getCachedReply(tabId))?.content;
}

/** The HTML of a reply's quote as cached when its HTML composer opened. */
export async function getOriginalTabReplyHtml(tabId: number): Promise<string | undefined> {
  return (await getCachedReply(tabId))?.html;
}

/**
 * The cached reply quote for `tabId`, with the signature of the identity it was opened as replaced by
 * `identity`'s. The cache is filled when the composer opens, so switching the From identity afterwards
 * would otherwise write the previous identity's signature back into the reply.
 */
export async function getOriginalTabConversationForIdentity(
  tabId: number,
  identity: browser.identities.MailIdentity,
): Promise<string | undefined> {
  const cached = await getCachedReply(tabId);
  if (!cached?.identityId || cached.identityId === identity.id) return cached?.content;
  let opened: browser.identities.MailIdentity | null = null;
  try {
    opened = await browser.identities.get(cached.identityId);
  } catch (e) {
    console.warn("LLM-CONVO-CACHE: could not read the reply's original identity", e);
  }
  const openedSignature = opened ? getPlainTextSignature(opened) : undefined;
  return replaceSignature(cached.content, openedSignature, getPlainTextSignature(identity));
}

export async function updateOriginalTabCache(tabId: number, reply: CachedReply): Promise<void> {
  const cache = await getOriginalTabConversationCacheContent();
  console.log("LLM-CONVO-CACHE: Adding content for tab", tabId);
  cache[tabId] = reply;
  await browser.storage.local.set({ [cacheName]: cache });
}

export async function deleteFromOriginalTabCache(tabId: number): Promise<void> {
  const cache = await getOriginalTabConversationCacheContent();
  console.log("LLM-CONVO-CACHE: Removing content for tab", tabId);
  delete cache[tabId];
  await browser.storage.local.set({ [cacheName]: cache });
}

export async function clearOriginalTabCache(): Promise<void> {
  console.log("LLM-CONVO-CACHE: Reset");
  await browser.storage.local.remove(cacheName);
}

export async function storeOriginalReplyText(tab: Tab): Promise<void> {
  if (tab.id) {
    const tabDetails = await browser.compose.getComposeDetails(tab.id);
    // A forward's inline message is kept below the generated text just like a reply's quote.
    if (tabDetails.type !== "reply" && tabDetails.type !== "forward") return;

    const { identityId } = tabDetails;
    if (tabDetails.isPlainText) {
      if (tabDetails.plainTextBody) {
        await updateOriginalTabCache(tab.id, { content: tabDetails.plainTextBody.trim(), identityId });
      }
    } else if (tabDetails.body) {
      await updateOriginalTabCache(tab.id, { html: getHtmlBodyContent(tabDetails.body), identityId });
    }
  }
}
