/**
 * Content check for merges that move whole blocks verbatim (Markdown sections,
 * structural entities): each line must be in the result as many times as the
 * three versions call for. Fewer is an addition lost, more is a deletion undone.
 *
 * Not for resolvers that rewrite lines (imports, JSON, CSS…), where a
 * reformatted line would be a false alarm, nor for patterns that pick a side.
 */

function countLines(lines: string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const l = line.trimEnd();
    if (l !== "") counts.set(l, (counts.get(l) ?? 0) + 1);
  }
  return counts;
}

/**
 * The first line `merged` holds too few or too many times, or null. Blank
 * lines and trailing whitespace are ignored.
 *
 * A line both sides added is either one addition or two, which the counts
 * cannot tell: both are accepted, unless `sameAdditions` is `"count-twice"`.
 */
export function findMiscountedLine(
  base: string[],
  ours: string[],
  theirs: string[],
  merged: string[],
  sameAdditions: "either" | "count-twice" = "either",
): string | null {
  const [b, o, t, m] = [base, ours, theirs, merged].map(countLines);
  for (const line of new Set([...o.keys(), ...t.keys(), ...m.keys()])) {
    const [nb, no, nt, nm] = [b, o, t, m].map((counts) => counts.get(line) ?? 0);
    // Both sides' changes applied to the base.
    const all = Math.max(0, no + nt - nb);
    let min = all;
    let max = all;
    if (no > nb && nt > nb && sameAdditions === "either") min = Math.max(no, nt);
    if (no < nb && nt < nb) max = Math.min(no, nt);
    if (nm < min || nm > max) return line;
  }
  return null;
}
