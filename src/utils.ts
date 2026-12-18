export function getInputElement<T extends HTMLElement = HTMLInputElement>(selector: string): T {
  const inputElement = document.querySelector(selector) as T | null;
  if (!inputElement) {
    throw Error(`Selector "${selector}" could not be found. Contact devs`);
  }
  return inputElement;
}

export function getButtonElement(selector: string): HTMLButtonElement {
  const buttonElement = document.querySelector(selector) as HTMLButtonElement | null;
  if (!buttonElement) {
    throw Error(`Selector "${selector}" could not be found. Contact devs`);
  }
  return buttonElement;
}

/** Remove `<think>...</think>` reasoning blocks (including an unterminated trailing one) from LLM output. */
export function stripThinkTags(text: string): string {
  return text
    .replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, "")
    .replace(/<think\b[^>]*>[\s\S]*$/gi, "")
    .trim();
}

/** The characters `escapeHtml` encodes, and the entities `stripHtml` decodes back. */
const HTML_ENTITIES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const HTML_ENTITY_CHARS = Object.fromEntries(Object.entries(HTML_ENTITIES).map(([char, entity]) => [entity, char]));

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => HTML_ENTITIES[char]);
}

export function stripHtml(html: string): string {
  return html
    .replace(/<(head|style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, "") // drop content that is not text
    .replace(/<[^>]*>/g, " ") // replace tags with a space to avoid word-merging
    .replace(/&nbsp;/g, " ")
    .replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => HTML_ENTITY_CHARS[entity])
    .replace(/[ \t]+/g, " ") // collapse horizontal whitespace
    .replace(/\n[ \t]+/g, "\n") // trim leading whitespace on each line
    .replace(/[ \t]+\n/g, "\n") // trim trailing whitespace on each line
    .replace(/\n{3,}/g, "\n\n") // collapse excess blank lines
    .trim();
}

/** The contents of a full HTML document's <body> (compose bodies are whole documents), or `html` itself. */
export function getHtmlBodyContent(html: string): string {
  return html.match(/<body[^>]*>([\s\S]*)<\/body>/i)?.[1] ?? html;
}

/** Escape plain text and turn its line breaks into HTML, for writing into an HTML composer. */
export function plainTextToHtml(text: string): string {
  return `<p>${escapeHtml(text)
    .replace(/\r\n/g, "\n")
    .split(/\n{2,}/)
    .join("</p><p>")
    .replace(/\n/g, "<br>")}</p>`;
}

/** HTML as plain text, keeping its line structure: <br> and block ends become newlines. */
export function htmlToPlainText(html: string): string {
  return stripHtml(html.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|li|tr|h[1-6])>/gi, "\n"));
}

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

/** `date` as a local YYYY-MM-DD string. */
export function localDateYmd(date = new Date()): string {
  const yyyy = `${date.getFullYear()}`;
  const mm = `${date.getMonth() + 1}`.padStart(2, "0");
  const dd = `${date.getDate()}`.padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}
