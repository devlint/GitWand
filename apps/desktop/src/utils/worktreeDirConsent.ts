/**
 * Where a repository's settings (`worktree.dir`) send its worktrees. The file
 * comes with the clone, so the backend refuses an unusual folder until the
 * request carries it as confirmed: this asks the user, and remembers a "yes"
 * for this repository and this exact folder on this machine.
 *
 * Loaded on that refusal only (`useWorktreeCreation`).
 */
import { t } from "../composables/useI18n";
import type { ConfirmOptions } from "../workspace/useConfirmDialog";

/** The backend's error, followed by the folder (`UNCONFIRMED_DIR` in `worktree/settings.rs`). */
const UNCONFIRMED = "worktree-dir-unconfirmed: ";
const STORE_KEY = "gitwand-worktree-dirs";

/** The folder a refusal asks about; null for any other error. */
export function unconfirmedDir(err: unknown): string | null {
  const text = String((err as { message?: string })?.message ?? err);
  return text.startsWith(UNCONFIRMED) ? text.slice(UNCONFIRMED.length) : null;
}

function accepted(): Record<string, string[]> {
  try {
    const stored = JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}");
    return stored && typeof stored === "object" ? stored : {};
  } catch {
    return {};
  }
}

function isAccepted(repoRoot: string, dir: string): boolean {
  const dirs = accepted()[repoRoot];
  return Array.isArray(dirs) && dirs.includes(dir);
}

function accept(repoRoot: string, dir: string): void {
  const all = accepted();
  const dirs = Array.isArray(all[repoRoot]) ? all[repoRoot] : [];
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify({ ...all, [repoRoot]: [...dirs, dir] }));
  } catch {
    // Not remembered: asked again next time.
  }
}

/** Control and bidirectional characters, which could make the folder read as another one. */
const visible = (dir: string) =>
  dir.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

/**
 * After `run()` failed with `err`: when that is a refusal, asks and runs again
 * with the folder confirmed. Null when the user cancelled; any other error is
 * thrown. So is, in words, a refusal nobody can be asked about, or one of a
 * folder already confirmed in this attempt.
 */
export async function retryWithConsent<T>(
  err: unknown,
  repoRoot: string,
  run: (confirmedDir: string) => Promise<T>,
  ask: ((options: ConfirmOptions) => Promise<boolean>) | null,
): Promise<T | null> {
  const confirmed = new Set<string>();
  for (;;) {
    const dir = unconfirmedDir(err);
    if (dir === null) throw err;
    const refused = () => new Error(t("worktree.dirRefused", visible(dir)));
    if (confirmed.has(dir)) throw refused();
    if (!isAccepted(repoRoot, dir)) {
      if (!ask) throw refused();
      const yes = await ask({
        title: t("worktree.dirTitle"),
        message: t("worktree.dirMessage", visible(dir)),
        confirmLabel: t("worktree.dirConfirm"),
      });
      if (!yes) return null;
      accept(repoRoot, dir);
    }
    confirmed.add(dir);
    try {
      return await run(dir);
    } catch (e) {
      err = e;
    }
  }
}
