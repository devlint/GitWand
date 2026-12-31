/**
 * The activity panel's filters: which kinds each one shows. The choice lasts as
 * long as the window: a restart shows everything again.
 */
import { ref } from "vue";
import type { FeedEntry, FeedKind } from "./activityFeed";

export type FeedGroup = "agents" | "pr" | "ci";
export type FeedFilter = "all" | FeedGroup;
export const FEED_FILTERS: readonly FeedFilter[] = ["all", "agents", "pr", "ci"];

// A Record: a FeedKind added without a group fails vue-tsc.
const GROUP: Record<FeedKind, FeedGroup> = {
  blocked: "agents",
  "your-turn": "agents",
  "agent-finished": "agents",
  "agent-failed": "agents",
  "bot-started": "agents",
  "bot-skipped": "agents",
  "guard-refused": "agents",
  "guard-moved": "agents",
  "pr-new": "pr",
  "pr-closed": "pr",
  "review-requested": "pr",
  "review-decided": "pr",
  "pr-comment": "pr",
  "ci-failed": "ci",
  "ci-passed": "ci",
};

export function inFilter(filter: FeedFilter): (e: Pick<FeedEntry, "kind">) => boolean {
  return (e) => filter === "all" || GROUP[e.kind] === filter;
}

export const activityFilter = ref<FeedFilter>("all");
