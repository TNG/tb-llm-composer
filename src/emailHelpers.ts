import MessagePart = browser.messages.MessagePart;

import { escapeHtml, htmlToPlainText } from "./utils";

const emailRegex = /<([^<>]+)>/;

function getPlainTextFromEmailParts(messageParts?: MessagePart[]): string {
  const parts = messageParts || [];
  return parts
    .map((part): string => {
      if (part.contentType === "text/plain") {
        return part.body || "";
      }
      if (part.contentType === "text/html") {
        return "";
      }
      return getPlainTextFromEmailParts(part.parts);
    })
    .join("");
}

function getHtmlFromEmailParts(messageParts?: MessagePart[]): string {
  const parts = messageParts || [];
  return parts
    .map((part): string => {
      if (part.contentType === "text/html") {
        return part.body || "";
      }
      return getHtmlFromEmailParts(part.parts);
    })
    .join("");
}

export function getContentFromEmailParts(messageParts?: MessagePart[]) {
  // First try to get plain text content (never includes HTML branches)
  const plainTextContent = getPlainTextFromEmailParts(messageParts);

  // If we found plain text content, return it
  if (plainTextContent.trim()) {
    return plainTextContent;
  }

  // Otherwise, return HTML content directly for LLM processing
  return getHtmlFromEmailParts(messageParts);
}

export function getFirstRecipientMailAddress(tabDetails: browser.compose.ComposeDetails) {
  const recipients = tabDetails.to;
  const recipient = recipients ? (Array.isArray(recipients) ? recipients[0] : recipients) : undefined;
  const match = recipient?.toString().match(emailRegex);
  return match ? match[1] : recipient;
}

/** An identity's signature as plain text (HTML signatures are flattened), or undefined when it has none. */
export function getPlainTextSignature(identity: browser.identities.MailIdentity): string | undefined {
  const raw = identity.signature;
  if (!raw?.trim()) return undefined;
  if (identity.signatureIsPlainText !== false) return raw;
  return htmlToPlainText(raw) || undefined;
}

/**
 * Swap the `previous` signature in `content` for `current` (or drop it, with its "-- " delimiter, when
 * the current identity has none). A reply's quote is cached when the composer opens, so it still
 * carries the old signature if the user switches the From identity afterwards.
 */
export function replaceSignature(content: string, previous: string | undefined, current: string | undefined): string {
  if (!previous || previous === current || !content.includes(previous)) return content;
  // Function replacements, so "$" in a signature is not read as a replacement pattern.
  if (current) return content.replace(previous, () => current);
  const withDelimiter = new RegExp(`(^|\n)--[ \t]?\r?\n${escapeRegExp(previous)}(\r?\n)?`);
  return withDelimiter.test(content)
    ? content.replace(withDelimiter, (_match, lineStart: string) => lineStart)
    : content.replace(previous, "");
}

/** An identity's signature as HTML (plain text signatures are escaped), or undefined when it has none. */
export function getHtmlSignature(identity: browser.identities.MailIdentity): string | undefined {
  const raw = identity.signature;
  if (!raw?.trim()) return undefined;
  return identity.signatureIsPlainText !== false ? escapeHtml(raw).replace(/\r?\n/g, "<br>") : raw;
}

/** A signature block as Thunderbird writes it into an HTML composer. */
export function htmlSignatureBlock(signatureHtml: string): string {
  return `<div class="moz-signature">-- <br>${signatureHtml}</div>`;
}

/**
 * The HTML counterpart of {@link replaceSignature}: swap the composer's own signature block (Thunderbird's
 * `.moz-signature`, outside any quoted or forwarded message) in `html` for `identity`'s signature, or drop
 * it when the identity has none.
 */
export function replaceHtmlSignature(html: string, identity: browser.identities.MailIdentity): string {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const block = Array.from(doc.querySelectorAll(".moz-signature")).find(
    (element) => !element.closest("blockquote, .moz-forward-container"),
  );
  if (!block) return html;
  const signature = getHtmlSignature(identity);
  block.outerHTML = signature ? htmlSignatureBlock(signature) : "";
  return doc.body.innerHTML;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// The bundled typings predate TB 128, which added folderId and account/folder id arrays.
export type QueryInfo = Omit<browser.messages._QueryQueryInfo, "accountId"> & {
  folderId?: string;
  accountId?: string | string[];
};

/** `browser.messages.query` with the TB 128+ query shape. */
export function queryMessages(queryInfo: QueryInfo): ReturnType<typeof browser.messages.query> {
  return browser.messages.query(queryInfo as browser.messages._QueryQueryInfo);
}
