/**
 * What a background run shows: the steps built from the reader's items, the
 * facts of its start, its last end, and how it ended. Pure; the store
 * (`useRuns.ts`) owns the reactive copy and feeds it.
 */
import type { RunReading } from "../utils/agentStatus";
import { isUnderPath } from "../utils/paths";
import type { RunAgentId, RunLevel } from "../utils/backend-runs";
import type { RunItem, RunOutcome, Tokens } from "./runReaders/types";

/** The view keeps this many steps; the oldest go first, with one "cut" notice at the head. */
export const STEP_CAP = 3000;

export type NoticeCode = "stderr" | "stderr-cut" | "truncated" | "cut" | "mode" | "extraDirs" | "unbudgetedApiKey" | "crashed" | "agentError" | "serverStart" | "sessionGone" | "retry";

export type RunStep =
  | { kind: "message"; id: string; role: "assistant" | "user"; text: string }
  | {
      kind: "tool";
      id: string;
      name: string;
      summary: string;
      path: string | null;
      /** `interrupted`: still running when its turn or its process ended (a limit, a stop). */
      status: "running" | "done" | "failed" | "denied" | "interrupted";
      output: string;
      outputTruncated: boolean;
    }
  | { kind: "file"; id: string; path: string; rel: string | null; change: "add" | "modify" | "delete" } // rel null: outside the task
  | { kind: "denied"; id: string; tool: string; reason: string }
  | {
      kind: "end";
      id: string;
      outcome: RunOutcome;
      /** The agent's own word for how it ended (`success`, `error_max_turns`…). */
      subtype: string;
      text: string;
      turns: number | null;
      durationMs: number | null;
      costUsd: number | null;
      denials: number;
      tokens: Tokens | null;
    }
  | { kind: "notice"; id: string; code: NoticeCode; text: string }
  | { kind: "unknown"; id: string; type: string | null; raw: string };

export interface RunState {
  agent: RunAgentId;
  taskPath: string;
  level: RunLevel;
  maxTurns: number;
  maxBudgetUsd: number | null;
  /** Capped at `STEP_CAP`. */
  steps: RunStep[];
  sessionId: string | null;
  model: string | null;
  apiKeySource: string | null;
  cwd: string | null;
  rateLimit: { window: string | null; utilization: number | null } | null;
  lastEnd: Extract<RunStep, { kind: "end" }> | null;
  /** The last usage figure read (OpenCode's is cumulative for the session, so it outlives a turn). */
  lastUsage: { costUsd: number | null; tokens: Tokens | null } | null;
  stopRequested: boolean;
  /** Next step number: ids of the steps the stream gives none. */
  seq: number;
  /** False for an adopted Codex run: its stream does not carry the level. */
  levelKnown: boolean;
  /** `turn.started` lines read so far: the reader's per-process id prefix (Codex). */
  turn: number;
  /** A turn started and has not ended (Codex runs one process per turn). */
  turnOpen: boolean;
  /**
   * What the last end took from the usage read before it, not from its own line: a usage read after
   * it, in the same turn, fills those figures (OpenCode's usage comes after the step limit's end).
   * Null once the next turn starts.
   */
  endTakesUsage: { costUsd: boolean; tokens: boolean } | null;
}

export function newRunState(o: Pick<RunState, "agent" | "taskPath" | "level" | "maxTurns" | "maxBudgetUsd">): RunState {
  return {
    ...o,
    steps: [],
    sessionId: null,
    model: null,
    apiKeySource: null,
    cwd: null,
    rateLimit: null,
    lastEnd: null,
    lastUsage: null,
    stopRequested: false,
    seq: 0,
    levelKnown: true,
    turn: 0,
    turnOpen: false,
    endTakesUsage: null,
  };
}

/** The permission mode a run of this level asks for (`claude_run_args`). */
const EXPECTED_MODE: Record<RunLevel, string> = { write: "acceptEdits", read: "default" };

function push(state: RunState, step: RunStep): void {
  state.steps.push(step);
  if (state.steps.length <= STEP_CAP) return;
  // The oldest go first; one "cut" notice stays at the head.
  const rest = state.steps[0].kind === "notice" && state.steps[0].code === "cut" ? state.steps.slice(1) : state.steps;
  const kept = rest.slice(rest.length - (STEP_CAP - 1));
  state.steps = [{ kind: "notice", id: "cut:head", code: "cut", text: "" }, ...kept];
}

