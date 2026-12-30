/**
 * v4 restore points: a snapshot of the task's worktree at the start of each
 * agent turn, and one before an agent tab GitWand launches (turn 0).
 *
 * A turn starts when a tab whose agent is known goes to `working` from
 * `yourTurn` or its first status, or from `idle` / `unknown` held 2 s or more
 * (`isTurnStart`). Replayed statuses (after a reload) capture nothing.
 *
 * Each tab is one session per agent: a key, the time it started and its turn
 * count. That identity is kept in sessionStorage by PTY session id once the
 * id is known (`gitwand.restorePoints.sessions`): it survives a window
 * reload, not an app restart, and PTY ids are unique within an app run, so a
 * tab whose PTY session has a stored identity for the same agent continues
 * it (key, start, and the turn count of the worktree's latest turn with that
 * key), replayed or not; no entry, a new key. A tab whose agent changes
 * starts a new session and rewrites the entry. A listing that fails while
 * continuing a session starts a new key rather than repeat turn numbers under
 * the old one. Entries leave when their tab is closed or its session ends,
 * and at most 100 are kept. They are written even with Time Machine off, so a
 * session keeps its count if it is turned back on.
 *
 * Captures of one worktree run one at a time. A capture the backend reused
 * (nothing changed since the worktree's latest turn) does not count a turn; a
 * failed one is silent. Labels are English, like other snapshot labels.
 *
 * Lazy: imported only by WorkspaceBody (the workspace chunk).
 */
import { watch, type WatchStopHandle } from "vue";
import { onStatusChange, type StatusChange } from "../composables/useAgentStatus";
import {
  defaultTabTitle,
  onTabExit,
  onTabRemoved,
  setBeforeAgentSpawn,
  type AgentType,
  type TerminalTab,
} from "../composables/useTerminalSessions";
import { snapshotCaptureTurn, snapshotList, type SnapshotSession } from "../utils/backend";
import type { AgentStatus } from "../utils/agentStatus";
import { samePath } from "./paths";

/** How long `idle` or `unknown` must last for a change to `working` to be a new turn. */
const QUIET_MS = 2000;

/** Pure. Whether a change to `next` starts an agent turn, given the status it leaves. */
export function isTurnStart(
  prev: { status: AgentStatus; since: number; first: boolean },
  next: AgentStatus,
  now: number,
): boolean {
  if (next !== "working") return false;
  if (prev.first) return true;
  switch (prev.status) {
    case "yourTurn":
      return true;
    case "idle":
    case "unknown":
      return now - prev.since >= QUIET_MS;
    default:
      // `blocked` (a permission answered), `working`, `exited`: the same turn, or none.
      return false;
  }
}

/** Where each PTY session's identity is kept across a window reload. */
export const SESSIONS_STORAGE_KEY = "gitwand.restorePoints.sessions";

interface StoredSession {
  key: string;
  agent: string;
  startedAtMs: number;
}

function storage(): Storage | null {
  try {
    return (globalThis as { sessionStorage?: Storage }).sessionStorage ?? null;
  } catch {
    return null;
  }
}

function readSessions(): Record<string, StoredSession> {
  try {
    const raw = storage()?.getItem(SESSIONS_STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, StoredSession>) : {};
  } catch {
    return {};
  }
}

/** The identity stored for a PTY session, checked (stored data is not trusted). */
function storedSession(ptySession: number): StoredSession | null {
  const e = readSessions()[String(ptySession)];
  if (!e || typeof e.key !== "string" || typeof e.agent !== "string" || typeof e.startedAtMs !== "number") return null;
  return e;
}

/** What a live PTY session's restore points are kept under, to hand on to the session that continues it. */
export function restoreIdentityOf(ptySession: number): { key: string; startedAtMs: number } | null {
  const e = storedSession(ptySession);
  return e && { key: e.key, startedAtMs: e.startedAtMs };
}

/** The identity the next agent tab launched in a scope takes: it continues that session. */
let continuing: { scope: string; agent: AgentType; key: string; startedAtMs: number } | null = null;
export function continueRestoreIdentity(scope: string, agent: AgentType, id: { key: string; startedAtMs: number }): void {
  continuing = { scope, agent, ...id };
}

/** At most this many identities are kept; the oldest sessions go first. */
const MAX_STORED = 100;

function writeSessions(all: Record<string, StoredSession>): void {
  try {
    storage()?.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // No storage: a reload starts a new session key.
  }
}

