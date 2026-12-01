import type { TerminalTab, TerminalTabType } from "../composables/useTerminalSessions";

export type AgentType = Exclude<TerminalTabType, "shell" | "setup">;

export interface SessionSummary {
  /** Number of tabs whose session is still running. */
  live: number;
  /** At least one tab has output the user has not seen. */
  unread: boolean;
  /** Type of the first running agent tab, if any. */
  agent: AgentType | null;
}

/** What a task row shows about the task's terminal tabs. */
export function summarizeSessions(tabs: readonly TerminalTab[]): SessionSummary {
  let live = 0;
  let unread = false;
  let agent: AgentType | null = null;
  for (const t of tabs) {
    if (t.hasUnread) unread = true;
    if (!t.alive) continue;
    live++;
    if (agent === null && t.type !== "shell" && t.type !== "setup") agent = t.type;
  }
  return { live, unread, agent };
}
