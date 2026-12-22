/**
 * Loss guard for merges that move whole blocks verbatim (Markdown sections,
 * structural entities): what neither side removed must be in the result.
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
 * The first line of `ours` or `theirs` that `merged` no longer holds although
 * the other side did not remove it, or null when nothing is lost. Counted, so
 * one of two identical lines going missing is seen; blank lines and trailing
 * whitespace are ignored.
 */
export function findLostLine(
  base: string[],
  ours: string[],
  theirs: string[],
  merged: string[],
): string | null {
  const [b, o, t, m] = [base, ours, theirs, merged].map(countLines);
  for (const [side, other] of [[o, t], [t, o]]) {
    for (const [line, count] of side) {
      const removedByOther = Math.max(0, (b.get(line) ?? 0) - (other.get(line) ?? 0));
      if ((m.get(line) ?? 0) < count - removedByOther) return line;
    }
  }
  return null;
}
