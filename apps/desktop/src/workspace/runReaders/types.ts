/**
 * What a run reader turns one line of an agent's stream into. The seam is per CLI:
 * Claude Code (`claude.ts`), Codex (`codex.ts`), Vibe (`vibe.ts`) and OpenCode (`opencode.ts`).
 */

export type Tokens = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type RunOutcome = "done" | "limit-turns" | "limit-budget" | "limit-steps" | "error";

export type RunItem =
  | {
      op: "start";
      sessionId: string | null;
      model: string | null;
      permissionMode: string | null;
      apiKeySource: string | null;
      cwd: string | null;
      additionalDirs: string[];
    }
  | { op: "message"; id: string; role: "assistant" | "user"; text: string }
  | { op: "tool"; toolId: string; name: string; summary: string; path: string | null }
  | {
      op: "toolResult";
      toolId: string;
      ok: boolean;
      output: string;
      outputTruncated: boolean;
      file: { path: string; change: "add" | "modify" } | null;
    }
  // A Codex process starts / ends a turn (a run has one process per turn).
  | { op: "turnStart" }
  | { op: "turnExit"; code: number | null }
  | { op: "fileChange"; toolId: string; path: string; change: "add" | "modify" | "delete" }
  | { op: "denied"; toolId: string | null; tool: string; reason: string }
  | { op: "rateLimit"; window: string | null; utilization: number | null; status: string | null }
  | {
      op: "end";
      outcome: RunOutcome;
      subtype: string;
      text: string;
      turns: number | null;
      durationMs: number | null;
      costUsd: number | null;
      denials: number;
      tokens: Tokens | null;
    }
  // A usage figure outside an end (OpenCode: its steps report it as they finish).
  | { op: "usage"; costUsd: number | null; tokens: Tokens | null }
  | { op: "notice"; code: "stderr" | "stderr-cut" | "truncated" | "cut" | "agentError" | "serverStart" | "sessionGone" | "retry"; text: string }
  | { op: "unknown"; type: string | null; raw: string }; // raw capped at 2 KiB

/**
 * One stream line in, its items out. Never throws. `first`: the first line this page reads of the
 * run. `turn`: how many `turn.started` lines came before (Codex item ids restart in each process;
 * the Claude reader ignores it).
 */
export type RunReader = (line: string, ctx: { first: boolean; turn: number }) => RunItem[];
