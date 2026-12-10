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
 * `rel` (always written with `/`, as git prints it) under `base`, in `base`'s
 * own spelling: a Windows task path (`C:\\Users\\x\\repo`) gets backslashes.
 */
export function joinTaskPath(base: string, rel: string): string {
  const root = base.replace(/[\\/]+$/, "");
  const win = root.includes("\\") && !root.includes("/");
  return `${root}${win ? "\\" : "/"}${win ? rel.replace(/\//g, "\\") : rel}`;
}
