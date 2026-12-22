/** The launch form's rules, pure: what it starts with and why Start is refused. */
import type { WorkspaceKey } from "../locales/workspace/en";
import type { LoginKind, RunAgentId, RunAgentInfo, RunLevel } from "../utils/backend-runs";
import { agentCaps } from "./runAgents";
import type { RunOrigin, RunRecord } from "./runRecords";

/**
 * A click on a confirmation button within this long of it appearing is ignored: it is the second half of a
 * double click on the button that opened it, which lands on the same spot.
 */
export const CONFIRM_GUARD_MS = 400;

export const TURNS_MIN = 1;
export const TURNS_MAX = 200;
export const BUDGET_MIN = 0.01;
export const BUDGET_MAX = 100;

export interface RunFormState {
  agent: RunAgentId;
  prompt: string;
  level: RunLevel;
  /** What the field holds; a number input gives a number or "". */
  maxTurns: number | string;
  /** A subscription login has no dollar limit unless this is ticked; an API key always has one. */
  useBudget: boolean;
  maxBudgetUsd: number | string;
}

/** Rust's `MAX_PROMPT_BYTES` (`agent_runs.rs`): `run_start` refuses a longer prompt, counted in UTF-8 bytes. */
export const PROMPT_MAX_BYTES = 256 * 1024;
const encoder = new TextEncoder();
/** The prompt as Rust counts it: what is sent (trimmed), in bytes. */
export const promptBytes = (prompt: string): number => encoder.encode(prompt.trim()).length;

export type RunRefusal = "checking" | "notInstalled" | "notSupported" | "emptyPrompt" | "tooLong" | "badTurns" | "badSteps" | "badBudget" | "platformRefused";

/** What an Action fills the form with; everything stays editable. */
export interface ActionPreset {
  /** The Action's catalog key: a run it starts records it. */
  key: string;
  /** The expanded instruction. */
  prompt: string;
  /** null: the form's default. */
  agent: RunAgentId | null;
  /** null: "write" (the run default). */
  level: RunLevel | null;
  maxTurns: number | null;
  maxBudgetUsd: number | null;
  source: "repository" | "personal" | "builtin";
  /** Shown in the title. */
  name: string;
  /** Repository: "<name>.md". */
  fileName: string | null;
}

export function formDefaults(
  settings: { runMaxTurns: number; runMaxBudgetUsd: number },
  info: Pick<RunAgentInfo, "login"> | null,
  resumeOf?: RunRecord | null,
  agent?: RunAgentId,
  preset?: ActionPreset | null,
): RunFormState {
  const a: RunAgentId = agent ?? resumeOf?.agent ?? preset?.agent ?? "claude";
  const login: LoginKind | null = info ? info.login : null;
  const budget = resumeOf?.maxBudgetUsd ?? preset?.maxBudgetUsd ?? null;
  return {
    agent: a,
    prompt: preset?.prompt ?? "",
    level: resumeOf?.level ?? preset?.level ?? "write",
    maxTurns: resumeOf?.maxTurns ?? preset?.maxTurns ?? settings.runMaxTurns,
    // Subscription: no dollar limit, unless the run being continued (or the Action) had one.
    // An agent without a dollar limit (Codex, OpenCode) never has one.
    useBudget: !agentCaps(a).dollar ? false : login === "subscription" ? budget !== null : true,
    maxBudgetUsd: budget ?? settings.runMaxBudgetUsd,
  };
}

/** A repository instruction only suggests its level: starting it at write always asks. */
export function needsWriteConfirm(form: RunFormState, preset: ActionPreset | null | undefined): boolean {
  return preset?.source === "repository" && form.level === "write";
}

function inRange(v: number | string, min: number, max: number, whole: boolean): v is number {
  if (typeof v === "string" && v.trim() === "") return false;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max && (!whole || Number.isInteger(n));
}

/** The first reason Start is refused, or null. `info` null: still being read. */
export function formRefusal(form: RunFormState, info: RunAgentInfo | null): RunRefusal | null {
  if (info === null) return "checking";
  if (form.agent === "codex" && info.platformRefused) return "platformRefused";
  if (!info.installed) return "notInstalled";
  if (!info.supported) return "notSupported";
  if (form.prompt.trim() === "") return "emptyPrompt";
  if (promptBytes(form.prompt) > PROMPT_MAX_BYTES) return "tooLong";
  if (!inRange(form.maxTurns, TURNS_MIN, TURNS_MAX, true)) return agentCaps(form.agent).limitWord === "steps" ? "badSteps" : "badTurns";
  if (agentCaps(form.agent).dollar && form.useBudget && !inRange(form.maxBudgetUsd, BUDGET_MIN, BUDGET_MAX, false)) return "badBudget";
  return null;
}

const REFUSAL_KEY: Record<Exclude<RunRefusal, "notSupported">, WorkspaceKey> = {
  checking: "run.checking",
  notInstalled: "run.notInstalled",
  emptyPrompt: "run.emptyPrompt",
  tooLong: "action.promptTooLong",
  badTurns: "run.badTurns",
  badSteps: "run.badSteps",
  badBudget: "run.badBudget",
  platformRefused: "run.platformRefusedCodex",
};
const NOT_SUPPORTED_KEY: Record<RunAgentId, WorkspaceKey> = {
  claude: "run.notSupported",
  codex: "run.notSupportedCodex",
  vibe: "run.notSupportedVibe",
  opencode: "run.notSupportedOpencode",
};

/** A refusal's sentence: the agent's name fills the shared ones, each agent has its own "update" sentence. */
export function runRefusalText(
  r: RunRefusal,
  agent: RunAgentId,
  agentName: string,
  t: (key: WorkspaceKey, ...args: Array<string | number>) => string,
): string {
  if (r === "notSupported") return t(NOT_SUPPORTED_KEY[agent]);
  if (r === "checking" || r === "notInstalled") return t(REFUSAL_KEY[r], agentName);
  return t(REFUSAL_KEY[r]);
}

/** The agent an Action's preset runs: its own, else Claude Code. */
export const presetAgent = (preset: ActionPreset): RunAgentId => preset.agent ?? "claude";

/** A start with no form shown (a personal Action, a Bot): the form's defaults for the preset and the agent's login, and why it cannot start. */
export function directForm(
  settings: { runMaxTurns: number; runMaxBudgetUsd: number },
  info: RunAgentInfo,
  preset: ActionPreset,
): { form: RunFormState; refusal: RunRefusal | null } {
  const form = formDefaults(settings, info, null, presetAgent(preset), preset);
  return { form, refusal: formRefusal(form, info) };
}

export interface RunStartRequest {
  agent: RunAgentId;
  prompt: string;
  level: RunLevel;
  maxTurns: number;
  maxBudgetUsd: number | null;
  resumeOf: RunRecord | null;
  /** Set by a direct start (an Action, a Bot); the run form leaves it to its caller. */
  origin?: RunOrigin | null;
}

/** The request for a valid form (`formRefusal` null). */
export function formRequest(form: RunFormState, resumeOf: RunRecord | null): RunStartRequest {
  return {
    agent: form.agent,
    prompt: form.prompt.trim(),
    level: form.level,
    maxTurns: Number(form.maxTurns),
    maxBudgetUsd: agentCaps(form.agent).dollar && form.useBudget ? Math.round(Number(form.maxBudgetUsd) * 100) / 100 : null,
    resumeOf,
  };
}
