// Applies hook events and terminal titles to the tabs of the shared session
// store. Lazy: only TerminalSurface.vue imports it, so it stays out of the
// main chunk.
import { onAgentHook } from "../utils/backend-agent";
import {
  applyHook,
  agentFromApp,
  applyOsc,
  applyRecord,
  applyRun,
  applyTitle,
  createDeduper,
  readOsc,
  readOscRecord,
  readTitle,
  type AgentHookEvent,
  type AgentStatus,
  type OscRecords,
  type RunReading,
  type StatusSource,
  type StatusState,
} from "../utils/agentStatus";
import type { ProgramStatusRecord } from "../utils/vt/programStatus";
import { noteAgentFacts, noteProgramStatus } from "../workspace/agentFacts";
import { markAgentSeen, useTerminalSessions, type TerminalTab } from "./useTerminalSessions";

export interface StatusChange {
  scope: string;
  tab: TerminalTab;
  prev: AgentStatus;
  /**
   * The hook event behind the change; null when a title, an OSC record or an
   * answer from GitWand caused it. A process
   * exit is not emitted (the store writes it directly): read `alive`/`status`
   * reactively.
   */
  event: AgentHookEvent | null;
  /** What decided the change: a hook, the title, an OSC 7501 record; null for a permission answered from GitWand. */
  source: StatusSource | null;
  /** The text the agent gave: the hook's message, or the deciding record's msg. */
  message?: string;
  /** Set only when replayed output (after a window reload) caused the change: never notified. */
  replay?: true;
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
// The OSC 7501 records per tab, by id, kept here for the same reason.
let oscRecords = new WeakMap<TerminalTab, OscRecords>();
// The tabs OSC 7501 has spoken for (StatusState.osc), kept here for the same reason.
let oscTabs = new WeakSet<TerminalTab>();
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
  return { status: tab.status, statusSource: tab.statusSource, statusSince: tab.statusSince, hooked: tab.hooked, osc: oscTabs.has(tab) };
}

function commit(
  scope: string,
  tab: TerminalTab,
  next: StatusState,
  event: AgentHookEvent | null,
  source: StatusSource | null,
  message?: string,
  replay = false,
): void {
  const prev = tab.status;
  tab.status = next.status;
  tab.statusSource = next.statusSource;
  tab.statusSince = next.statusSince;
  tab.hooked = next.hooked;
  if (next.osc) oscTabs.add(tab);
  else oscTabs.delete(tab);
  const change: StatusChange = { scope, tab, prev, event, source };
  if (message !== undefined) change.message = message;
  if (replay) change.replay = true;
  emit(change);
}

function applyToTab(scope: string, tab: TerminalTab, ev: AgentHookEvent, now: number): void {
  // Only Claude Code sends hooks: one naming a shell tab tells us what runs there.
  markAgentSeen(tab, "claude");
  noteAgentFacts(tab, ev);
  const cur = stateOf(tab);
  const next = applyHook(cur, ev, now);
  if (next !== cur) commit(scope, tab, next, ev, "hook", ev.message);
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

export function applyTitleToTab(scope: string, tabId: number, title: string, replay = false): void {
  const tab = useTerminalSessions().tabsFor(scope).find((t) => t.id === tabId);
  if (!tab) return;
  const reading = readTitle(title);
  if (reading.agent) markAgentSeen(tab, reading.agent);
  const changed = lastTitle.get(tab) !== title;
  lastTitle.set(tab, title);
  const cur = stateOf(tab);
  const next = applyTitle(cur, reading, Date.now(), changed);
  if (next !== cur) commit(scope, tab, next, null, "title", undefined, replay);
}

/**
 * A background run's stream says what the agent is doing: see `applyRun`.
 * `message`: the agent's last words, for the feed; `replay`: seen before a reload.
 */
export function applyRunToTab(
  scope: string,
  tabId: number,
  reading: RunReading,
  message?: string,
  replay = false,
  now: number = Date.now(),
): void {
  const tab = useTerminalSessions().tabsFor(scope).find((t) => t.id === tabId);
  if (!tab) return;
  const cur = stateOf(tab);
  const next = applyRun(cur, reading, now);
  if (next !== cur) commit(scope, tab, next, null, "run", message, replay);
}

export function applyOscToTab(
  scope: string,
  tabId: number,
  r: ProgramStatusRecord,
  now: number = Date.now(),
  replay = false,
): void {
  const tab = useTerminalSessions().tabsFor(scope).find((t) => t.id === tabId);
  if (!tab) return;
  markAgentSeen(tab, agentFromApp(r.app));
  noteProgramStatus(tab, r);
  let records = oscRecords.get(tab);
  if (!records) {
    records = new Map();
    oscRecords.set(tab, records);
  }
  applyRecord(records, r);
  const cur = stateOf(tab);
  // A hooked tab goes by the incoming record alone: records stored while the
  // hooks ruled may be stale. They are still kept, for when hooks stop.
  const reading = cur.hooked ? readOscRecord(r) : readOsc(records);
  const release = r.state === "clear" && r.id === "" && records.size === 0;
  const next = applyOsc(cur, reading, now, release);
  if (next === cur) return;
  if (next.status === cur.status && next.statusSource === cur.statusSource && next.hooked === cur.hooked) {
    // Only the OSC claim changed (released, or taken again, from now): the
    // state is written but not emitted, since the status did not change (an
    // emitted change could notify again for the same waiting state).
    tab.statusSince = next.statusSince;
    if (next.osc) oscTabs.add(tab);
    else oscTabs.delete(tab);
    return;
  }
  commit(scope, tab, next, null, "osc", reading.message, replay);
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
  commit(found.scope, found.tab, next, null, null);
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
  oscRecords = new WeakMap();
  oscTabs = new WeakSet();
  dedupe = createDeduper(250);
}
