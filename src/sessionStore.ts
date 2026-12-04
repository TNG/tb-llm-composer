/**
 * storage.session survives background suspension but is cleared on restart; fall back to storage.local
 * where it is missing. Resolved lazily so importing this module does not require the browser global.
 */
export const sessionStore = () => browser.storage.session ?? browser.storage.local;

/** Load and remove `key` from the session store, so a value can only be taken once. */
export async function takeStored<T>(key: string): Promise<T | undefined> {
  const stored = await sessionStore().get(key);
  const value = stored?.[key] as T | undefined;
  if (value !== undefined) await sessionStore().remove(key);
  return value;
}
