import { createPopupWindow, extensionPageUrl } from "./popupSize";
import { sessionStore } from "./sessionStore";
import type { ConversationSummary } from "./summary";

/** A summary handed off to its popup, plus the compose tab the answer is written into. */
export interface StoredSummary extends ConversationSummary {
  tabId: number;
}

const summaryStorageKey = (summaryKey: string) => `conversationSummary:${summaryKey}`;

// Maps an open summary window to its handoff key so the stored summary is dropped when it closes.
const summaryKeysByWindow = new Map<number, string>();

export async function loadSummary(summaryKey: string): Promise<StoredSummary | undefined> {
  const key = summaryStorageKey(summaryKey);
  const stored = await sessionStore().get(key);
  return stored?.[key] as StoredSummary | undefined;
}

export async function deleteSummary(summaryKey: string): Promise<void> {
  await sessionStore().remove(summaryStorageKey(summaryKey));
}

/** Persist the summary under a fresh handoff key and open the summary popup for it. */
export async function openSummaryWindow(tabId: number, summary: ConversationSummary): Promise<void> {
  const summaryKey = crypto.randomUUID();
  const stored: StoredSummary = { ...summary, tabId };
  await sessionStore().set({ [summaryStorageKey(summaryKey)]: stored });

  const win = await createPopupWindow("summary", extensionPageUrl("summary.html", new URLSearchParams({ summaryKey })));
  if (win.id !== undefined) {
    summaryKeysByWindow.set(win.id, summaryKey);
  }
}

/** Drop the stored summary of a window that was closed. */
export function forgetSummaryWindow(windowId: number): void {
  const summaryKey = summaryKeysByWindow.get(windowId);
  if (summaryKey !== undefined) {
    summaryKeysByWindow.delete(windowId);
    void deleteSummary(summaryKey).catch(() => {});
  }
}
