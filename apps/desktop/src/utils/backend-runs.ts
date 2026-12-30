// backend-runs.ts — v4 background runs: IPC wrappers for run_agent_info, run_start, run_send, run_stop.
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).
// A run is a session of the terminal registry with piped stdio: it is listed, attached and closed
// through terminal_list / terminal_attach / terminal_close like a terminal tab.

import { isTauri, tauriInvoke, devFetch, devPtyStream, DEV_SERVER } from "./backend-core";
import { commitIdentityFor } from "./backend";
import { dispatchTerminalEvent, type TerminalEvent } from "./terminalEvents";

export type RunLevel = "read" | "write";
export type LoginKind = "subscription" | "apiKey" | "unknown";
/** The CLIs a run can drive. */
export type RunAgentId = "claude" | "codex" | "vibe" | "opencode";

export interface RunAgentInfo {
  installed: boolean;
  supported: boolean;
  login: LoginKind;
  /** Codex runs are refused on this platform (Windows: its sandbox is not verified there). */
  platformRefused: boolean;
}

export interface RunStartOptions {
  taskPath: string;
  agent: RunAgentId;
  prompt: string;
  level: RunLevel;
  maxTurns: number;
  maxBudgetUsd: number | null;
  /** The agent's own session id, to continue an earlier run. */
  resume: string | null;
  onExit?: (code: number | null) => void;
}

async function devPost<T>(route: string, body: unknown, what: string): Promise<T> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data: unknown = await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `${what} failed: ${res.status}`);
  return data as T;
}

/** Whether the agent is installed, new enough for runs, and how it is logged in. */
export async function runAgentInfo(agent: RunAgentId): Promise<RunAgentInfo> {
  if (isTauri()) return tauriInvoke<RunAgentInfo>("run_agent_info", { agent });
  const res = await devFetch(`${DEV_SERVER}/api/run-agent-info?${new URLSearchParams({ agent })}`);
  const data: unknown = await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `run agent info failed: ${res.status}`);
  return data as RunAgentInfo;
}

/**
 * Starts a run and streams its stdout lines to `onOutput` (one chunk per line, `\n` included);
 * resolves with the session id. Tauri: a Channel. dev:web: POST /api/run-start (the prompt is in
 * the body, never in a URL), then the terminal-attach stream, whose replay is all new to this page.
 */
export async function runStart(o: RunStartOptions, onOutput: (chunk: string) => void): Promise<number> {
  const args = {
    taskPath: o.taskPath,
    agent: o.agent,
    prompt: o.prompt,
    level: o.level,
    maxTurns: o.maxTurns,
    maxBudgetUsd: o.maxBudgetUsd,
    resume: o.resume,
    // Its commits are the project's, on every turn.
    identity: await commitIdentityFor(o.taskPath),
  };
  if (isTauri()) {
    const { Channel } = await import("@tauri-apps/api/core");
    const channel = new Channel<TerminalEvent>();
    channel.onmessage = (event) => dispatchTerminalEvent(event, onOutput, o.onExit);
    return tauriInvoke<number>("run_start", { ...args, onOutput: channel });
  }
  const { id } = await devPost<{ id: number }>("/api/run-start", args, "run start");
  return devPtyStream("/api/terminal-attach", new URLSearchParams({ id: String(id) }), o.onExit, onOutput);
}

/** A follow-up, by agent: one stream-json user message on a Claude run's stdin; the next `codex exec resume` process of a Codex run; the next `vibe --resume` process of a Vibe run; a message to the OpenCode session on the private serve. */
export async function runSend(id: number, text: string): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("run_send", { id, text });
    return;
  }
  await devPost("/api/run-send", { id, text }, "run send");
}

/** Stops the run's whole process tree. The tab still gets its exit. */
export async function runStop(id: number): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("run_stop", { id });
    return;
  }
  await devPost("/api/run-stop", { id }, "run stop");
}
