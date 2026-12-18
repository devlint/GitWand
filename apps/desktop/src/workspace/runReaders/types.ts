/**
 * What a run reader turns one line of an agent's stream into. The seam is per CLI:
 * Claude Code today (`claude.ts`), Codex and the others in a later slice.
 */

export type RunOutcome = "done" | "limit-turns" | "limit-budget" | "error";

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
      tokens: { input: number; output: number; cacheRead: number; cacheWrite: number } | null;
    }
  | { op: "notice"; code: "stderr" | "stderr-cut" | "truncated" | "cut"; text: string }
  | { op: "unknown"; type: string | null; raw: string }; // raw capped at 2 KiB

/** One stream line in, its items out. Never throws. `first`: the first line this page reads of the run. */
export type RunReader = (line: string, ctx: { first: boolean }) => RunItem[];
