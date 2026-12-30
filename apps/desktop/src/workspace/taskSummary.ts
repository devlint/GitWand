import type { AgentType, TerminalTab } from "../composables/useTerminalSessions";
import type { Task } from "./useTasks";

export type { AgentType } from "../composables/useTerminalSessions";

export interface SessionSummary {
  /** Number of tabs whose session is still running. */
  live: number;
  /** At least one tab has output the user has not seen. */
  unread: boolean;
  /** Each agent running in the task (alive tabs), once, in tab order. */
  agents: AgentType[];
  /** The most urgent status among the live tabs; null when none says anything. */
  status: "blocked" | "yourTurn" | "working" | "idle" | null;
  /** When the deciding tab entered that status. */
  since: number | null;
  /** The deciding tab: the one a click on the row should bring up. */
  tabId: number | null;
}

const RANK = { blocked: 3, yourTurn: 2, working: 1, idle: 0 } as const;

/** What a task row shows about the task's terminal tabs. */
export function summarizeSessions(tabs: readonly TerminalTab[]): SessionSummary {
  let live = 0;
  let unread = false;
  const agents: AgentType[] = [];
  let status: SessionSummary["status"] = null;
  let since: number | null = null;
  let tabId: number | null = null;
  for (const t of tabs) {
    if (t.hasUnread) unread = true;
    if (!t.alive) continue;
    live++;
    if (Object.prototype.hasOwnProperty.call(RANK, t.status)) {
      const rank = RANK[t.status as keyof typeof RANK];
      if (status === null || rank > RANK[status] || (rank === RANK[status] && t.statusSince < (since as number))) {
        status = t.status as keyof typeof RANK;
        since = t.statusSince;
        tabId = t.id;
      }
    }
    // A run tab's agent is the one it runs, not its type.
    const agent = t.type === "run" ? t.agentSeen : t.type === "shell" || t.type === "setup" ? null : t.type;
    if (agent && !agents.includes(agent)) agents.push(agent);
  }
  return { live, unread, agents, status, since, tabId };
}

/**
 * One repository group's tasks, waiting ones first when `on`: blocked, then
 * your turn, oldest first in each; the rest keep their order. Off: unchanged.
 */
export function orderWaitingFirst(
  tasks: readonly Task[],
  summaries: Record<string, SessionSummary>,
  on: boolean,
): Task[] {
  if (!on) return [...tasks];
  const pick = (status: "blocked" | "yourTurn") =>
    tasks
      .filter((t) => summaries[t.path]?.status === status)
      .sort((a, b) => (summaries[a.path].since ?? 0) - (summaries[b.path].since ?? 0));
  const first = [...pick("blocked"), ...pick("yourTurn")];
  const rest = tasks.filter((t) => !first.includes(t));
  return [...first, ...rest];
}

/** Whole minutes a task has waited. */
export function waitingMinutes(since: number, now: number): number {
  return Math.max(0, Math.floor((now - since) / 60_000));
}
