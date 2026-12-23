import { t } from "../composables/useI18n";

/**
 * The backend's refusal to work in a folder the user never opened:
 * `repo-not-opened: <canonical path>`, the same text from Rust and from the
 * dev-server, bare or inside another message. Its one parser.
 *
 * Returns the path, or `null` when `err` is anything else.
 */
export function repoNotOpenedPath(err: unknown): string | null {
  if (err instanceof RepoNotOpenedError) return err.path;
  const text = typeof err === "string" ? err : (err as { message?: unknown } | null | undefined)?.message;
  if (typeof text !== "string") return null;
  return /(?:^|[^\w-])repo-not-opened: (.+)/.exec(text)?.[1] ?? null;
}

/** That refusal in the user's language, whichever way a caller prints it. */
export class RepoNotOpenedError extends Error {
  constructor(readonly path: string) {
    super(`${t("repoAccess.notOpened")} ${path}`);
  }
  override toString() {
    return this.message;
  }
}

let refused: ((path: string) => void) | undefined;
/** Who reads the folders' states again after a refusal (`useRepoAdmission`). */
export function onRepoRefused(fn: (path: string) => void): void {
  refused = fn;
}

/**
 * Where every command's error passes: a refusal comes out worded and is
 * reported, anything else comes out as it is.
 */
export function wordRefusal(err: unknown): unknown {
  const worded = wordQuietly(err);
  if (worded !== err) refused?.((worded as RepoNotOpenedError).path);
  return worded;
}

/** The same without the report: for a look that a check of the folders makes, or each check would cause another. */
export function wordQuietly(err: unknown): unknown {
  const path = repoNotOpenedPath(err);
  return path === null || err instanceof RepoNotOpenedError ? err : new RepoNotOpenedError(path);
}

/** The same for the rows of a view over several repositories, whose call never fails for one. */
export function wordRows<T extends { error?: string | null }>(rows: T[]): T[] {
  return rows.map((row) => (repoNotOpenedPath(row.error) === null ? row : { ...row, error: String(wordRefusal(row.error)) }));
}
