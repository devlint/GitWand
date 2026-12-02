// backend-agent.ts — agent status: GitWand's Claude Code hooks and the hook event stream.
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).

import { isTauri, tauriInvoke, devFetch, DEV_SERVER } from "./backend-core";
import type { AgentHookEvent } from "./agentStatus";

export type ClaudeHooksState = "installed" | "outdated" | "absent" | "unreadable";

export interface ClaudeHooksStatus {
  state: ClaudeHooksState;
  /** The settings.json the hooks live in. */
  path: string;
  /** What an install adds (the disclosure shown before consent). */
  planned: Record<string, unknown>;
}

async function devHooksCall(route: string, method: "GET" | "POST", what: string): Promise<ClaudeHooksStatus> {
  const res = await devFetch(`${DEV_SERVER}${route}`, { method });
  const data: unknown = await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `${what} failed: ${res.status}`);
  return data as ClaudeHooksStatus;
}

export async function claudeHooksStatus(): Promise<ClaudeHooksStatus> {
  if (isTauri()) return tauriInvoke<ClaudeHooksStatus>("claude_hooks_status");
  return devHooksCall("/api/claude-hooks-status", "GET", "claude hooks status");
}

export async function claudeHooksInstall(): Promise<ClaudeHooksStatus> {
  if (isTauri()) return tauriInvoke<ClaudeHooksStatus>("claude_hooks_install");
  return devHooksCall("/api/claude-hooks-install", "POST", "claude hooks install");
}

export async function claudeHooksRemove(): Promise<ClaudeHooksStatus> {
  if (isTauri()) return tauriInvoke<ClaudeHooksStatus>("claude_hooks_remove");
  return devHooksCall("/api/claude-hooks-remove", "POST", "claude hooks remove");
}

/**
 * One event shape for both backends: Rust sends `null` for an absent optional
 * field, the dev-server omits it; both reach the front as `undefined`.
 */
export function normalizeAgentHook(raw: AgentHookEvent): AgentHookEvent {
  const ev: AgentHookEvent = { sessionId: raw.sessionId, event: raw.event };
  if (raw.toolName != null) ev.toolName = raw.toolName;
  if (raw.notificationType != null) ev.notificationType = raw.notificationType;
  if (raw.message != null) ev.message = raw.message;
  return ev;
}

/** Subscribes to hook events; resolves to the unsubscribe function. */
export async function onAgentHook(cb: (ev: AgentHookEvent) => void): Promise<() => void> {
  if (isTauri()) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<AgentHookEvent>("agent-hook", (e) => cb(normalizeAgentHook(e.payload)));
  }
  const source = new EventSource(`${DEV_SERVER}/api/agent-hook-events`);
  source.onmessage = (m) => {
    try {
      cb(normalizeAgentHook(JSON.parse(m.data) as AgentHookEvent));
    } catch {
      // A malformed frame is dropped.
    }
  };
  return () => source.close();
}
