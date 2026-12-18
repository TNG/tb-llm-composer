import {
  getFirstRecipientMailAddress,
  getHtmlSignature,
  getPlainTextSignature,
  htmlSignatureBlock,
} from "./emailHelpers";
import { startKeepAlive, stopKeepAlive } from "./keepAlive";
import {
  isLlmTextCompletionResponse,
  type LlmTextCompletionResponse,
  sendContentToLlm,
  type TgiErrorResponse,
} from "./llmConnection";
import { addCancelRequestMenuEntry, addLlmActionsToMenu } from "./menu";
import { notifyOnError } from "./notifications";
import {
  getAdvancedPrompt,
  getPluginOptions,
  type Options,
  shouldStripThinkTag,
  type ThinkTagFeature,
} from "./optionsParams";
import { getOriginalTabConversation, getOriginalTabQuoteForIdentity, type ReplyQuote } from "./originalTabConversation";
import {
  getEmailGenerationContext,
  getEmailGenerationPrompt,
  getSubjectGenerationContext,
  getSubjectGenerationPrompt,
  getSummaryPromptAndContext,
} from "./promptAndContext";
import { getSentMessages } from "./retrieveSentContext";
import { parseSummaryResponse } from "./summary";
import { deleteSummary, loadSummary, openSummaryWindow } from "./summaryWindow";
import { getHtmlBodyContent, plainTextToHtml } from "./utils";

import Tab = browser.tabs.Tab;

function getActionDefaultIcon() {
  return {
    "64": "icons/icon-64px.png",
  };
}
function getActionDefaultTitle() {
  return browser.runtime.getManifest().compose_action?.default_title || "";
}

interface RequestStatus {
  tabId: number;
  isRunning: boolean;
  abortController: AbortController;
}

export class AllRequestsStatus {
  requests: {
    [tabId: number]: RequestStatus;
  } = {};

  getRequestStatus(tabId: number) {
    if (!(tabId in this.requests)) {
      this.requests[tabId] = {
        tabId,
        isRunning: false,
        abortController: new AbortController(),
      };
    }
    return this.requests[tabId];
  }

  deleteRequestStatus(tabId: number) {
    delete this.requests[tabId];
  }

  getAbortSignal(tabId: number) {
    return this.getRequestStatus(tabId).abortController.signal;
  }

  abort(tabId: number) {
    const message = `User cancelled request in tab ${tabId}`;
    this.getRequestStatus(tabId).abortController.abort(new DOMException(message, "AbortError"));
  }
}

export const allRequestsStatus = new AllRequestsStatus();

export type LlmPluginAction = "compose" | "summarize" | "cancel";

/** Execute LLM action with loading state, cancellation support, and error handling. */
export async function llmActionClickHandler(tab: Tab, communicateWithLlm: (tabID: number) => Promise<void>) {
  const openTabId = tab.id;
  if (!openTabId) {
    throw Error("No tab id found for LLM action click handler");
  }

  // Remove HTML restriction - process both plain text and HTML content
  await withButtonRequestInProgress(openTabId, () => communicateWithLlm(openTabId));
}

/** Show loading state while executing callback; restore idle state when done. */
async function withButtonRequestInProgress<T>(tabId: number, callback: () => Promise<T>) {
  const requestStatus = allRequestsStatus.getRequestStatus(tabId);
  requestStatus.isRunning = true;
  await browser.composeAction.setIcon({
    tabId: tabId,
    path: { 32: "icons/loader-32px.gif" },
  });
  await browser.composeAction.setTitle({ title: "Cancel Request", tabId: tabId });
  await addCancelRequestMenuEntry();

  const response = await notifyOnError(callback);
  await resetComposerAction(tabId);
  return response;
}

async function resetComposerAction(tabId: number) {
  const actionDefaultIcon = getActionDefaultIcon();
  await browser.composeAction.setIcon({ path: actionDefaultIcon, tabId: tabId });
  await browser.composeAction.setTitle({ title: getActionDefaultTitle(), tabId: tabId });
  await addLlmActionsToMenu();
  allRequestsStatus.deleteRequestStatus(tabId);
}