function storeSession(ptySession: number, e: StoredSession): void {
  const all = readSessions();
  all[String(ptySession)] = e;
  const ids = Object.keys(all);
  if (ids.length > MAX_STORED) {
    ids.sort((a, b) => (all[a]?.startedAtMs ?? 0) - (all[b]?.startedAtMs ?? 0));
    for (const id of ids.slice(0, ids.length - MAX_STORED)) delete all[id];
  }
  writeSessions(all);
}

/** Forgets a PTY session's identity: the session is gone (ids are unique within an app run). */
function forgetSession(ptySession: number): void {
  const all = readSessions();
  if (!(String(ptySession) in all)) return;
  delete all[String(ptySession)];
  writeSessions(all);
}

/** The PTY session each stored tab ran, by local tab id (any instance, this page). */
const ptyByTab = new Map<number, number>();
/**
 * Tabs reported removed: never stored again (a capture may end after the removal).
 * Never pruned on purpose: one integer per tab closed in this page, and tab ids
 * are monotonic (never reused), so an entry can never shadow a new tab.
 */
const removedTabs = new Set<number>();
/** Per stored tab, a watch that forgets its entry when its session ends unannounced. */
const deathWatches = new Map<number, WatchStopHandle>();
let pruning = false;

/** Forgets the identity of a tab whose session is gone, and stops watching it. */
function prune(tabId: number, ptySession?: number): void {
  deathWatches.get(tabId)?.();
  deathWatches.delete(tabId);
  const pty = ptySession ?? ptyByTab.get(tabId);
  ptyByTab.delete(tabId);
  if (pty !== undefined && pty >= 0) forgetSession(pty);
}

function isDead(tab: TerminalTab): boolean {
  return !tab.alive || tab.status === "exited";
}

/**
 * A stored tab's session can end with no exit announced (one that had ended
 * before a reload is re-attached exited): its entry goes then.
 */
function watchDeath(tab: TerminalTab): void {
  if (deathWatches.has(tab.id)) return;
  const off = watch(
    () => isDead(tab),
    (dead) => {
      if (dead) prune(tab.id, tab.sessionId);
    },
    { flush: "sync" },
  );
  deathWatches.set(tab.id, off);
}

/**
 * Forgets a stored identity when its tab is removed or its session ends.
 * Registered once per page, not per instance: it holds no instance, and an
 * entry an earlier instance stored is pruned all the same.
 */
function registerPruning(): void {
  if (pruning) return;
  pruning = true;
  onTabRemoved((tabId) => {
    removedTabs.add(tabId);
    prune(tabId);
  });
  onTabExit((_scope, tab) => prune(tab.id, tab.sessionId));
}

/** The hook this module installed last: a stop clears only its own. */
let installedHook: ((scope: string, cwd: string, tab: TerminalTab) => Promise<void> | null) | null = null;
/**
 * The tail of each worktree's capture chain, by normalised path. Module-level:
 * after a remount, the new instance's captures (and its listing for a
 * reattached tab) wait for a capture the old instance still runs.
 */
const chains = new Map<string, Promise<void>>();

export interface Worktree {
  path: string;
  branch: string | null;
  name: string;
}

export interface TurnCaptureDeps {
  enabled: () => boolean;
  /** The task a terminal scope belongs to, as the snapshot's worktree; null when not a task. */
  worktreeOf: (scope: string) => Worktree | null;
  capture?: typeof snapshotCaptureTurn;
  /** Reads the worktree's earlier turns, to continue a reattached tab's count. */
  list?: typeof snapshotList;
  now?: () => number;
}

export interface TurnCapture {
  /** Called with the worktree's path after a capture that wrote a new snapshot. Returns the unsubscribe. */
  onCaptured(cb: (worktreePath: string) => void): () => void;
  /** Resolves once no capture is queued or running. */
  whenIdle(): Promise<void>;
  stop(): void;
}

interface TabState {
  status: AgentStatus;
  since: number;
  first: boolean;
  key: string;
  startedAtMs: number;
  /** The last turn counted (0 before the first). */
  turn: number;
  /** The agent this identity is for; null until known. */
  agent: AgentType | null;
  /** The turn count is known; false for a continued session until the listing is read. */
  countKnown: boolean;
  /** What was last stored (`<pty>|<key>|<agent>`), to write only on change. */
  storedSig: string | null;
}

function newKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The agent a tab runs: the one seen, else its type when it is an agent tab. */
function agentOf(tab: TerminalTab): AgentType | null {
  if (tab.agentSeen) return tab.agentSeen;
  return tab.type === "shell" || tab.type === "setup" || tab.type === "run" ? null : tab.type;
}

