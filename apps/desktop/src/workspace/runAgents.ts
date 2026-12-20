/**
 * What differs between the agents a background run can use, in one pure table
 * (Decision S1), so no file tests `agent === "codex"`.
 */
import type { WorkspaceKey } from "../locales/workspace/en";
import type { RunAgentId } from "../utils/backend-runs";

/** The form's order. */
export const RUN_AGENTS: readonly RunAgentId[] = ["claude", "codex", "vibe", "opencode"];

export interface AgentCaps {
  /** The agent takes a dollar limit. */
  dollar: boolean;
  /** What the form's limit counts. */
  limitWord: "turns" | "steps";
  /** The agent can ask for a permission (a card answers it). */
  canAsk: boolean;
  /** A follow-up starts a new process per turn (the run is between processes at your turn). */
  perTurn: boolean;
  /** The agent's own hooks report its permission asks to GitWand (Claude Code's PermissionRequest). */
  hooksReportAsks: boolean;
  /** The usage is the agent's estimate, per session (cumulative over follow-ups), not a bill. */
  usageEstimated: boolean;
}

const CAPS = {
  claude: { dollar: true, limitWord: "turns", canAsk: true, perTurn: false, hooksReportAsks: true, usageEstimated: false },
  codex: { dollar: false, limitWord: "steps", canAsk: false, perTurn: true, hooksReportAsks: false, usageEstimated: false },
  vibe: { dollar: true, limitWord: "turns", canAsk: false, perTurn: true, hooksReportAsks: false, usageEstimated: false },
  opencode: { dollar: false, limitWord: "turns", canAsk: true, perTurn: false, hooksReportAsks: false, usageEstimated: true },
} as const satisfies Record<RunAgentId, AgentCaps>;

/** The agents that take a dollar limit, read from the table. */
export type DollarAgent = { [K in RunAgentId]: (typeof CAPS)[K]["dollar"] extends true ? K : never }[RunAgentId];

export function isDollarAgent(agent: RunAgentId): agent is DollarAgent {
  return CAPS[agent].dollar;
}

export function agentCaps(agent: RunAgentId): AgentCaps {
  return CAPS[agent];
}

export function isRunAgent(x: unknown): x is RunAgentId {
  return typeof x === "string" && (RUN_AGENTS as readonly string[]).includes(x);
}

/** The sentence under each level choice, by agent (what "write" and "read only" mean for that agent). */
export const LEVEL_HINT_KEY = {
  claude: { write: "run.levelWriteHint", read: "run.levelReadHint" },
  codex: { write: "run.levelWriteHintCodex", read: "run.levelReadHintCodex" },
  vibe: { write: "run.levelWriteHintVibe", read: "run.levelReadHintVibe" },
  opencode: { write: "run.levelWriteHintOpencode", read: "run.levelReadHintOpencode" },
} as const satisfies Record<RunAgentId, { write: WorkspaceKey; read: WorkspaceKey }>;

/**
 * The sentence a subscription login shows instead of a dollar limit, by agent
 * (what the run pays with). Keyed by the dollar agents, so one added to CAPS
 * does not compile without its sentence; the others never show the row.
 */
export const SUBSCRIPTION_KEY: Record<DollarAgent, WorkspaceKey> = {
  claude: "run.noDollarLimit",
  vibe: "run.noDollarLimitVibe",
};

export function subscriptionKey(agent: RunAgentId): WorkspaceKey | null {
  return isDollarAgent(agent) ? SUBSCRIPTION_KEY[agent] : null;
}
