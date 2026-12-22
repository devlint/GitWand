/**
 * What the Run view says, pure: sentences and numbers from a run's state.
 * Usage rule (maintainer, 2026-12-18): with a subscription login the end
 * summary gives tokens and the share of the subscription window, never a
 * dollar figure; with an API key it gives the cost.
 */
import { tw, twCount } from "../utils/workspaceStrings";
import type { WorkspaceKey } from "../locales/workspace/en";
import type { RunAgentId } from "../utils/backend-runs";
import type { RunOutcome } from "./runReaders/types";
import type { RunState, RunStep } from "./runState";
import { agentCaps } from "./runAgents";
import type { RunOrigin } from "./runRecords";

type Words = Readonly<Record<string, WorkspaceKey>>;

/** The error ends an agent writes when its run was stopped (GitWand's Stop): they read "you stopped it". */
const STOPPED_END: Record<RunAgentId, (subtype: string) => boolean> = {
  claude: () => false,
  codex: () => false,
  // Vibe's `aborted`: the run stops as it does on SIGTERM.
  vibe: (s) => s === "aborted",
  // OpenCode's "interrupted" or "interrupted:<reason>".
  opencode: (s) => s === "interrupted" || s.startsWith("interrupted:"),
};

/** An agent's own limits that end a run in error: "Stopped: <words>". */
const LIMIT_WORDS: Record<RunAgentId, Words> = {
  claude: {},
  codex: {},
  vibe: {
    token_limit: "run.vibeStop.token_limit",
    deadline: "run.vibeStop.deadline",
    terminated: "run.vibeStop.terminated",
    length: "run.vibeStop.length",
    refusal: "run.vibeStop.refusal",
  },
  opencode: {},
};

/** An agent's error codes put in words: "Ended with an error: <words>" (the code itself otherwise). */
const ERROR_WORDS: Record<RunAgentId, Words> = {
  claude: {},
  codex: {},
  vibe: {
    usage_error: "run.vibeError.usage_error",
    config_error: "run.vibeError.config_error",
    infrastructure_failure: "run.vibeError.infrastructure_failure",
  },
  opencode: {},
};

function wordsFor(words: Words, subtype: string): WorkspaceKey | null {
  return Object.prototype.hasOwnProperty.call(words, subtype) ? words[subtype] : null;
}

type End = Extract<RunStep, { kind: "end" }>;

export type StepIcon = "user" | "assistant" | "tool" | "file" | "denied" | "end" | "info" | "unknown";

export function stepIcon(step: RunStep): StepIcon {
  switch (step.kind) {
    case "message":
      return step.role === "user" ? "user" : "assistant";
    case "tool":
      return "tool";
    case "file":
      return "file";
    case "denied":
      return "denied";
    case "end":
      return "end";
    case "notice":
      return "info";
    case "unknown":
      return "unknown";
  }
}

export function dollars(n: number): string {
  return "$" + n.toFixed(2);
}

/** "1 min 5 s", "5 s", "1 h 2 min"; under a second, "0 s". */
export function durationText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return tw("run.durH", h) + " " + tw("run.durMin", m);
  if (m > 0) return tw("run.durMin", m) + " " + tw("run.durS", s);
  return tw("run.durS", s);
}

/** The sentence an end block opens with. */
export function endSentence(end: End, state: Pick<RunState, "maxTurns" | "maxBudgetUsd"> & { agent?: RunState["agent"] }): string {
  switch (end.outcome) {
    case "done":
      // Found idle after a reconnect: how the turn really ended went with the old stream.
      if (end.subtype === "gitwand/idle") return tw("run.endIdle");
      return end.turns === null ? tw("run.endDone") : twCount(end.turns, "run.endDoneOne", "run.endDoneOther");
    case "limit-turns":
      return tw("run.endLimitTurns", state.maxTurns);
    case "limit-steps":
      return tw("run.endLimitSteps", state.maxTurns);
    case "limit-budget":
      return tw("run.endLimitBudget", state.maxBudgetUsd === null ? "$" : dollars(state.maxBudgetUsd));
    case "error":
      // A Codex turn whose process ended with no result (the synthetic end of `turnExit`).
      if (end.subtype === "turn-exit") return tw("run.endTurnExit");
      const agent = state.agent ?? "claude";
      if (STOPPED_END[agent](end.subtype)) return tw("run.exitStopped");
      const limit = wordsFor(LIMIT_WORDS[agent], end.subtype);
      if (limit) return tw("run.endVibeLimit", tw(limit));
      const error = wordsFor(ERROR_WORDS[agent], end.subtype);
      return tw("run.endError", error ? tw(error) : end.subtype || "error");
  }
}

