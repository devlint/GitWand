// Applies hook events and terminal titles to the tabs of the shared session
// store. Lazy: only TerminalSurface.vue imports it, so it stays out of the
// main chunk.
import { onAgentHook } from "../utils/backend-agent";
import {
  applyHook,
  applyTitle,
  createDeduper,
  readTitle,
  type AgentHookEvent,
  type AgentStatus,
  type StatusState,
} from "../utils/agentStatus";
import { useTerminalSessions, type TerminalTab } from "./useTerminalSessions";

export interface StatusChange {
  scope: string;
  tab: TerminalTab;
  prev: AgentStatus;
  /**
   * The hook event behind the change; null when a title caused it. A process
   * exit is not emitted (the store writes it directly): read `alive`/`status`
   * reactively.
   */
  event: AgentHookEvent | null;
}

const RETRY_MS = 500;
const PENDING_TTL_MS = 5000;

let dedupe = createDeduper(250);
const listeners = new Set<(c: StatusChange) => void>();
// Events for a session whose tab has no session id yet (the spawn is still
// resolving): the latest one per session, retried until the tab shows up.
const pending = new Map<number, { ev: AgentHookEvent; at: number }>();
// The last title seen per tab, kept here rather than on TerminalTab (main
// chunk): an idle title only counts when its text changed.
let lastTitle = new WeakMap<TerminalTab, string>();
let retryTimer: ReturnType<typeof setInterval> | null = null;
let started: Promise<void> | null = null;
let unsubscribe: (() => void) | null = null;

export function onStatusChange(cb: (c: StatusChange) => void): () => void {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}

function emit(change: StatusChange): void {
  for (const cb of [...listeners]) {
    try {
      cb(change);
    } catch (err) {
      console.error("[agent-status] listener failed", err);
    }
  }
}

function stateOf(tab: TerminalTab): StatusState {
  return { status: tab.status, statusSource: tab.statusSource, statusSince: tab.statusSince, hooked: tab.hooked, osc: tab.osc };
}

function commit(scope: string, tab: TerminalTab, next: StatusState, event: AgentHookEvent | null): void {
  const prev = tab.status;
  tab.status = next.status;
  tab.statusSource = next.statusSource;
  tab.statusSince = next.statusSince;
  tab.hooked = next.hooked;
  tab.osc = next.osc;
  emit({ scope, tab, prev, event });
}

function applyToTab(scope: string, tab: TerminalTab, ev: AgentHookEvent, now: number): void {
  // Only Claude Code sends hooks: one naming a shell tab tells us what runs there.
  if (tab.agentSeen === null) tab.agentSeen = "claude";
  const cur = stateOf(tab);
  const next = applyHook(cur, ev, now);
  if (next !== cur) commit(scope, tab, next, ev);
}

function stopRetry(): void {
  if (retryTimer !== null) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
}

function retryPending(): void {
  const now = Date.now();
  for (const [sessionId, { ev, at }] of [...pending]) {
    const found = useTerminalSessions().tabBySession(sessionId);
    if (found) {
      pending.delete(sessionId);
      applyToTab(found.scope, found.tab, ev, at);
    } else if (now - at >= PENDING_TTL_MS) {
      pending.delete(sessionId);
    }
  }
  if (pending.size === 0) stopRetry();
}

export function handleHookEvent(ev: AgentHookEvent, now: number = Date.now()): void {
  if (!dedupe(ev, now)) return;
  const found = useTerminalSessions().tabBySession(ev.sessionId);
  if (found) {
    // An older event still buffered for this session goes first, to keep order.
    const older = pending.get(ev.sessionId);
    if (older) {
      pending.delete(ev.sessionId);
      if (pending.size === 0) stopRetry();
      applyToTab(found.scope, found.tab, older.ev, older.at);
    }
    applyToTab(found.scope, found.tab, ev, now);
    return;
  }
  pending.set(ev.sessionId, { ev, at: now });
  if (retryTimer === null) retryTimer = setInterval(retryPending, RETRY_MS);
}

export function applyTitleToTab(scope: string, tabId: number, title: string): void {
  const tab = useTerminalSessions().tabsFor(scope).find((t) => t.id === tabId);
  if (!tab) return;
  const reading = readTitle(title);
  if (reading.agent && tab.agentSeen === null) tab.agentSeen = reading.agent;
  const changed = lastTitle.get(tab) !== title;
  lastTitle.set(tab, title);
  const cur = stateOf(tab);
  const next = applyTitle(cur, reading, Date.now(), changed);
  if (next !== cur) commit(scope, tab, next, null);
}

/**
 * A permission was answered from GitWand: the agent goes on, and a hook event
 * may take a moment. A blocked tab of that session turns to working, with no
 * event so that nothing is notified.
 */
export function noteAnswered(sessionId: number): void {
  const found = useTerminalSessions().tabBySession(sessionId);
  if (!found || found.tab.status !== "blocked") return;
  const next = applyHook(stateOf(found.tab), { sessionId, event: "PostToolUse" }, Date.now());
  commit(found.scope, found.tab, next, null);
}

/** Subscribes to hook events once. Never throws: without hooks the title still works. */
export function startAgentStatus(): Promise<void> {
  if (!started) {
    started = onAgentHook((ev) => handleHookEvent(ev))
      .then((off) => {
        unsubscribe = off;
      })
      .catch((err) => {
        console.error("[agent-status] hook subscription failed", err);
        started = null;
      });
  }
  return started;
}

export function __resetAgentStatusForTests(): void {
  unsubscribe?.();
  unsubscribe = null;
  started = null;
  stopRetry();
  pending.clear();
  listeners.clear();
  lastTitle = new WeakMap();
  dedupe = createDeduper(250);
}