function notice(state: RunState, code: NoticeCode, text: string, once = false): void {
  if (once && state.steps.some((s) => s.kind === "notice" && s.code === code)) return;
  push(state, { kind: "notice", id: `notice:${state.seq++}`, code, text });
}

/** Steps still running when their turn or process ended: they will not finish. */
export function interruptOpenTools(state: RunState): void {
  for (const s of state.steps) if (s.kind === "tool" && s.status === "running") s.status = "interrupted";
}

const isAbsolute = (p: string) => /^(?:[\\/]|[A-Za-z]:[\\/])/.test(p);

/**
 * A path as the agent wrote it, made absolute: a relative one (Vibe reports the path as the model
 * wrote it) is resolved against `root`, `.` and `..` segments folded. An absolute path is left alone.
 */
function absolutePath(path: string, root: string): string {
  if (isAbsolute(path)) return path;
  const sep = root.includes("\\") && !root.includes("/") ? "\\" : "/";
  const lead = /^(?:[A-Za-z]:)?[\\/]?/.exec(root)?.[0] ?? "";
  const parts = root.slice(lead.length).split(/[\\/]+/).filter(Boolean);
  for (const seg of path.split(/[\\/]+/)) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") parts.pop();
    else parts.push(seg);
  }
  return lead + parts.join(sep);
}

function relativeTo(path: string, root: string): string | null {
  if (!isUnderPath(path, root)) return null;
  const rel = path.slice(root.replace(/[\\/]+$/, "").length).replace(/^[\\/]+/, "");
  return rel === "" ? null : rel;
}

function toolStep(state: RunState, id: string): Extract<RunStep, { kind: "tool" }> | undefined {
  for (let i = state.steps.length - 1; i >= 0; i--) {
    const s = state.steps[i];
    if (s.kind === "tool" && s.id === id) return s;
  }
  return undefined;
}

/**
 * Applies the reader's items to `state` (mutates it) and returns the status
 * reading to commit, if any. Every turn of a run begins with an init: its
 * notices are added once.
 */