/** The head's limits chip: "30 turns · no dollar limit" / "30 turns · $2.00" / Codex: "30 steps". */
export function limitText(state: Pick<RunState, "maxTurns" | "maxBudgetUsd"> & { agent?: RunState["agent"] }): string {
  const caps = agentCaps(state.agent ?? "claude");
  if (caps.limitWord === "steps") return twCount(state.maxTurns, "run.stepsOne", "run.stepsOther");
  const turns = twCount(state.maxTurns, "run.turnsOne", "run.turnsOther");
  if (!caps.dollar) return turns;
  return turns + " · " + (state.maxBudgetUsd === null ? tw("run.limitNoDollar") : dollars(state.maxBudgetUsd));
}

function compactTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) {
    const k = n / 1000;
    return (k >= 100 ? Math.round(k) : Math.round(k * 10) / 10) + "k";
  }
  return Math.round(n / 100_000) / 10 + "M";
}

function windowName(window: string | null): string {
  if (window === "five_hour") return tw("run.window5h");
  if (window === "seven_day") return tw("run.window7d");
  return tw("run.windowOther", (window ?? "").replace(/_/g, " "));
}

/**
 * Usage for an end block. `apiKeySource` "none": a subscription login, so
 * tokens and the window share, never a dollar figure. Another source: an API
 * key, so the cost. Unknown (null): tokens only. Tokens are all four counters
 * (input, output, cache read, cache write): what the run moved through the model.
 * Null when there is nothing to say.
 */
export function usageText(
  end: Pick<End, "tokens" | "costUsd">,
  apiKeySource: string | null,
  rateLimit: { window: string | null; utilization: number | null } | null,
  agent?: RunState["agent"],
): string | null {
  if (agent && agentCaps(agent).usageEstimated) {
    if (!end.tokens) return null;
    const t = end.tokens;
    const parts = [tw("run.usageTokens", compactTokens(t.input + t.output + t.cacheRead + t.cacheWrite))];
    if (end.costUsd !== null && end.costUsd > 0) parts.push(tw("run.usageEstimatedOpencode", dollars(end.costUsd)));
    return parts.join(" · ");
  }
  if (apiKeySource !== null && apiKeySource !== "none") {
    return end.costUsd === null ? null : dollars(end.costUsd);
  }
  if (!end.tokens) return null;
  const t = end.tokens;
  const parts = [tw("run.usageTokens", compactTokens(t.input + t.output + t.cacheRead + t.cacheWrite))];
  if (apiKeySource === "none" && rateLimit && rateLimit.utilization !== null) {
    parts.push(tw("run.usageShare", Math.round(rateLimit.utilization * 100), windowName(rateLimit.window)));
  }
  return parts.join(" · ");
}

export function deniedText(n: number): string {
  return twCount(n, "run.deniedCountOne", "run.deniedCountOther");
}

/** How a run's end reads after "This run has ended: ". */
export function exitText(outcome: RunOutcome | "stopped" | "crashed" | "ended" | "gitwand-closed" | null): string {
  switch (outcome) {
    case "stopped":
      return tw("run.exitStopped");
    case "crashed":
      return tw("run.exitCrashed");
    case "done":
      return tw("run.exitDone");
    case "limit-turns":
      return tw("run.exitLimitTurns");
    case "limit-steps":
      return tw("run.exitLimitSteps");
    case "limit-budget":
      return tw("run.exitLimitBudget");
    case "error":
      return tw("run.exitError");
    case "gitwand-closed":
      return tw("run.exitClosed");
    default:
      return tw("run.exitEnded");
  }
}

/** The line under a run's header saying what started it; null for a run a person started by hand. */
export function originLine(origin: RunOrigin | null): string | null {
  if (!origin) return null;
  if (origin.kind === "bot") return tw("run.originBot", origin.botName, tw("bot.reason.ciFailed", String(origin.prNumber)));
  return tw("run.originAction", origin.name);
}
