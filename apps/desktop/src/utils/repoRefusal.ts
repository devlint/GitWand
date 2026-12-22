/**
 * The backend's refusal to work in a folder the user never opened:
 * `repo-not-opened: <canonical path>`, the same text from Rust and from the
 * dev-server, bare or inside another message. Its one parser.
 *
 * Returns the path, or `null` when `err` is anything else.
 */
export function repoNotOpenedPath(err: unknown): string | null {
  const text = typeof err === "string" ? err : (err as { message?: unknown } | null | undefined)?.message;
  if (typeof text !== "string") return null;
  return /(?:^|[^\w-])repo-not-opened: (.+)/.exec(text)?.[1] ?? null;
}
