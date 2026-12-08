import type { AgentType, SessionSummary } from "./taskSummary";

export interface SubtitleInput {
  repoName: string;
  summary: SessionSummary;
  /** The merged-PR hint shown on the row, if any. */
  mergedPr: number | null;
  agentName(a: AgentType): string;
  statusLabel(s: NonNullable<SessionSummary["status"]>): string;
  mergedLabel(n: number): string;
  /** Between two agents' names: the UI language's list separator (", " by default). */
  listSep?: string;
}

/** Parts joined with " · ": repo, agents (comma-joined), status, merged hint. Unknown parts are left out. */
export function taskSubtitle(i: SubtitleInput): string {
  const agents = i.summary.agents.map((a) => i.agentName(a)).filter(Boolean).join(i.listSep ?? ", ");
  const parts = [
    i.repoName,
    agents,
    i.summary.status === null ? "" : i.statusLabel(i.summary.status),
    i.mergedPr === null ? "" : i.mergedLabel(i.mergedPr),
  ];
  return parts.filter(Boolean).join(" · ");
}
