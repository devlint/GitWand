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

const CAPS: Record<RunAgentId, AgentCaps> = {
  claude: { dollar: true, limitWord: "turns", canAsk: true, perTurn: false, hooksReportAsks: true, usageEstimated: false },
  codex: { dollar: false, limitWord: "steps", canAsk: false, perTurn: true, hooksReportAsks: false, usageEstimated: false },
  vibe: { dollar: true, limitWord: "turns", canAsk: false, perTurn: true, hooksReportAsks: false, usageEstimated: false },
  opencode: { dollar: false, limitWord: "turns", canAsk: true, perTurn: false, hooksReportAsks: false, usageEstimated: true },
};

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
 * (what the run pays with). An agent with a dollar limit has one, the others
 * none (they never show the row); the test checks it against the caps table.
 */
export const SUBSCRIPTION_KEY: Record<RunAgentId, WorkspaceKey | null> = {
  claude: "run.noDollarLimit",
  codex: null,
  vibe: "run.noDollarLimitVibe",
  opencode: null,
};
