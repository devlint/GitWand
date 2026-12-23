/**
 * `rev`, refused when git would read it as an option: `git log` writes to
 * `--output=<file>`, and a fetched tag or branch can have such a name. Mirrors
 * `check_revision` in `git/parse.rs`.
 */
export function checkRevision(rev: string): string {
  if (rev.startsWith("-")) throw new Error(`not a revision: ${rev}`);
  return rev;
}
