import type { AgentStatus, StatusSource } from "../utils/agentStatus";
import type { TrayTask } from "../utils/backend-agent";
import { taskTitle } from "./taskLabel";
import type { SessionSummary } from "./taskSummary";
import type { TaskGroup } from "./useTasks";

const TRAY_RANK: Record<TrayTask["section"], number> = { blocked: 0, yourTurn: 1, working: 2 };

/**
 * Pure. What the tray lists: each task that waits or works, once (a worktree
 * listed under two repositories takes its first group's name), blocked, then
 * your turn, then working, oldest first in each. The label is "‹task› ·
 * ‹repository› · ‹agent›", the agent being the one in the deciding tab.
 */
export function trayTasks(
  groups: TaskGroup[],
  summaries: Record<string, SessionSummary>,
  agentName: (tabId: number, path: string) => string,
): TrayTask[] {
  const seen = new Set<string>();
  const rows: { task: TrayTask; since: number }[] = [];
  for (const g of groups) {
    for (const t of g.tasks) {
      if (seen.has(t.path)) continue;
      seen.add(t.path);
      const s = summaries[t.path];
      if (!s || s.tabId === null) continue;
      if (s.status !== "blocked" && s.status !== "yourTurn" && s.status !== "working") continue;
      rows.push({
        task: {
          taskPath: t.path,
          tabId: s.tabId,
          label: `${taskTitle(t)} · ${g.name} · ${agentName(s.tabId, t.path)}`,
          section: s.status,
        },
        since: s.since ?? 0,
      });
    }
  }
  rows.sort((a, b) => TRAY_RANK[a.task.section] - TRAY_RANK[b.task.section] || a.since - b.since);
  return rows.map((r) => r.task);
}

export type NotifyKind = "blocked" | "yourTurn";

/**
 * Pure. Whether a status change deserves an OS notification. Only hook-driven,
 * OSC 7501 and background-run changes count (a title or a process exit never notifies); a
 * waiting episode notifies once (`notified`); `blocked` is skipped only when
 * the task is on screen in a focused window; `yourTurn` only when the window is not focused.
 * `prev` is part of the signature but the rule does not use it.
 */
export function notificationFor(
  c: { prev: AgentStatus; next: AgentStatus; source: StatusSource | null },
  ctx: { enabled: boolean; focused: boolean; shown: boolean; notified: boolean },
): NotifyKind | null {
  if (!ctx.enabled || ctx.notified || (c.source !== "hook" && c.source !== "osc" && c.source !== "run")) return null;
  if (c.next === "blocked") return ctx.shown && ctx.focused ? null : "blocked";
  if (c.next === "yourTurn") return ctx.focused ? null : "yourTurn";
  return null;
}

/**
 * Pure. Whether a status change makes an activity feed entry: a live change
 * into blocked or your turn, from a hook, an OSC 7501 record or a run's stream (a title is a
 * guess, a replay was seen before the reload), once per waiting episode
 * (`recorded`). Independent of the notifications switch, focus and the echo.
 */
export function agentEntryFor(
  c: { next: AgentStatus; source: StatusSource | null; replay?: boolean },
  ctx: { recorded: boolean },
): "blocked" | "your-turn" | null {
  if (c.replay || ctx.recorded || (c.source !== "hook" && c.source !== "osc" && c.source !== "run")) return null;
  if (c.next === "blocked") return "blocked";
  if (c.next === "yourTurn") return "your-turn";
  return null;
}