/** Reset module-level state. Used in tests only. */
export function __resetTurnCaptureForTests(): void {
  chains.clear();
  installedHook = null;
  continuing = null;
  ptyByTab.clear();
  removedTabs.clear();
  for (const off of deathWatches.values()) off();
  deathWatches.clear();
  // useTerminalSessions' own reset drops its listeners: register again.
  pruning = false;
}

export function createTurnCapture(deps: TurnCaptureDeps): TurnCapture {
  const capture = deps.capture ?? snapshotCaptureTurn;
  const list = deps.list ?? snapshotList;
  const now = deps.now ?? (() => Date.now());
  const tabs = new WeakMap<TerminalTab, TabState>();
  const running = new Set<Promise<void>>();
  const listeners = new Set<(path: string) => void>();
  let stopped = false;
  /** Watches for the PTY session id of tabs launched with a turn 0. */
  const idWatches = new Set<WatchStopHandle>();

  /** The tab's state, created on first sight. */
  function stateOf(tab: TerminalTab, status: AgentStatus): TabState {
    let st = tabs.get(tab);
    if (!st) {
      st = {
        status,
        since: now(),
        first: true,
        key: newKey(),
        startedAtMs: now(),
        turn: 0,
        agent: null,
        countKnown: true,
        storedSig: null,
      };
      tabs.set(tab, st);
    }
    return st;
  }

  function freshIdentity(st: TabState): void {
    st.key = newKey();
    st.startedAtMs = now();
    st.turn = 0;
    st.countKnown = true;
  }

  /**
   * Settles the tab's identity for `agent`: the first time, the identity stored
   * for its PTY session when it is the same agent's (continued), else the new
   * one; a different agent later, a new session. Then stores it.
   */
  function resolve(tab: TerminalTab, st: TabState, agent: AgentType): void {
    if (st.agent !== agent) {
      if (st.agent === null) {
        const known = tab.sessionId >= 0 ? storedSession(tab.sessionId) : null;
        if (known && known.agent === agent) {
          st.key = known.key;
          st.startedAtMs = known.startedAtMs;
          st.turn = 0;
          st.countKnown = false;
        }
      } else {
        freshIdentity(st);
      }
      st.agent = agent;
    }
    remember(tab, st);
  }

  /**
   * Stores the tab's identity under its PTY session, once both are known;
   * only when it changed, and never for an ended session (its entry is pruned).
   */
  function remember(tab: TerminalTab, st: TabState): void {
    if (!st.agent || tab.sessionId < 0 || isDead(tab) || removedTabs.has(tab.id)) return;
    const sig = `${tab.sessionId}|${st.key}|${st.agent}`;
    if (st.storedSig === sig) return;
    st.storedSig = sig;
    storeSession(tab.sessionId, { key: st.key, agent: st.agent, startedAtMs: st.startedAtMs });
    ptyByTab.set(tab.id, tab.sessionId);
    watchDeath(tab);
  }

  /**
   * A continued session's turn count: the worktree's latest turn with its key.
   * A failed listing starts a new key instead, so no turn number repeats
   * within a key (the session then shows as two groups).
   */
  async function settleCount(tab: TerminalTab, st: TabState, wt: Worktree): Promise<void> {
    if (st.countKnown) return;
    st.countKnown = true;
    try {
      const metas = await list(wt.path);
      let best: { turn: number; at: number } | null = null;
      for (const m of metas) {
        const s = m.session;
        if (m.kind !== "agent-turn" || !s || s.key !== st.key) continue;
        if (!m.worktree || !samePath(m.worktree.path, wt.path)) continue;
        if (!best || m.timestampMs > best.at) best = { turn: s.turn, at: m.timestampMs };
      }
      if (best) st.turn = best.turn;
    } catch {
      freshIdentity(st);
      remember(tab, st);
    }
  }

  /** Queues `job` behind the worktree's running captures. */
  function enqueue(wt: Worktree, job: () => Promise<void>): Promise<void> {
    const id = wt.path.replace(/\\/g, "/").replace(/\/+$/, "");
    const prev = chains.get(id) ?? Promise.resolve();
    const next = prev.then(() => (stopped ? undefined : job())).catch(() => {});
    chains.set(id, next);
    running.add(next);
    void next.finally(() => {
      running.delete(next);
      if (chains.get(id) === next) chains.delete(id);
    });
    return next;
  }

  function notify(path: string): void {
    for (const cb of [...listeners]) {
      try {
        cb(path);
      } catch (err) {
        console.error("[turn-capture] listener failed", err);
      }
    }
  }

  /** Captures turn `st.turn + 1` (computed when the job runs); counts it unless reused or failed. */
  function captureTurn(tab: TerminalTab, st: TabState, wt: Worktree): Promise<void> {
    return enqueue(wt, async () => {
      await settleCount(tab, st, wt);
      const agent = st.agent;
      if (!agent) return;
      remember(tab, st);
      const turn = st.turn + 1;
      const session: SnapshotSession = {
        key: st.key,
        ptySession: tab.sessionId >= 0 ? tab.sessionId : null,
        agent,
        startedAtMs: st.startedAtMs,
        turn,
      };
      try {
        const res = await capture(wt.path, wt, session, `${defaultTabTitle(agent)} turn ${turn}`);
        if (res && !res.reused) {
          st.turn = Math.max(st.turn, turn);
          notify(wt.path);
        }
      } catch {
        // Silent: a safety net never gets in the agent's way.
      }
    });
  }

  function onChange(c: StatusChange): void {
    const t = now();
    // A tab seen dead (an ended session re-attached after a reload): its entry goes.
    if (isDead(c.tab)) {
      prune(c.tab.id, c.tab.sessionId);
      return;
    }
    const st = stateOf(c.tab, c.prev);
    // `first`: the first status this instance sees for the tab starts a turn
    // when it is `working` (the spec's "first status" rule). That includes a
    // tab reattached after a reload whose output replayed no status: its
    // first live `working` may come mid-turn, so the point is taken then, not
    // at the turn's real start. Deliberate: a late point beats none, and the
    // turn's true start is unknowable from here.
    const prev = { status: st.status, since: st.since, first: st.first };
    st.status = c.tab.status;
    // A replayed status began before the reload, and the replay does not
    // carry its time (title and OSC replays are stamped when re-read): it
    // counts as having lasted, so a real `working` right after a replayed
    // `idle` is a turn. Errs toward a capture; the backend dedupes.
    st.since = c.replay ? Number.NEGATIVE_INFINITY : t;
    st.first = false;
    const agent = agentOf(c.tab);
    if (stopped || !agent) return;
    resolve(c.tab, st, agent);
    if (c.replay || !deps.enabled() || !isTurnStart(prev, c.tab.status, t)) return;
    const wt = deps.worktreeOf(c.scope);
    if (!wt) return;
    void captureTurn(c.tab, st, wt);
  }

  /**
   * Turn 0: before an agent tab GitWand launches. useTerminalSessions waits at
   * most 2 s for it; null (no capture) lets the spawn start in the same tick.
   */
  function beforeSpawn(scope: string, _cwd: string, tab: TerminalTab): Promise<void> | null {
    const from = continuing;
    continuing = null;
    if (stopped || !deps.enabled()) return null;
    const agent = agentOf(tab);
    const wt = deps.worktreeOf(scope);
    if (!agent || !wt) return null;
    const st = stateOf(tab, tab.status);
    const goesOn = from !== null && from.scope === scope && from.agent === agent;
    if (goesOn) {
      st.agent = agent;
      st.key = from.key;
      st.startedAtMs = from.startedAtMs;
      st.countKnown = false;
    }
    resolve(tab, st, agent);
    const session: SnapshotSession = { key: st.key, ptySession: null, agent, startedAtMs: st.startedAtMs, turn: 0 };
    // The PTY session id comes after the spawn: store the identity then, so a
    // reload before the first turn still continues this session.
    const off = watch(
      () => tab.sessionId,
      (id) => {
        if (id < 0) return;
        off();
        idWatches.delete(off);
        if (!stopped) remember(tab, st);
      },
      { flush: "sync" },
    );
    idWatches.add(off);
    // Its first point exists already, and a second turn 0 would restart its count.
    if (goesOn) return null;
    return enqueue(wt, async () => {
      try {
        const res = await capture(wt.path, wt, session, `${defaultTabTitle(agent)} before the session`);
        if (res && !res.reused) notify(wt.path);
        if (!stopped) remember(tab, st);
      } catch {
        // Silent, as above.
      }
    });
  }

  registerPruning();
  const offStatus = onStatusChange(onChange);
  setBeforeAgentSpawn(beforeSpawn);
  installedHook = beforeSpawn;

  return {
    onCaptured(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
    async whenIdle() {
      while (running.size > 0) await Promise.all([...running]);
    },
    stop() {
      if (stopped) return;
      stopped = true;
      offStatus();
      for (const off of idWatches) off();
      idWatches.clear();
      if (installedHook === beforeSpawn) {
        setBeforeAgentSpawn(null);
        installedHook = null;
      }
      listeners.clear();
    },
  };
}
