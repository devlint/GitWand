import type { AgentType, SessionSummary } from "./taskSummary";

export interface SubtitleInput {
  repoName: string;
  summary: SessionSummary;
  /** The merged-PR hint shown on the row, if any. */
  mergedPr: number | null;
  agentName(a: AgentType): string;
  statusLabel(s: NonNullable<SessionSummary["status"]>): string;
  mergedLabel(n: number): string;
  /** Commits ahead of the ref Integration merges; left out when null, undefined or 0. */
  ahead?: number | null;
  /** Placed right after the repository. */
  aheadLabel?(n: number): string;
  /** Between two agents' names: the UI language's list separator (", " by default). */
  listSep?: string;
}

/** Parts joined with " · ": repo, ahead, agents (comma-joined), status, merged hint. Unknown parts are left out. */
export function taskSubtitle(i: SubtitleInput): string {
  const agents = i.summary.agents.map((a) => i.agentName(a)).filter(Boolean).join(i.listSep ?? ", ");
  const parts = [
    i.repoName,
    i.ahead && i.aheadLabel ? i.aheadLabel(i.ahead) : "",
    agents,
    i.summary.status === null ? "" : i.statusLabel(i.summary.status),
    i.mergedPr === null ? "" : i.mergedLabel(i.mergedPr),
  ];
  return parts.filter(Boolean).join(" · ");
}

/** The key of each status' label in the workspace dictionaries. */
export const STATUS_LABEL_KEY = {
  blocked: "row.needsAnswer",
  yourTurn: "row.yourTurn",
  working: "row.working",
  idle: "row.idle",
} as const;

export interface RowSubtitleInput {
  summary: SessionSummary;
  agentName(a: AgentType): string;
  statusLabel(s: NonNullable<SessionSummary["status"]>): string;
  /** The waited minutes, already worded; read only for a blocked / your-turn task. */
  waited: string;
  listSep?: string;
}

/** A row's line 2 after its branch: agents, status, waited minutes (blocked / your turn only), " · "-joined; "" when nothing. */
export function rowSubtitle(i: RowSubtitleInput): string {
  const { status } = i.summary;
  const agents = i.summary.agents.map((a) => i.agentName(a)).filter(Boolean).join(i.listSep ?? ", ");
  const parts = [
    agents,
    status === null ? "" : i.statusLabel(status),
    status === "blocked" || status === "yourTurn" ? i.waited : "",
  ];
  return parts.filter(Boolean).join(" · ");
}
