/**
 * The activity panel's marker colour, from the entry's kind alone: what the
 * kind says and nothing more. A kind that does not say how something ended
 * (closed or merged, approved or changes requested) is idle.
 */
import type { FeedKind } from "./activityFeed";

/** The marker's colour family. */
export type ActivityTone = "waiting" | "you" | "pr" | "danger" | "idle" | "working";

// A Record: a FeedKind added without a tone fails vue-tsc.
const TONE: Record<FeedKind, ActivityTone> = {
  blocked: "waiting",
  "your-turn": "you",
  "agent-finished": "idle",
  "agent-failed": "danger",
  "pr-new": "pr",
  "pr-closed": "idle",
  "ci-failed": "danger",
  "ci-passed": "pr",
  "review-requested": "you",
  "review-decided": "idle",
  "pr-comment": "idle",
  "bot-started": "working",
  "bot-skipped": "idle",
  "guard-refused": "idle",
  "guard-moved": "you",
};

export function activityTone(kind: FeedKind): ActivityTone {
  return TONE[kind];
}
