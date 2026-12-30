import type { PrReviewComment } from "../utils/backend-pr";

/** Text pasted into a terminal: no escape sequences, controls, CR or C1 (so it cannot end a bracketed paste). */
export function sanitizeForPaste(s: string): string {
  return s
    // eslint-disable-next-line no-control-regex
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\r/g, "")
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

const inline = (s: string) => sanitizeForPaste(s).replace(/[\n\t]/g, " ");

/** Unresolved review threads: root first, then replies by date; ordered by path, line, id. */
export function sendableThreads(comments: readonly PrReviewComment[]): PrReviewComment[][] {
  const lineOf = (r: PrReviewComment) => r.line ?? r.original_line ?? 0;
  return comments
    .filter((r) => r.in_reply_to_id === null && r.resolved !== true)
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : lineOf(a) - lineOf(b) || a.id - b.id))
    .map((root) => [
      root,
      ...comments
        .filter((r) => r.in_reply_to_id === root.id)
        .sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.id - b.id)),
    ]);
}

function location(r: PrReviewComment): string {
  const path = inline(r.path);
  let loc = path;
  if (r.line != null) {
    loc += r.start_line != null && r.start_line !== r.line ? `:${r.start_line}-${r.line}` : `:${r.line}`;
  } else if (r.original_line != null) {
    // Outdated: start_line belongs to the current diff, so no range.
    loc += `:${r.original_line} (outdated)`;
  }
  if (r.side === "LEFT") loc += " (old side)";
  return loc;
}

function body(text: string, indent: string): string[] {
  const clean = sanitizeForPaste(text).replace(/\s+$/, "");
  if (clean === "") return [];
  return clean
    .split("\n")
    .map((l) => l.trimEnd())
    .map((l) => (l === "" ? "" : indent + l));
}

export function formatReviewForAgent(o: { number: number; branch: string; threads: PrReviewComment[][] }): string {
  const one = o.threads.length === 1;
  const out = [`Address ${one ? "this review comment" : "these review comments"} on PR #${o.number} (${inline(o.branch)}):`, ""];
  o.threads.forEach(([root, ...replies], i) => {
    out.push(`${i + 1}. ${location(root)} — ${inline(root.author)}:`, ...body(root.body, "   "));
    for (const r of replies) out.push(`   ↳ ${inline(r.author)}:`, ...body(r.body, "     "));
  });
  return out.join("\n");
}
