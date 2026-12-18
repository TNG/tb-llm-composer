/**
 * Mail a report must never read: messages in Junk or Trash (or their subfolders) and messages marked as
 * junk anywhere. Not configurable — junk mail is untrusted input the model should never see.
 */

const EXCLUDED_SPECIAL_USES = ["junk", "trash"] as const;

/** A Junk/Trash folder of one account; its subfolders are excluded too. */
export interface ExcludedFolder {
  accountId: string;
  path: string;
}

/** Decides whether a message header may be used by a report tool. */
export type MessageGate = (msg: browser.messages.MessageHeader) => boolean;

type FolderLike = Pick<browser.folders.MailFolder, "accountId" | "path" | "specialUse" | "type">;

function hasExcludedUse(folder: FolderLike): boolean {
  const uses: string[] = [...(folder.specialUse ?? []), ...(folder.type ? [folder.type] : [])];
  return uses.some((use) => (EXCLUDED_SPECIAL_USES as readonly string[]).includes(use));
}

/** True when `folder` is a Junk/Trash folder or lies below one of `excluded`. */
export function isExcludedFolder(folder: FolderLike | undefined, excluded: ExcludedFolder[]): boolean {
  if (!folder) return false;
  if (hasExcludedUse(folder)) return true;
  const path = folder.path ?? "";
  return excluded.some((e) => e.accountId === folder.accountId && (path === e.path || path.startsWith(`${e.path}/`)));
}

/** True when a message is marked as junk or stored in an excluded folder. */
export function isExcludedMessage(msg: browser.messages.MessageHeader, excluded: ExcludedFolder[]): boolean {
  return msg.junk === true || isExcludedFolder(msg.folder, excluded);
}

/**
 * Every account's Junk and Trash folders. Their subfolders carry no special use, so paths are needed to
 * exclude them. Without the folders API only the folder/junk flags on each message are checked.
 */
export async function loadExcludedFolders(): Promise<ExcludedFolder[]> {
  if (typeof browser.folders?.query !== "function") return [];
  const found: ExcludedFolder[] = [];
  for (const use of EXCLUDED_SPECIAL_USES) {
    try {
      for (const folder of await browser.folders.query({ specialUse: [use] })) {
        if (folder.accountId && folder.path) found.push({ accountId: folder.accountId, path: folder.path });
      }
    } catch (e) {
      console.warn(`REPORT: could not list ${use} folders:`, e);
    }
  }
  return found;
}

/** A gate that lets through every message not excluded by {@link isExcludedMessage}. */
export function gateFor(excluded: ExcludedFolder[]): MessageGate {
  return (msg) => !isExcludedMessage(msg, excluded);
}
