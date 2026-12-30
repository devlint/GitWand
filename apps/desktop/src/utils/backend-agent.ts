// backend-agent.ts — agent status: GitWand's Claude Code hooks and the hook event stream.
// Imported only by the lazy workspace code, never re-exported from backend.ts (main-chunk budget).

import { isTauri, tauriInvoke, devFetch, DEV_SERVER } from "./backend-core";
import type { AgentHookEvent } from "./agentStatus";
import { normalizePermission, type PermissionEvent, type PermissionRequestInfo } from "./agentPermissions";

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
  if (raw.model != null) ev.model = raw.model;
  if (raw.agentSessionId != null) ev.agentSessionId = raw.agentSessionId;
  return ev;
}

/** Ends a terminal tab's session and keeps the tab: it gets its exit, with no code. A run stops through `runStop`. */
export async function terminalStop(id: number): Promise<void> {
  if (isTauri()) {
    await tauriInvoke("terminal_stop", { id });
    return;
  }
  const res = await devFetch(`${DEV_SERVER}/api/terminal-stop`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id }),
  });
  if (!res.ok) throw new Error(`terminal stop failed: ${res.status}`);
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

// ─── dev:web event stream ────────────────────────────────────────────

/**
 * `dev:web`: ONE `EventSource` on `/api/agent-hook-events` for both kinds of
 * frame (hook events, `event: permission`), opened by the first subscriber
 * and closed when the last one leaves.
 */
interface DevStream {
  source: EventSource;
  /** Data of the unnamed frames (hook events). */
  hook: Set<{ cb: (data: string) => void }>;
  /** Data of the `permission` frames. */
  permission: Set<{ cb: (data: string) => void }>;
  instance: string | null;
  stale: boolean;
}
let devStream: DevStream | null = null;

function devStreamSubscribe(kind: "hook" | "permission", cb: (data: string) => void): () => void {
  if (devStream === null) {
    const s: DevStream = {
      source: new EventSource(`${DEV_SERVER}/api/agent-hook-events`),
      hook: new Set(),
      permission: new Set(),
      instance: null,
      stale: false,
    };
    // The stream starts with the dev-server's instance id. EventSource
    // reconnects on its own after a dev-server restart, but the new server
    // numbers its PTY sessions afresh: its events would land on the wrong
    // tabs until a reload, so every frame is ignored from then on.
    s.source.addEventListener("instance", (m) => {
      const id = (m as MessageEvent<string>).data;
      if (s.instance === null) s.instance = id;
      else if (id !== s.instance && !s.stale) {
        s.stale = true;
        console.warn("[agent-status] the dev server restarted: reload the page to get agent status again");
      }
    });
    const fanOut = (subs: DevStream["hook"], data: string) => {
      if (s.stale) return;
      for (const sub of [...subs]) {
        // One subscriber's error must not keep the frame from the others.
        try {
          sub.cb(data);
        } catch (err) {
          console.error("[agent-status] event handler failed", err);
        }
      }
    };
    s.source.onmessage = (m) => fanOut(s.hook, m.data);
    s.source.addEventListener("permission", (m) => fanOut(s.permission, (m as MessageEvent<string>).data));
    devStream = s;
  }
  const s = devStream;
  const sub = { cb };
  s[kind].add(sub);
  return () => {
    if (!s[kind].delete(sub)) return;
    if (s.hook.size === 0 && s.permission.size === 0) {
      s.source.close();
      if (devStream === s) devStream = null;
    }
  };
}

/** Subscribes to hook events; resolves to the unsubscribe function. */
export async function onAgentHook(cb: (ev: AgentHookEvent) => void): Promise<() => void> {
  if (isTauri()) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<AgentHookEvent>("agent-hook", (e) => cb(normalizeAgentHook(e.payload)));
  }
  return devStreamSubscribe("hook", (data) => {
    let ev: AgentHookEvent;
    try {
      ev = normalizeAgentHook(JSON.parse(data) as AgentHookEvent);
    } catch {
      return; // A malformed frame is dropped.
    }
    cb(ev);
  });
}

