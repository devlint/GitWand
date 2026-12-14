import type { AgentType, TerminalTab } from "../composables/useTerminalSessions";
import type { SessionSummary } from "./taskSummary";
import type { TaskStat } from "./taskStats";

/** The agent a tab runs: the one seen, else its type when it is an agent tab; null for shell / setup. */
export function tabAgent(tab: Pick<TerminalTab, "type" | "agentSeen"> | null | undefined): AgentType | null {
  if (!tab) return null;
  if (tab.agentSeen) return tab.agentSeen;
  return tab.type === "shell" || tab.type === "setup" ? null : tab.type;
}

/**
 * The header's agent: the active tab's (alive) agent; else the summary's deciding
 * tab's (summary.tabId); else the summary's first live agent; else null.
 * Only a live tab counts: a task whose agents have all exited shows no tile.
 */
export function headerAgent(tabs: readonly TerminalTab[], activeId: number | null, summary: SessionSummary): AgentType | null {
  const active = activeId === null ? undefined : tabs.find((t) => t.id === activeId);
  const fromActive = active?.alive ? tabAgent(active) : null;
  if (fromActive) return fromActive;
  const deciding = summary.tabId === null ? undefined : tabs.find((t) => t.id === summary.tabId);
  const fromDeciding = deciding?.alive ? tabAgent(deciding) : null;
  return fromDeciding ?? summary.agents[0] ?? null;
}

/** `var(--ws-agent-<agent>)`, or `var(--ws-agent-shell)` for null. */
export function agentLineVar(agent: AgentType | null): string {
  return `var(--ws-agent-${agent ?? "shell"})`;
}

/** Files' changed-file count for the counter: known, not truncated, above 0; else null. */
export function modeCount(stat: TaskStat | null | undefined): number | null {
  return stat && !stat.truncated && stat.files > 0 ? stat.files : null;
}