async function getOldMessagesToFirstRecipient(
  tabDetails: browser.compose.ComposeDetails,
  identity: browser.identities.MailIdentity,
  limit: number,
) {
  const recipient = getFirstRecipientMailAddress(tabDetails);

  return recipient ? await getSentMessages(recipient.toString(), identity, limit) : [];
}

/** The identity the composer currently sends as (it can change while the tab is open). */
async function getComposeIdentity(
  tabDetails: browser.compose.ComposeDetails,
): Promise<browser.identities.MailIdentity> {
  const identity = await browser.identities.get(tabDetails.identityId as string);
  if (!identity) {
    // It should never happen, if it does this is a bug
    throw Error(`Could not find an identity for ID '${tabDetails.identityId}'`);
  }
  return identity;
}

export async function compose(tabId: number) {
  const tabDetails = await browser.compose.getComposeDetails(tabId);
  const identity = await getComposeIdentity(tabDetails);

  const options = await getPluginOptions();
  const oldMessages = options.include_recent_mails
    ? await getOldMessagesToFirstRecipient(tabDetails, identity, options.recentMailsCount)
    : [];
  const emailContext = await getEmailGenerationContext(identity, oldMessages, options);

  const previousConversation = (await getOriginalTabQuoteForIdentity(tabId, identity))?.content;
  const emailPrompt = await getEmailGenerationPrompt(tabDetails, identity, previousConversation);

  const subject = tabDetails.subject;
  if (!subject) {
    const subjectContext = await getSubjectGenerationContext(identity, oldMessages, options);
    const subjectPrompt = await getSubjectGenerationPrompt(tabDetails);
    const subjectResponse = await sendContentToLlm(
      [subjectContext, subjectPrompt],
      allRequestsStatus.getAbortSignal(tabId),
      "compose",
    );
    console.log("subject", subjectResponse);
    if (isLlmTextCompletionResponse(subjectResponse)) {
      await handleSubjectSuccessResponse(tabId, subjectResponse as LlmTextCompletionResponse, options);
    }
  }

  const emailResponse = await sendContentToLlm(
    [emailContext, emailPrompt],
    allRequestsStatus.getAbortSignal(tabId),
    "compose",
  );
  if (isLlmTextCompletionResponse(emailResponse)) {
    await handleComposeSuccessResponse(tabId, emailResponse as LlmTextCompletionResponse, options);
  } else {
    handleLlmErrorResponse(emailResponse as TgiErrorResponse);
  }
}

async function handleSubjectSuccessResponse(
  tabId: number,
  subjectResponse: LlmTextCompletionResponse,
  options: Options,
) {
  await browser.compose.setComposeDetails(tabId, {
    subject: maybeStripThinkTag(subjectResponse.choices[0].message.content ?? "", options, "compose").trim(),
  });
}

async function handleComposeSuccessResponse(tabId: number, response: LlmTextCompletionResponse, options: Options) {
  // Re-read the identity: the user may have switched the From identity while the LLM was working.
  const tabDetails = await browser.compose.getComposeDetails(tabId);
  const identity = await getComposeIdentity(tabDetails);
  const generatedEmail = await getCleanedUpGeneratedEmail(response, getPlainTextSignature(identity), options);
  const tail = getBodyTail(tabDetails, await getOriginalTabQuoteForIdentity(tabId, identity), identity);

  // Thunderbird ignores `plainTextBody` in an HTML composer (and `body` in a plain text one), and whether
  // a composer is HTML depends on the identity's settings, so write the matching field.
  await browser.compose.setComposeDetails(
    tabId,
    tabDetails.isPlainText
      ? { plainTextBody: `${generatedEmail}${tail}` }
      : { body: `${plainTextToHtml(generatedEmail)}${tail}` },
  );
}

/**
 * What goes below the generated email, in the composer's format: the reply's or forward's quote, or else
 * the identity's signature.
 */
function getBodyTail(
  tabDetails: browser.compose.ComposeDetails,
  quote: ReplyQuote | undefined,
  identity: browser.identities.MailIdentity,
): string {
  if (tabDetails.isPlainText) {
    const signature = getPlainTextSignature(identity);
    const tail = quote?.content || (signature ? `--\n${signature}` : "");
    return tail && `\n\n${tail}`;
  }
  // An HTML quote is kept as HTML, so its formatting (blockquote, links) survives.
  if (quote) return quote.html ?? plainTextToHtml(quote.content);
  const signature = getHtmlSignature(identity);
  return signature ? htmlSignatureBlock(signature) : "";
}

