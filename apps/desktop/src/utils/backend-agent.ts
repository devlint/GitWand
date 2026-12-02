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

// ─── Tray (macOS, Windows) ───────────────────────────────────────────

export interface TrayTask {
  taskPath: string;
  tabId: number;
  /** "‹task label› · ‹repository› · ‹agent›" */
  label: string;
  section: "blocked" | "yourTurn" | "working";
}

export interface TrayLabels {
  waiting: string;
  working: string;
  markAllRead: string;
  showWindow: string;
  settings: string;
  quit: string;
}

export type TrayEvent =
  | { kind: "select"; taskPath: string; tabId: number }
  | { kind: "markAllRead" }
  | { kind: "settings" };

/** Rebuilds the tray menu (macOS, Windows; a no-op on Linux and in `dev:web`). */
export async function traySetTasks(tasks: TrayTask[], labels: TrayLabels): Promise<void> {
  if (isTauri()) return tauriInvoke<void>("tray_set_tasks", { tasks, labels });
  const res = await devFetch(`${DEV_SERVER}/api/tray-set-tasks`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ tasks, labels }),
  });
  if (!res.ok) throw new Error(`tray set tasks failed: ${res.status}`);
}

/** What the tray menu asks for; resolves to the unsubscribe function (a no-op in `dev:web`: no tray). */
export async function onTrayEvent(cb: (e: TrayEvent) => void): Promise<() => void> {
  if (!isTauri()) return () => {};
  const { listen } = await import("@tauri-apps/api/event");
  const offSelect = await listen<{ taskPath: string; tabId: number }>("tray-select", (e) =>
    cb({ kind: "select", taskPath: e.payload.taskPath, tabId: e.payload.tabId }),
  );
  const offAction = await listen<{ action: string }>("tray-action", (e) => {
    if (e.payload.action === "markAllRead") cb({ kind: "markAllRead" });
    else if (e.payload.action === "settings") cb({ kind: "settings" });
  });
  return () => {
    offSelect();
    offAction();
  };
}

/** Subscribes to hook events; resolves to the unsubscribe function. */
export async function onAgentHook(cb: (ev: AgentHookEvent) => void): Promise<() => void> {
  if (isTauri()) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<AgentHookEvent>("agent-hook", (e) => cb(normalizeAgentHook(e.payload)));
  }
  const source = new EventSource(`${DEV_SERVER}/api/agent-hook-events`);
  // The stream starts with the dev-server's instance id. EventSource reconnects
  // on its own after a dev-server restart, but the new server numbers its PTY
  // sessions afresh: its events would land on the wrong tabs until a reload.
  let instance: string | null = null;
  let stale = false;
  source.addEventListener("instance", (m) => {
    const id = (m as MessageEvent<string>).data;
    if (instance === null) instance = id;
    else if (id !== instance && !stale) {
      stale = true;
      console.warn("[agent-status] the dev server restarted: reload the page to get agent status again");
    }
  });
  source.onmessage = (m) => {
    if (stale) return;
    try {
      cb(normalizeAgentHook(JSON.parse(m.data) as AgentHookEvent));
    } catch {
      // A malformed frame is dropped.
    }
  };
  return () => source.close();
}
