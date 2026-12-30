import type { SessionSummary } from "./taskSummary";

export type NodeTone = "waiting" | "you" | "working" | "idle" | "merged";
export interface TaskNodeLook {
  tone: NodeTone;
  filled: boolean;
  halo: boolean;
}

/** A live status wins over the merged-PR hint; the hint only colours an idle / sessionless task. */
export function taskNodeLook(status: SessionSummary["status"], mergedPr: boolean): TaskNodeLook {
  switch (status) {
    case "blocked":
      return { tone: "waiting", filled: true, halo: true };
    case "yourTurn":
      return { tone: "you", filled: true, halo: false };
    case "working":
      return { tone: "working", filled: true, halo: true };
    default:
      return { tone: mergedPr ? "merged" : "idle", filled: false, halo: false };
  }
}
