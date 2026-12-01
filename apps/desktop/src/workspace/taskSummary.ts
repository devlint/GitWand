import type { TerminalTab, TerminalTabType } from "../composables/useTerminalSessions";

export type AgentType = Exclude<TerminalTabType, "shell" | "setup">;

export interface SessionSummary {
  /** Number of tabs whose session is still running. */
  live: number;
  /** At least one tab has output the user has not seen. */
  unread: boolean;
  /** Each agent running in the task (alive tabs), once, in tab order. */
  agents: AgentType[];
}

/** What a task row shows about the task's terminal tabs. */
export function summarizeSessions(tabs: readonly TerminalTab[]): SessionSummary {
  let live = 0;
  let unread = false;
  const agents: AgentType[] = [];
  for (const t of tabs) {
    if (t.hasUnread) unread = true;
    if (!t.alive) continue;
    live++;
    if (t.type !== "shell" && t.type !== "setup" && !agents.includes(t.type)) agents.push(t.type);
  }
  return { live, unread, agents };
}