function maybeStripThinkTag(content: string, options: Options, feature: ThinkTagFeature): string {
  return shouldStripThinkTag(options, feature) ? stripThinkTag(content) : content;
}

async function getCleanedUpGeneratedEmail(
  response: LlmTextCompletionResponse,
  signature: string | undefined,
  options: Options,
) {
  const content = maybeStripThinkTag(response.choices[0].message.content ?? "", options, "compose");
  const responseWithoutSignature = signature ? content.replace(signature, "") : content;
  return responseWithoutSignature.replace(/^\s*/, "");
}

export function stripThinkTag(text: string): string {
  return text.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "").replace(/<think\b[^>]*>[\s\S]*$/gi, "");
}

function handleLlmErrorResponse(response: TgiErrorResponse) {
  throw Error(`LLM responded with an error: ${response.error.message}`);
}

export async function summarize(tabId: number, originalConversation?: string): Promise<void> {
  if (!originalConversation) {
    // This should never happen, as we do not want to allow summarize to be called when there is nothing to summarize
    throw Error("No conversation found to summarize. Aborting.");
  }
  const options = await getPluginOptions();
  const messages = await getSummaryPromptAndContext(originalConversation, getAdvancedPrompt(options, "summaryContext"));
  const requestStatus = allRequestsStatus.getRequestStatus(tabId);
  const response = await sendContentToLlm(messages, requestStatus.abortController.signal, "summarize");
  if (isLlmTextCompletionResponse(response)) {
    const content = maybeStripThinkTag(
      (response as LlmTextCompletionResponse).choices[0].message.content ?? "",
      options,
      "summarize",
    );
    await openSummaryWindow(tabId, parseSummaryResponse(content));
  } else {
    throw Error(
      `LLM while attempting to summarize responded with an error: ${(response as TgiErrorResponse).error.message}`,
    );
  }
}

/**
 * Write the answers chosen in the summary popup into the composer, above whatever is already there,
 * and run the regular compose flow on them — as if the user had typed the instructions themselves.
 */
export async function writeSummaryAnswer(
  summaryKey: string,
  instructions: string,
): Promise<{ ok: boolean; error?: string }> {
  const summary = await loadSummary(summaryKey);
  if (!summary) {
    return { ok: false, error: "This summary is no longer available." };
  }
  let tab: Tab;
  try {
    tab = await browser.tabs.get(summary.tabId);
  } catch {
    return { ok: false, error: "The email this summary belongs to was closed." };
  }

  if (instructions.trim()) {
    const details = await browser.compose.getComposeDetails(summary.tabId);
    // Keep an HTML body as HTML below the instructions, so its quote formatting survives.
    await browser.compose.setComposeDetails(
      summary.tabId,
      details.isPlainText
        ? { plainTextBody: `${instructions.trim()}\n\n${(details.plainTextBody ?? "").replace(/^\s+/, "")}` }
        : { body: `${plainTextToHtml(instructions.trim())}${getHtmlBodyContent(details.body ?? "")}` },
    );
  }
  await deleteSummary(summaryKey);
  // Detached: the popup closes right away while the composer shows the usual busy state. Keep the
  // background alive for the whole run, including context gathering before the first LLM fetch.
  await startKeepAlive();
  void executeLlmAction("compose", tab)
    .catch((e) => console.error("SUMMARY: compose failed", e))
    .finally(() => stopKeepAlive().catch((e) => console.error("SUMMARY: error stopping keep-alive", e)));
  return { ok: true };
}

export async function executeLlmAction(actionId: LlmPluginAction, tab: Tab) {
  switch (actionId) {
    case "summarize":
      await llmActionClickHandler(tab, async (tabId: number) => {
        // Replies only, like the menu entry: a forward's message is cached too, but for compose.
        const isReply = (await browser.compose.getComposeDetails(tabId)).type === "reply";
        return summarize(tabId, isReply ? await getOriginalTabConversation(tabId) : undefined);
      });
      break;
    case "compose":
      await llmActionClickHandler(tab, compose);
      break;
    case "cancel":
      if (tab?.id) {
        allRequestsStatus.abort(tab.id);
      }
      break;
  }
}
