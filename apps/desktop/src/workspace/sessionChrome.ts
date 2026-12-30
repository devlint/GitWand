import type { AgentType, TerminalTab } from "../composables/useTerminalSessions";
import { showControls } from "../utils/agentPermissions";
import type { SessionSummary } from "./taskSummary";
import type { TaskStat } from "./taskStats";

/** The agent a tab runs: the one seen, else its type when it is an agent tab; null for shell / setup. */
export function tabAgent(tab: Pick<TerminalTab, "type" | "agentSeen"> | null | undefined): AgentType | null {
  if (!tab) return null;
  if (tab.agentSeen) return tab.agentSeen;
  return tab.type === "shell" || tab.type === "setup" || tab.type === "run" ? null : tab.type;
}

/** A live agent-type tab's type (the agent it was opened as; a run's agent is the one it runs); null for shell / setup or an exited tab. */
function liveAgentType(tab: TerminalTab | undefined): AgentType | null {
  if (!tab?.alive || tab.type === "shell" || tab.type === "setup") return null;
  return tab.type === "run" ? tab.agentSeen : tab.type;
}

/**
 * The header's agent: the active tab's, when it is a live agent-type tab; else
 * the summary's deciding tab's (summary.tabId), on the same terms; else the
 * summary's first live agent; else null.
 *
 * Only an agent-type tab counts, by its type, never a shell tab's sticky
 * `agentSeen`: the subtitle (`summarizeSessions`) names the live agent-type
 * tabs only, so every agent the tile shows is also named in the subtitle.
 * Only a live tab counts: a task whose agents have all exited shows no tile.
 * (The status bar's chip describes the active tab itself and keeps `tabAgent`.)
 */
export function headerAgent(tabs: readonly TerminalTab[], activeId: number | null, summary: SessionSummary): AgentType | null {
  const active = activeId === null ? undefined : tabs.find((t) => t.id === activeId);
  const fromActive = liveAgentType(active);
  if (fromActive) return fromActive;
  const deciding = summary.tabId === null ? undefined : tabs.find((t) => t.id === summary.tabId);
  return liveAgentType(deciding) ?? summary.agents[0] ?? null;
}

/** `var(--ws-agent-<agent>)`, or `var(--ws-agent-shell)` for null. */
export function agentLineVar(agent: AgentType | null): string {
  return `var(--ws-agent-${agent ?? "shell"})`;
}

/** Files' changed-file count for the counter: known, not truncated, above 0; else null. */
export function modeCount(stat: TaskStat | null | undefined): number | null {
  return stat && !stat.truncated && stat.files > 0 ? stat.files : null;
}

export interface StatusChips {
  /** The active tab's agent, its name, and its status in words ("" for idle / unknown). */
  agent: { type: AgentType; name: string; status: string; model?: string } | null;
  /** Restore points of the task (Task 7); null while unknown, off, failed or 0. */
  restorePoints: number | null;
}

/** What the status bar says about the active tab; null when no chip has anything to say (then no bar). */
export function statusChips(i: {
  tab: TerminalTab | null;
  agentName(a: AgentType): string;
  statusWord(s: "working" | "blocked" | "yourTurn" | "exited" | "stopped"): string;
  /** The model its agent reported, if any: shown while the agent lives. */
  model?: string | null;
  /** The user stopped it: said instead of "Exited". */
  stopped?: boolean;
  restorePoints?: number | null;
}): StatusChips | null {
  const type = tabAgent(i.tab);
  let agent: StatusChips["agent"] = null;
  if (i.tab && type) {
    const s = i.tab.status;
    const word = !i.tab.alive || s === "exited" ? (i.stopped ? "stopped" : "exited") : s === "working" || s === "blocked" || s === "yourTurn" ? s : null;
    agent = { type, name: i.agentName(type), status: word ? i.statusWord(word) : "" };
    if (i.model && i.tab.alive) agent.model = showControls(i.model);
  }
  const restorePoints = i.restorePoints ?? null;
  return agent || restorePoints !== null ? { agent, restorePoints } : null;
}