export function applyItems(state: RunState, items: RunItem[]): RunReading | null {
  let reading: RunReading | null = null;
  const raise = (r: RunReading) => {
    const rank: Record<RunReading, number> = { activity: 0, toolCall: 1, toolDone: 2, end: 3 };
    if (reading === null || rank[r] > rank[reading]) reading = r;
  };
  const onlyTools = items.length > 0 && items.every((i) => i.op === "tool");

  for (const item of items) {
    switch (item.op) {
      case "start": {
        state.sessionId = item.sessionId ?? state.sessionId;
        state.model = item.model ?? state.model;
        state.apiKeySource = item.apiKeySource ?? state.apiKeySource;
        state.cwd = item.cwd ?? state.cwd;
        if (item.permissionMode !== null && item.permissionMode !== EXPECTED_MODE[state.level]) {
          notice(state, "mode", item.permissionMode, true);
        }
        if (item.additionalDirs.length > 0) notice(state, "extraDirs", item.additionalDirs.join(", "), true);
        if (item.apiKeySource !== null && item.apiKeySource !== "none" && state.maxBudgetUsd === null) {
          notice(state, "unbudgetedApiKey", item.apiKeySource, true);
        }
        raise("activity");
        break;
      }
      case "message":
        push(state, { kind: "message", id: item.id, role: item.role, text: item.text });
        raise("activity");
        break;
      case "turnStart":
        state.turn++;
        state.turnOpen = true;
        state.endTakesUsage = null;
        raise("activity");
        break;
      case "tool": {
        // Codex repeats an item's id (started, updated, completed): one step, updated.
        const existing = toolStep(state, item.toolId);
        if (existing) {
          // An update that does not know the name (OpenCode's `tool.called`) keeps the one it has.
          if (item.name !== "") existing.name = item.name;
          existing.summary = item.summary;
          existing.path = item.path;
          raise("activity");
          break;
        }
        push(state, {
          kind: "tool",
          id: item.toolId,
          name: item.name || "tool",
          summary: item.summary,
          path: item.path,
          status: "running",
          output: "",
          outputTruncated: false,
        });
        raise(onlyTools ? "toolCall" : "activity");
        break;
      }
      case "fileChange": {
        const root = state.cwd ?? state.taskPath;
        const path = absolutePath(item.path, root);
        push(state, {
          kind: "file",
          id: `file:${state.seq++}`,
          path,
          rel: relativeTo(path, root),
          change: item.change,
        });
        raise("toolDone");
        break;
      }
      case "toolResult": {
        const step = toolStep(state, item.toolId);
        if (step) {
          // A denied tool is answered by an error result: it stays denied.
          if (step.status !== "denied") step.status = item.ok ? "done" : "failed";
          step.output = item.output;
          step.outputTruncated = item.outputTruncated;
        }
        if (item.file) {
          const root = state.cwd ?? state.taskPath;
          const path = absolutePath(item.file.path, root);
          push(state, {
            kind: "file",
            id: `file:${state.seq++}`,
            path,
            rel: relativeTo(path, root),
            change: item.file.change,
          });
        }
        raise("toolDone");
        break;
      }
      case "denied": {
        const step = item.toolId ? toolStep(state, item.toolId) : undefined;
        if (step) step.status = "denied";
        push(state, { kind: "denied", id: `denied:${state.seq++}`, tool: item.tool, reason: item.reason });
        raise("toolDone");
        break;
      }
      case "usage":
        state.lastUsage = { costUsd: item.costUsd, tokens: item.tokens };
        if (state.lastEnd && state.endTakesUsage) {
          if (state.endTakesUsage.costUsd && item.costUsd !== null) state.lastEnd.costUsd = item.costUsd;
          if (state.endTakesUsage.tokens && item.tokens !== null) state.lastEnd.tokens = item.tokens;
        }
        break;
      case "rateLimit":
        state.rateLimit = { window: item.window, utilization: item.utilization };
        break;
      case "end": {
        const end: Extract<RunStep, { kind: "end" }> = {
          kind: "end",
          id: `end:${state.seq++}`,
          outcome: item.outcome,
          subtype: item.subtype,
          text: item.text,
          turns: item.turns,
          durationMs: item.durationMs,
          costUsd: item.costUsd ?? state.lastUsage?.costUsd ?? null,
          denials: item.denials,
          tokens: item.tokens ?? state.lastUsage?.tokens ?? null,
        };
        interruptOpenTools(state);
        push(state, end);
        state.lastEnd = end;
        state.endTakesUsage = { costUsd: item.costUsd === null, tokens: item.tokens === null };
        state.turnOpen = false;
        raise("end");
        break;
      }
      case "turnExit": {
        // A process that exited with no end of its own: the turn ended without finishing.
        interruptOpenTools(state);
        if (!state.turnOpen) break;
        const end: Extract<RunStep, { kind: "end" }> = {
          kind: "end",
          id: `end:${state.seq++}`,
          outcome: "error",
          subtype: "turn-exit",
          text: item.code === null ? "" : String(item.code),
          turns: null,
          durationMs: null,
          costUsd: null,
          denials: 0,
          tokens: null,
        };
        push(state, end);
        state.lastEnd = end;
        state.turnOpen = false;
        if (item.code !== null && item.code !== 0) notice(state, "crashed", String(item.code));
        raise("end");
        break;
      }
      case "notice":
        // A stderr line or a cut says nothing about what the agent is doing.
        push(state, { kind: "notice", id: `notice:${state.seq++}`, code: item.code, text: item.text });
        break;
      case "unknown":
        push(state, { kind: "unknown", id: `unknown:${state.seq++}`, type: item.type, raw: item.raw });
        break;
    }
  }
  return reading;
}

/** How a run whose process ended reads: from the stop request, its last end and the exit code. */
export function exitOutcome(state: RunState, code: number | null): "stopped" | "crashed" | "ended" | RunOutcome {
  if (state.stopRequested) return "stopped";
  if (state.lastEnd) return state.lastEnd.outcome;
  return code === 0 ? "ended" : "crashed";
}
