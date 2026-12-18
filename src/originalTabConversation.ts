import { getPlainTextSignature, replaceHtmlSignature, replaceSignature } from "./emailHelpers";
import { getHtmlBodyContent, htmlToPlainText } from "./utils";

// One storage key per tab, so reading or updating a tab's quote does not load every open composer's.
const cacheKeyPrefix = "ORIGINAL_TAB_CONVERSATION:";
const cacheKey = (tabId: number) => `${cacheKeyPrefix}${tabId}`;
// Earlier versions kept every tab's quote in one object under this key.
const legacyCacheKey = "ORIGINAL_TAB_CONVERSATION";

/** Move quotes cached by earlier versions to per-tab keys (for tabs still open), then drop the shared key. */
export async function migrateLegacyTabCache(): Promise<void> {
  const legacy = (await browser.storage.local.get(legacyCacheKey))[legacyCacheKey] as
    | { [tabId: string]: CachedReply | string }
    | undefined;
  if (!legacy) return;
  const openTabIds = new Set((await browser.tabs.query({})).map((tab) => tab.id));
  const migrated = Object.entries(legacy)
    .filter(([tabId]) => openTabIds.has(Number(tabId)))
    .map(([tabId, reply]) => [cacheKey(Number(tabId)), typeof reply === "string" ? { content: reply } : reply]);
  await browser.storage.local.set(Object.fromEntries(migrated));
  await browser.storage.local.remove(legacyCacheKey);
}

/**
 * A reply's (or forward's) quote as cached when its composer opened, in the composer's format — `content`
 * for a plain text composer, `html` (the contents of <body>) for an HTML one — with the identity it was
 * opened as.
 */
export interface CachedReply {
  content?: string;
  html?: string;
  identityId?: string;
}

/** A cached quote as text, and as HTML when it was cached from an HTML composer. */
export interface ReplyQuote {
  content: string;
  html?: string;
}

/** All cached quotes by tab id. */
export async function getOriginalTabConversationCacheContent(): Promise<{ [tabId: number]: CachedReply }> {
  const stored = await browser.storage.local.get();
  return Object.fromEntries(
    Object.entries(stored)
      .filter(([key]) => key.startsWith(cacheKeyPrefix))
      .map(([key, reply]) => [Number(key.slice(cacheKeyPrefix.length)), reply as CachedReply]),
  );
}

async function getCachedReply(tabId: number): Promise<CachedReply | undefined> {
  console.log("LLM-CONVO-CACHE: Retrieving original convo for tab", tabId);
  const key = cacheKey(tabId);
  return (await browser.storage.local.get(key))[key] as CachedReply | undefined;
}

function toQuote({ content, html }: CachedReply): ReplyQuote {
  return { content: content ?? htmlToPlainText(html ?? ""), html };
}

export async function getOriginalTabConversation(tabId: number): Promise<string | undefined> {
  const cached = await getCachedReply(tabId);
  return cached && toQuote(cached).content;
}

/**
 * The cached quote for `tabId`, with the signature of the identity it was opened as replaced by
 * `identity`'s. The cache is filled when the composer opens, so switching the From identity afterwards
 * would otherwise write the previous identity's signature back into the reply.
 */
export async function getOriginalTabQuoteForIdentity(
  tabId: number,
  identity: browser.identities.MailIdentity,
): Promise<ReplyQuote | undefined> {
  const cached = await getCachedReply(tabId);
  if (!cached?.identityId || cached.identityId === identity.id) return cached && toQuote(cached);
  if (cached.html !== undefined) return toQuote({ html: replaceHtmlSignature(cached.html, identity) });
  let opened: browser.identities.MailIdentity | null = null;
  try {
    opened = await browser.identities.get(cached.identityId);
  } catch (e) {
    console.warn("LLM-CONVO-CACHE: could not read the reply's original identity", e);
  }
  const openedSignature = opened ? getPlainTextSignature(opened) : undefined;
  return { content: replaceSignature(cached.content ?? "", openedSignature, getPlainTextSignature(identity)) };
}

export async function updateOriginalTabCache(tabId: number, reply: CachedReply): Promise<void> {
  console.log("LLM-CONVO-CACHE: Adding content for tab", tabId);
  await browser.storage.local.set({ [cacheKey(tabId)]: reply });
}

export async function deleteFromOriginalTabCache(tabId: number): Promise<void> {
  console.log("LLM-CONVO-CACHE: Removing content for tab", tabId);
  await browser.storage.local.remove(cacheKey(tabId));
}

export async function clearOriginalTabCache(): Promise<void> {
  console.log("LLM-CONVO-CACHE: Reset");
  await browser.storage.local.remove([
    legacyCacheKey,
    ...Object.keys(await getOriginalTabConversationCacheContent())
      .map(Number)
      .map(cacheKey),
  ]);
}

/** Cache the quote of a reply or forward composer that just opened, as described by `tabDetails`. */
export async function storeOriginalReplyText(tabId: number, tabDetails: browser.compose.ComposeDetails): Promise<void> {
  // A forward's inline message is kept below the generated text just like a reply's quote.
  if (tabDetails.type !== "reply" && tabDetails.type !== "forward") return;

  const { identityId } = tabDetails;
  if (tabDetails.isPlainText) {
    if (tabDetails.plainTextBody) {
      await updateOriginalTabCache(tabId, { content: tabDetails.plainTextBody.trim(), identityId });
    }
  } else if (tabDetails.body) {
    await updateOriginalTabCache(tabId, { html: getHtmlBodyContent(tabDetails.body), identityId });
  }
}
