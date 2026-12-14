import { describe, expect, it } from "vitest";
import { activityTone, type ActivityTone } from "../activityChrome";
import type { FeedKind } from "../activityFeed";

const TABLE: [FeedKind, ActivityTone][] = [
  ["blocked", "waiting"],
  ["your-turn", "you"],
  ["agent-finished", "idle"],
  ["agent-failed", "danger"],
  ["pr-new", "pr"],
  ["pr-closed", "idle"],
  ["ci-failed", "danger"],
  ["ci-passed", "pr"],
  ["review-requested", "you"],
  ["review-decided", "idle"],
  ["pr-comment", "idle"],
];

describe("activityTone", () => {
  it.each(TABLE)("%s is %s", (kind, tone) => {
    expect(activityTone(kind)).toBe(tone);
  });

  it("ambiguous kinds are idle", () => {
    for (const k of ["pr-closed", "review-decided", "agent-finished", "pr-comment"] as FeedKind[]) {
      expect(activityTone(k), k).toBe("idle");
    }
  });

  it("every FeedKind has a tone", () => {
    const ALL: FeedKind[] = [
      "blocked", "your-turn", "agent-finished", "agent-failed",
      "pr-new", "pr-closed", "ci-failed", "ci-passed",
      "review-requested", "review-decided", "pr-comment",
    ];
    for (const k of ALL) expect(["waiting", "you", "pr", "danger", "idle"], k).toContain(activityTone(k));
  });
});
