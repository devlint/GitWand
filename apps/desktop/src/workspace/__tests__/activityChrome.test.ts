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
  ["bot-started", "working"],
  ["bot-skipped", "idle"],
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
    // A Record: a FeedKind added to the store fails vue-tsc here until it is listed.
    const ALL: Record<FeedKind, true> = {
      blocked: true, "your-turn": true, "agent-finished": true, "agent-failed": true,
      "pr-new": true, "pr-closed": true, "ci-failed": true, "ci-passed": true,
      "review-requested": true, "review-decided": true, "pr-comment": true,
      "bot-started": true, "bot-skipped": true, "guard-refused": true, "guard-moved": true,
    };
    for (const k of Object.keys(ALL) as FeedKind[]) expect(["waiting", "you", "pr", "danger", "idle", "working"], k).toContain(activityTone(k));
  });
});
