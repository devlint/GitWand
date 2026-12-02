import type { AgentStatus, StatusSource } from "../utils/agentStatus";

export type NotifyKind = "blocked" | "yourTurn";

/**
 * Pure. Whether a status change deserves an OS notification. Only hook-driven
 * changes count (a title or a process exit never notifies); a waiting episode
 * notifies once (`notified`); `blocked` is skipped only when the task is on
 * screen in a focused window; `yourTurn` only when the window is not focused.
 * `prev` is part of the signature but the rule does not use it.
 */
export function notificationFor(
  c: { prev: AgentStatus; next: AgentStatus; source: StatusSource | null },
  ctx: { enabled: boolean; focused: boolean; shown: boolean; notified: boolean },
): NotifyKind | null {
  if (!ctx.enabled || ctx.notified || c.source !== "hook") return null;
  if (c.next === "blocked") return ctx.shown && ctx.focused ? null : "blocked";
  if (c.next === "yourTurn") return ctx.focused ? null : "yourTurn";
  return null;
}
