import { stripCitations } from "./reportMarkdown";
import { localDateYmd } from "./utils";

/**
 * Copy / save / citation-click helpers shared by the report window and the workflow results window.
 * Exports are plain text: `email:` citation ids only resolve inside this Thunderbird session.
 */

/**
 * Copy a report (citations flattened) to the clipboard, with a fallback for no async clipboard access.
 * Rejects when neither way could copy.
 */
export async function copyReportText(report: string): Promise<void> {
  const content = stripCitations(report);
  try {
    await navigator.clipboard.writeText(content);
  } catch {
    const scratch = document.createElement("textarea");
    scratch.value = content;
    try {
      document.body.appendChild(scratch);
      scratch.select();
      if (!document.execCommand("copy")) throw new Error("The clipboard is not available.");
    } finally {
      scratch.remove();
    }
  }
}

/** Download a report (citations flattened) as `<baseName>-<local date>.<extension>`. */
export function downloadReport(report: string, baseName: string, extension: "txt" | "md"): void {
  const mimeType = extension === "md" ? "text/markdown" : "text/plain";
  const blob = new Blob([stripCitations(report)], { type: `${mimeType};charset=utf-8` });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `${baseName}-${localDateYmd()}.${extension}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

/**
 * Open or reply to the email behind a clicked citation chip. Resolves to a status message, or
 * undefined when the click was not on a chip.
 */
export async function handleCitationClick(event: Event): Promise<string | undefined> {
  const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>(".email-open, .email-reply");
  if (!button) return undefined;
  const id = Number(button.dataset.emailId);
  if (!Number.isFinite(id)) return undefined;
  const reply = button.classList.contains("email-reply");
  const response = (await browser.runtime
    .sendMessage({ type: reply ? "reply-email" : "open-email", id })
    .catch((e: unknown) => ({ error: (e as Error).message }))) as { ok?: true; error?: string } | undefined;
  if (response?.error) return response.error;
  return reply ? "Opened a reply to the cited email." : "Opened the cited email.";
}
