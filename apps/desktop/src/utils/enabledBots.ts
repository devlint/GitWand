import { samePath } from "../workspace/paths";

/** Where `botStore.ts` keeps the Bots turned on, by main checkout and file. */
export const BOT_STORE_KEY = "gitwand-bots";

/**
 * Whether a Bot is on in the repository whose main checkout is one of `roots`.
 * Read here, not through the store: the store is workspace code, loaded late,
 * and a tab is closed from both interfaces. In the main chunk: keep it small.
 */
export function hasEnabledBot(roots: string[]): boolean {
  try {
    const repos: Record<string, { bots?: Record<string, { enabled?: unknown } | null> } | null> =
      JSON.parse(localStorage.getItem(BOT_STORE_KEY) ?? "null")?.repos ?? {};
    return Object.entries(repos).some(
      ([root, repo]) => roots.some((r) => samePath(r, root)) && Object.values(repo?.bots ?? {}).some((b) => b?.enabled),
    );
  } catch {
    return false;
  }
}