// ─── Permission requests ─────────────────────────────────────────────

async function devPermissionCall(route: string, method: "GET" | "POST", what: string, body?: unknown): Promise<unknown> {
  const res = await devFetch(`${DEV_SERVER}${route}`, {
    method,
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data: unknown = await res.json().catch(() => null);
  const error = data && typeof data === "object" && "error" in data ? (data as { error?: unknown }).error : null;
  if (!res.ok || error) throw new Error(typeof error === "string" && error ? error : `${what} failed: ${res.status}`);
  return data;
}

/** The workspace is up: held requests are shown to it, not released. */
export async function agentPermissionsAttach(): Promise<void> {
  if (isTauri()) return tauriInvoke<void>("agent_permissions_attach");
  await devPermissionCall("/api/agent-permissions-attach", "POST", "permissions attach");
}

/** The workspace went away: what is held stays for a short grace. */
export async function agentPermissionsDetach(): Promise<void> {
  if (isTauri()) return tauriInvoke<void>("agent_permissions_detach");
  await devPermissionCall("/api/agent-permissions-detach", "POST", "permissions detach");
}

/**
 * The page is going away (`pagehide`): `dev:web` detaches with a beacon, the
 * one request a closing tab still sends. No body, so no preflight; the
 * browser sends the page's `Origin` with a beacon `POST`, which the route's
 * origin check lets through as for any call of the app. Tauri detaches on
 * page load already: nothing to do there. `false` when nothing was queued.
 */
export function agentPermissionsDetachOnUnload(): boolean {
  if (isTauri() || typeof navigator === "undefined" || typeof navigator.sendBeacon !== "function") return false;
  try {
    return navigator.sendBeacon(`${DEV_SERVER}/api/agent-permissions-detach`);
  } catch {
    return false;
  }
}

/** Held requests, oldest first. */
export async function agentPermissionsPending(): Promise<PermissionRequestInfo[]> {
  const raw = isTauri()
    ? await tauriInvoke<PermissionRequestInfo[]>("agent_permissions_pending")
    : ((await devPermissionCall("/api/agent-permissions-pending", "GET", "permissions pending")) as PermissionRequestInfo[] | null);
  return (raw ?? []).map(normalizePermission);
}

/** `notPending`: the terminal (or a timeout) answered first; nothing was written. */
export async function agentPermissionAnswer(
  requestId: string,
  decision: "allow" | "deny",
  reason?: string,
): Promise<"answered" | "notPending"> {
  if (isTauri()) return tauriInvoke<"answered" | "notPending">("agent_permission_answer", { requestId, decision, reason });
  const data = await devPermissionCall("/api/agent-permission-answer", "POST", "permission answer", {
    requestId,
    decision,
    ...(reason === undefined ? {} : { reason }),
  });
  return data === "notPending" || (data as { result?: unknown } | null)?.result === "notPending" ? "notPending" : "answered";
}

/** Subscribes to permission events; resolves to the unsubscribe function. */
export async function onAgentPermission(cb: (e: PermissionEvent) => void): Promise<() => void> {
  const normalize = (e: PermissionEvent): PermissionEvent =>
    e.kind === "added" ? { kind: "added", request: normalizePermission(e.request) } : e;
  const deliver = (e: PermissionEvent) => cb(normalize(e));
  if (isTauri()) {
    const { listen } = await import("@tauri-apps/api/event");
    return listen<PermissionEvent>("agent-permission", (e) => deliver(e.payload));
  }
  // The stream onAgentHook reads, with its staleness rule.
  return devStreamSubscribe("permission", (data) => {
    let e: PermissionEvent;
    try {
      e = normalize(JSON.parse(data) as PermissionEvent);
    } catch {
      return; // A malformed frame is dropped.
    }
    cb(e);
  });
}
