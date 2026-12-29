/**
 * Path equality for the workspace. The same worktree can reach it spelled two
 * ways: on Windows the worktree service answers with backslashes
 * (`canonicalize`) while `git worktree list` prints forward slashes. Here `\`
 * and `/` are one separator, trailing separators are ignored, and two paths
 * that both start with a drive letter compare without case. Nothing else: no
 * symlink resolution, no `.`/`..`.
 */
const DRIVE = /^[A-Za-z]:/;

function normalise(p: string): string {
  const s = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return s === "" && p !== "" ? "/" : s;
}

export function samePath(a: string, b: string): boolean {
  const x = normalise(a);
  const y = normalise(b);
  if (DRIVE.test(x) && DRIVE.test(y)) return x.toLowerCase() === y.toLowerCase();
  return x === y;
}

/**
 * A map key for a path: two paths get the same key exactly when `samePath`
 * holds (a path with a drive letter is lowercased; one without cannot equal it).
 */
export function pathKey(p: string): string {
  const x = normalise(p);
  return DRIVE.test(x) ? x.toLowerCase() : x;
}

/**
 * `pathKey` for a path the user or a repository chose: `\` separates only in a
 * Windows path (a drive letter, `\\server`). Elsewhere it is part of a name, and
 * `a\b` is another folder than `a/b`.
 */
export function folderKey(p: string): string {
  return DRIVE.test(p) || /^[\\/]{2}/.test(p) ? pathKey(p) : p.replace(/\/+$/, "") || p;
}

/**
 * `rel` (always written with `/`, as git prints it) under `base`, in `base`'s
 * own spelling: a Windows task path (`C:\\Users\\x\\repo`) gets backslashes.
 */
export function joinTaskPath(base: string, rel: string): string {
  const root = base.replace(/[\\/]+$/, "");
  const win = root.includes("\\") && !root.includes("/");
  return `${root}${win ? "\\" : "/"}${win ? rel.replace(/\//g, "\\") : rel}`;
}

/**
 * A long path shortened in its middle, for display only: the first two folders and
 * the last three stay (`/private/tmp/…/scratchpad/qa/meet`). Unchanged when it is
 * short, or when nothing between them is left out.
 */
export function shortenPath(p: string, max = 44): string {
  if (p.length <= max) return p;
  const sep = p.includes("/") ? "/" : "\\";
  const parts = p.split(sep);
  // "" before a leading separator; a share (`\\server`) starts with two.
  const lead = /^[\\/]{2}/.test(p) ? 2 : p.startsWith(sep) ? 1 : 0;
  const from = lead + 2;
  if (parts.length - from <= 3) return p;
  return [...parts.slice(0, from), "…", ...parts.slice(-3)].join(sep);
}
