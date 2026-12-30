import { describe, it, expect } from "vitest";
import type { PrReviewComment } from "../../utils/backend-pr";
import { formatReviewForAgent, sanitizeForPaste, sendableThreads } from "../agentReviewText";

let seq = 0;
function c(o: Partial<PrReviewComment>): PrReviewComment {
  seq += 1;
  return {
    id: seq,
    body: "b",
    author: "devlint",
    created_at: `2026-12-09T10:00:${String(seq % 60).padStart(2, "0")}Z`,
    updated_at: "",
    path: "a.txt",
    line: 1,
    original_line: 1,
    side: "RIGHT",
    start_line: null,
    start_side: null,
    in_reply_to_id: null,
    ...o,
  } as PrReviewComment;
}

describe("agentReviewText", () => {
  it("formats two threads with a reply exactly as the spec", () => {
    const comments = [
      c({ id: 1, path: "qa14.txt", line: 1, body: "QA thread on line 1" }),
      c({ id: 2, path: "qa14.txt", line: 1, body: "Reply from the workspace PR pane", in_reply_to_id: 1, created_at: "2026-12-09T11:00:00Z" }),
      c({ id: 3, path: "qa14.txt", line: 3, original_line: 3, body: "QA thread on line 3" }),
    ];
    const text = formatReviewForAgent({ number: 14, branch: "task/qa9-quick", threads: sendableThreads(comments) });
    expect(text).toBe(
      [
        "Address these review comments on PR #14 (task/qa9-quick):",
        "",
        "1. qa14.txt:1 — devlint:",
        "   QA thread on line 1",
        "   ↳ devlint:",
        "     Reply from the workspace PR pane",
        "2. qa14.txt:3 — devlint:",
        "   QA thread on line 3",
      ].join("\n"),
    );
  });

  it('single thread uses "this review comment"', () => {
    const text = formatReviewForAgent({ number: 14, branch: "b", threads: sendableThreads([c({ id: 1, body: "x" })]) });
    expect(text).toBe("Address this review comment on PR #14 (b):\n\n1. a.txt:1 — devlint:\n   x");
  });

  it("skips resolved threads and keeps resolved-undefined ones", () => {
    const t = sendableThreads([
      c({ id: 1, resolved: true }),
      c({ id: 2, resolved: false }),
      c({ id: 3 }),
      c({ id: 4, in_reply_to_id: 1 }),
    ]);
    expect(t.map((x) => x[0].id)).toEqual([2, 3]);
  });

  it("orders by path then line", () => {
    const t = sendableThreads([
      c({ id: 1, path: "b.txt", line: 1 }),
      c({ id: 2, path: "a.txt", line: 9 }),
      c({ id: 3, path: "a.txt", line: 2 }),
    ]);
    expect(t.map((x) => x[0].id)).toEqual([3, 2, 1]);
  });

  it("range, outdated and old side locations", () => {
    const f = (o: Partial<PrReviewComment>) =>
      formatReviewForAgent({ number: 1, branch: "b", threads: [[c({ body: "x", ...o })]] }).split("\n")[2];
    expect(f({ line: 5, start_line: 3 })).toBe("1. a.txt:3-5 — devlint:");
    expect(f({ line: 5, start_line: 5 })).toBe("1. a.txt:5 — devlint:");
    expect(f({ line: null, original_line: 7 })).toBe("1. a.txt:7 (outdated) — devlint:");
    expect(f({ side: "LEFT", line: 4 })).toBe("1. a.txt:4 (old side) — devlint:");
    expect(f({ line: null, original_line: null })).toBe("1. a.txt — devlint:");
    expect(f({ line: null, original_line: 7, start_line: 3 })).toBe("1. a.txt:7 (outdated) — devlint:");
    expect(f({ line: null, original_line: 2, start_line: 5 })).toBe("1. a.txt:2 (outdated) — devlint:");
  });

  it("strips ESC[201~, other C0/C1 and CR but keeps \\n and \\t", () => {
    expect(sanitizeForPaste("a\x1b[201~b\r\n\x9bc\td\x7f\x00")).toBe("ab\nc\td");
    const text = formatReviewForAgent({
      number: 1,
      branch: "b",
      threads: [[c({ body: "a\x1b[201~b\r\n\x9bc\td" })]],
    });
    expect(text.split("\n").slice(3)).toEqual(["   ab", "   c\td"]);
  });

  it("multi-line body indents every line", () => {
    const text = formatReviewForAgent({ number: 1, branch: "b", threads: [[c({ body: "one\n\ntwo" })]] });
    expect(text.split("\n").slice(3)).toEqual(["   one", "", "   two"]);
  });

  it("whitespace-only body lines come out empty, others lose trailing whitespace", () => {
    const text = formatReviewForAgent({ number: 1, branch: "b", threads: [[c({ body: "one  \n \t \ntwo\t" })]] });
    expect(text.split("\n").slice(3)).toEqual(["   one", "", "   two"]);
  });

  it("drops a reply to a reply and an orphan reply", () => {
    const t = sendableThreads([
      c({ id: 1 }),
      c({ id: 2, in_reply_to_id: 1 }),
      c({ id: 3, in_reply_to_id: 2 }),
      c({ id: 4, in_reply_to_id: 99 }),
    ]);
    expect(t.map((x) => x.map((r) => r.id))).toEqual([[1, 2]]);
  });

  it("never ends with a newline when the last body is empty, blank or only controls", () => {
    for (const b of ["", "   ", "\x07\x1b[31m", "\n\n"]) {
      const text = formatReviewForAgent({
        number: 1,
        branch: "b",
        threads: sendableThreads([c({ id: 1, body: "x" }), c({ id: 2, line: 2, body: b })]),
      });
      expect(text.endsWith("\n")).toBe(false);
      expect(text).toBe("Address these review comments on PR #1 (b):\n\n1. a.txt:1 — devlint:\n   x\n2. a.txt:2 — devlint:");
    }
  });
});
