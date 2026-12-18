import type { LlmToolDefinition, LlmToolHandler } from "./llmConnection";
import { localDateYmd } from "./utils";

/**
 * Files a report run asks to create (create_file). They are held in memory with the report and written
 * only when the user clicks Save, into `<download folder>/llm-composer/<date>/`.
 */
export interface ReportFile {
  name: string;
  mimeType: string;
  content: string;
}

/** The folder, below the user's download folder, that report files are saved into. */
export const REPORT_FILES_FOLDER = "llm-composer";
const MAX_FILES_PER_RUN = 10;
const MAX_FILE_CHARS = 200_000;
const MAX_NAME_CHARS = 100;

/** Allowed extensions and their MIME types: text formats only, nothing executable. */
const FILE_TYPES: Record<string, string> = {
  md: "text/markdown",
  txt: "text/plain",
  csv: "text/csv",
  json: "application/json",
  ics: "text/calendar",
  html: "text/html",
};

/**
 * A safe file name for `requested`: the last path segment only, without control or reserved characters
 * or leading dots, shortened, and with an allowed extension. Throws when no usable name remains.
 */
export function sanitiseFileName(requested: string): string {
  const base = (requested ?? "").split(/[\\/]/).pop() ?? "";
  const cleaned = [...base]
    .map((c) => (c.charCodeAt(0) < 0x20 || '<>:"|?*'.includes(c) ? "_" : c))
    .join("")
    .replace(/^[.\s]+/, "")
    .replace(/[.\s]+$/, "");
  const dot = cleaned.lastIndexOf(".");
  const extension = dot > 0 ? cleaned.slice(dot + 1).toLowerCase() : "";
  if (!FILE_TYPES[extension]) {
    throw new Error(`Unsupported file type. Use one of: ${Object.keys(FILE_TYPES).join(", ")}.`);
  }
  const stem = cleaned.slice(0, dot).slice(0, MAX_NAME_CHARS - extension.length - 1);
  if (!stem) throw new Error("The file name is empty.");
  return `${stem}.${extension}`;
}

export const createFileToolDefinition: LlmToolDefinition = {
  type: "function",
  function: {
    name: "create_file",
    description:
      "Create a text file next to the report (e.g. a CSV table or an .ics event) that the user can save. " +
      `Allowed types: ${Object.keys(FILE_TYPES).join(", ")}. Creating a file with an existing name replaces it. ` +
      "Mention created files in the report instead of repeating their content.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "File name with extension, e.g. 'invoices.csv'." },
        content: { type: "string", description: "The complete file content." },
      },
      required: ["name", "content"],
      additionalProperties: false,
    },
  },
};

/** A create_file handler collecting into `files` (replacing a file of the same name). */
export function createFileHandler(files: ReportFile[]): LlmToolHandler {
  return async (args) => {
    const name = sanitiseFileName(typeof args.name === "string" ? args.name : "");
    const content = typeof args.content === "string" ? args.content : "";
    if (content.length > MAX_FILE_CHARS) throw new Error(`File content exceeds ${MAX_FILE_CHARS} characters.`);
    const existing = files.findIndex((f) => f.name === name);
    if (existing < 0 && files.length >= MAX_FILES_PER_RUN) {
      throw new Error(`At most ${MAX_FILES_PER_RUN} files can be created per report.`);
    }
    const file: ReportFile = { name, mimeType: FILE_TYPES[name.slice(name.lastIndexOf(".") + 1)], content };
    if (existing >= 0) files[existing] = file;
    else files.push(file);
    console.log(`REPORT: create_file ${name} (chars=${content.length})`);
    return { created: name, chars: content.length, note: "The user can save this file from the report window." };
  };
}

/** Merge newer files into a list, replacing files of the same name. */
export function mergeReportFiles(current: ReportFile[], newer: ReportFile[]): ReportFile[] {
  const names = new Set(newer.map((f) => f.name));
  return [...current.filter((f) => !names.has(f.name)), ...newer];
}

/**
 * Save report files into `<download folder>/llm-composer/<date>/`. Must run from a click: the first
 * save asks for the optional `downloads` permission. Rejects when it is refused.
 */
export async function saveReportFiles(files: ReportFile[]): Promise<void> {
  // Requested before anything is awaited, so the click still counts as a user gesture.
  if (!(await browser.permissions.request({ permissions: ["downloads"] }))) {
    throw new Error("Saving files needs the downloads permission.");
  }
  const folder = `${REPORT_FILES_FOLDER}/${localDateYmd()}`;
  for (const file of files) {
    const url = URL.createObjectURL(new Blob([file.content], { type: `${file.mimeType};charset=utf-8` }));
    try {
      await browser.downloads.download({
        url,
        filename: `${folder}/${sanitiseFileName(file.name)}`,
        conflictAction: "uniquify",
        saveAs: false,
      });
    } finally {
      // The download reads the blob asynchronously; revoke once it surely started.
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    }
  }
}
