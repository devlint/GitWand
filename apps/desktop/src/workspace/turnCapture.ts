/**
 * v4 restore points: a snapshot of the task's worktree at the start of each
 * agent turn, and one before an agent tab GitWand launches (turn 0).
 *
 * A turn starts when a tab whose agent is known goes to `working` from
 * `yourTurn` or its first status, or from `idle` / `unknown` held 2 s or more
 * (`isTurnStart`). Replayed statuses (after a reload) capture nothing. Each
 * tab is one session: a generated key, the time it started and its turn
 * count. Each tab's identity (key, agent, start) is kept in sessionStorage by
 * PTY session id once that id is known: it survives a window reload and not
 * an app restart, which restarts PTY ids. A tab whose first observed change is
 * a replay (a session reattached after a reload) takes its key from there
 * only, and its turn count from the worktree's latest turn with that key; no
 * entry, a new key. Captures of one worktree run one at a time. A capture the backend
 * reused (nothing changed since the worktree's latest turn) does not count a
 * turn; a failed one is silent. Labels are English, like other snapshot labels.
 *
 * Lazy: imported only by WorkspaceBody (the workspace chunk).
 */
import { watch, type WatchStopHandle } from "vue";
import { onStatusChange, type StatusChange } from "../composables/useAgentStatus";
import {
  defaultTabTitle,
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

function storeSession(ptySession: number, e: StoredSession): void {
  try {
    const all = readSessions();
    all[String(ptySession)] = e;
    storage()?.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(all));
  } catch {
    // No storage: a reload starts a new session key.
  }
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
  /** The key and the count are settled (a reattached tab's are read from storage and the listing). */
  seeded: boolean;
  /** The PTY session this identity was stored under, once known. */
  stored: number | null;
}

function newKey(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/** The agent a tab runs: the one seen, else its type when it is an agent tab. */
function agentOf(tab: TerminalTab): AgentType | null {
  if (tab.agentSeen) return tab.agentSeen;
  return tab.type === "shell" || tab.type === "setup" ? null : tab.type;
}

/** Reset module-level state. Used in tests only. */
export function __resetTurnCaptureForTests(): void {
  chains.clear();
  installedHook = null;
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

  /**
   * The tab's state, created on first sight. Only a tab whose first observed
   * change is a replay (a session reattached after a reload: nothing else
   * gets replayed output) reads the listing to continue its session. PTY ids
   * restart with the app, so a fresh tab whose id matches an old session's
   * must not continue it.
   */
  function stateOf(tab: TerminalTab, status: AgentStatus, replay = false): TabState {
    let st = tabs.get(tab);
    if (!st) {
      st = {
        status,
        since: now(),
        first: true,
        key: newKey(),
        startedAtMs: now(),
        turn: 0,
        seeded: !replay || tab.sessionId < 0,
        stored: null,
      };
      tabs.set(tab, st);
    }
    return st;
  }

  /**
   * A reattached tab continues its session: the key stored for its PTY
   * session in this app run (none: a new key), and the turn count of the
   * worktree's latest turn with that key.
   */
  async function seed(tab: TerminalTab, st: TabState, wt: Worktree, agent: AgentType): Promise<void> {
    if (st.seeded) return;
    st.seeded = true;
    const known = tab.sessionId >= 0 ? storedSession(tab.sessionId) : null;
    if (!known || known.agent !== agent) return;
    st.key = known.key;
    st.startedAtMs = known.startedAtMs;
    try {
      const metas = await list(wt.path);
      let best: { turn: number; at: number } | null = null;
      for (const m of metas) {
        const s = m.session;
        if (m.kind !== "agent-turn" || !s || s.key !== known.key) continue;
        if (!m.worktree || !samePath(m.worktree.path, wt.path)) continue;
        if (!best || m.timestampMs > best.at) best = { turn: s.turn, at: m.timestampMs };
      }
      if (best) st.turn = best.turn;
    } catch {
      // No listing: the count starts again from 1 under the same key.
    }
  }

  /** Stores the tab's identity under its PTY session, once settled and once that id is known. */
  function remember(tab: TerminalTab, st: TabState, agent: AgentType | null): void {
    if (!st.seeded || !agent || tab.sessionId < 0 || st.stored === tab.sessionId) return;
    st.stored = tab.sessionId;
    storeSession(tab.sessionId, { key: st.key, agent, startedAtMs: st.startedAtMs });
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
  function captureTurn(tab: TerminalTab, st: TabState, wt: Worktree, agent: AgentType): Promise<void> {
    return enqueue(wt, async () => {
      await seed(tab, st, wt, agent);
      remember(tab, st, agent);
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
    const st = stateOf(c.tab, c.prev, c.replay === true);
    const prev = { status: st.status, since: st.since, first: st.first };
    st.status = c.tab.status;
    // A replayed status began before the reload, and the replay does not
    // carry its time (title and OSC replays are stamped when re-read): it
    // counts as having lasted, so a real `working` right after a replayed
    // `idle` is a turn. Errs toward a capture; the backend dedupes.
    st.since = c.replay ? Number.NEGATIVE_INFINITY : t;
    st.first = false;
    if (!stopped) remember(c.tab, st, agentOf(c.tab));
    if (c.replay || stopped || !deps.enabled()) return;
    const agent = c.tab.agentSeen;
    if (!agent || !isTurnStart(prev, c.tab.status, t)) return;
    const wt = deps.worktreeOf(c.scope);
    if (!wt) return;
    void captureTurn(c.tab, st, wt, agent);
  }

  /**
   * Turn 0: before an agent tab GitWand launches. useTerminalSessions waits at
   * most 2 s for it; null (no capture) lets the spawn start in the same tick.
   */
  function beforeSpawn(scope: string, _cwd: string, tab: TerminalTab): Promise<void> | null {
    if (stopped || !deps.enabled()) return null;
    const agent = agentOf(tab);
    const wt = deps.worktreeOf(scope);
    if (!agent || !wt) return null;
    const st = stateOf(tab, tab.status);
    st.seeded = true;
    const session: SnapshotSession = { key: st.key, ptySession: null, agent, startedAtMs: st.startedAtMs, turn: 0 };
    // The PTY session id comes after the spawn: store the identity then, so a
    // reload before the first turn still continues this session.
    const off = watch(
      () => tab.sessionId,
      (id) => {
        if (id < 0) return;
        off();
        idWatches.delete(off);
        if (!stopped) remember(tab, st, agent);
      },
      { flush: "sync" },
    );
    idWatches.add(off);
    return enqueue(wt, async () => {
      try {
        const res = await capture(wt.path, wt, session, `${defaultTabTitle(agent)} before the session`);
        if (res && !res.reused) notify(wt.path);
        if (!stopped) remember(tab, st, agent);
      } catch {
        // Silent, as above.
      }
    });
  }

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
