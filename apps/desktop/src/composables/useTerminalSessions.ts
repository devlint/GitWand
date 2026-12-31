import { ref, reactive, shallowRef, type Ref, type ShallowRef } from "vue";
import {
  terminalOpen,
  terminalAttach,
  terminalWrite,
  terminalResize,
  terminalClose,
  type TerminalSessionInfo,
} from "../utils/backend";
import { isUnderPath } from "../utils/paths";
import type { OnTerminalExit } from "../utils/terminalEvents";
import { AGENT_KINDS, buildRecord, writeRecord } from "../utils/terminalTabRecord";
import type { AgentStatus, StatusSource } from "../utils/agentStatus";

export type TerminalShortcut = "new" | "close" | { switch: number } | null;

/** Route un keydown vers une action terminal si le terminal a le focus. */
export function resolveTerminalShortcut(e: KeyboardEvent, focused: boolean): TerminalShortcut {
  if (!focused) return null;
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return null;
  if (e.key === "t") return "new";
  if (e.key === "w") return "close";
  if (/^[1-9]$/.test(e.key)) return { switch: Number(e.key) - 1 };
  return null;
}

/** Applique une action résolue : « new » via openNew, le reste sur les onglets du scope. */
export function dispatchTerminalShortcut(
  action: Exclude<TerminalShortcut, null>,
  scope: string | null,
  openNew: () => void,
): void {
  if (action === "new") return openNew();
  if (!scope) return;
  const s = useTerminalSessions();
  if (action === "close") {
    const id = s.activeTabId(scope);
    if (id != null) void s.closeTab(scope, id);
    return;
  }
  const t = s.tabsFor(scope)[action.switch];
  if (t) {
    s.setActive(scope, t.id);
    s.markRead(scope, t.id); // un onglet vu au clavier doit perdre sa pastille
  }
}

export type TerminalTabType = "shell" | "claude" | "codex" | "opencode" | "antigravity" | "vibe" | "setup" | "run";
export type AgentType = Exclude<TerminalTabType, "shell" | "setup" | "run">;

export function defaultTabTitle(type: TerminalTabType): string {
  return type === "claude" ? "Claude Code" : type === "codex" ? "Codex" : type === "opencode" ? "OpenCode" : type === "antigravity" ? "Antigravity" : type === "vibe" ? "Vibe" : type === "setup" ? "setup" : "shell";
}

/**
 * Opens a backend session for a tab in place of `terminalOpen` (a worktree
 * hook's `worktreeRunHook`, for instance). Returns the session id.
 */
export type TabSpawner = (
  onChunk: (chunk: string) => void,
  onExit: OnTerminalExit,
) => Promise<number>;

export interface OpenTabOptions {
  shell?: string;
  type?: TerminalTabType;
  /** Tab title; defaults from the type. */
  title?: string;
  /** Input is never sent to the session (setup / teardown tabs). */
  readOnly?: boolean;
  /** The conversation an agent tab continues: see `terminalOpen`. */
  resume?: string;
  /** An agent tab of a workspace task: see `terminalOpen`. */
  guarded?: boolean;
  /** The agent of a `run` tab (a background run). */
  agent?: AgentType;
  spawn?: TabSpawner;
  /** Called once, when the session ends; the tab is then marked dead. */
  onExit?: OnTerminalExit;
}

export interface TerminalTab {
  id: number; // id local (mémoire)
  sessionId: number; // id PTY backend
  title: string;
  titleManual: boolean;
  alive: boolean;
  /** The session's exit code: null while alive, or when killed by a signal. */
  exitCode: number | null;
  type: TerminalTabType;
  hasUnread: boolean;
  /** The directory the session was opened in: what `disposeCwd` matches. */
  cwd: string;
  /** Typing is not forwarded to the session. */
  readOnly: boolean;
  /** What the agent in this tab is doing; see utils/agentStatus.ts. */
  status: AgentStatus;
  statusSource: StatusSource | null;
  statusSince: number;
  /** The agent this tab runs or was seen running; null for a plain shell. */
  agentSeen: AgentType | null;
  /** A hook has spoken for this tab. */
  hooked: boolean;
  /** A reattached session's last PTY size: its replay was drawn for it. */
  replaySize?: { cols: number; rows: number };
}

// État module (pattern store-composable, pas de Pinia).
const tabsByScope = reactive(new Map<string, TerminalTab[]>());
const activeByScope = reactive(new Map<string, number | null>());
/**
 * The tabs a surface draws beside its scope's active one (split panes), set by
 * the mounted surface. "Active" is the tab with the keyboard; "visible" is
 * every tab drawn. Without an entry only the active tab is visible.
 */
const drawnByScope = reactive(new Map<string, readonly number[]>());
/** The repository each worktree was listed or shown under, kept through a window reload. Display and grouping only. */
const repoByScope = reactive(new Map<string, string>());
let nextLocalId = 1;
// openTab calls still awaiting their PTY, by tab id: disposeScope waits for
// them, so no session spawned meanwhile outlives the scope's disposal.
const opening = new Map<number, Promise<unknown>>();

// Debounce refresh par scope.
const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
// Timestamp of the first un-fired notifyOutput in the current burst, per scope.
// Used to cap how long a continuous output stream can keep resetting the
// debounce (see MAX_WAIT_MS).
const firstPendingAt = new Map<string, number>();
let mutationHandler: ((scope: string) => void) | null = null;
const DEBOUNCE_MS = 800;
// A process that emits output continuously (tail -f, a dev server, an agent
// streaming) would reset the 800ms debounce on every chunk, so a `git commit`
// run in that same tab would never refresh the UI while output keeps flowing.
// Cap the wait: once output has been pending this long, fire the refresh even
// if more output is still arriving.
const MAX_WAIT_MS = 4000;

const terminalFocused = ref(false);

/**
 * When each tab's session was spawned in this page. A clean exit sooner than
 * `QUICK_EXIT_MS` after it keeps the tab: a CLI or wrapper that prints "not
 * logged in" and exits 0 must not vanish unread. A live session reattached
 * after a reload counts from the attach: what it prints then is as unread.
 */
const spawnedAt = new WeakMap<TerminalTab, number>();
const QUICK_EXIT_MS = 3000;

/**
 * Tabs that exited cleanly, waiting to be seen and left (their last output,
 * such as `claude --resume <id>`, read): each closes once it has been in
 * view and then is not. See `settlePendingCloses`.
 */
const pendingClose = new Map<TerminalTab, PendingClose>();
type PendingClose = { scope: string; seen: boolean; timer: ReturnType<typeof setTimeout> | null };
/**
 * How long a pending tab must stay in view to count as seen: the click that
 * brings the window back fires `focus` before it switches away, and that
 * glimpse is not a read.
 */
const SEEN_MS = 1000;
/**
 * Whether the window can be looked at: shown (not minimized nor hidden) and
 * focused. A tab on screen in a window behind another app is not seen. True
 * without a document (tests in node).
 */
function windowLookedAt(): boolean {
  if (typeof document === "undefined") return true;
  return !document.hidden && document.hasFocus();
}
if (typeof window !== "undefined") {
  window.addEventListener("focus", () => settlePendingCloses());
  window.addEventListener("blur", () => settlePendingCloses());
  document.addEventListener("visibilitychange", () => settlePendingCloses());
}

/**
 * The tab is in view: its scope's active tab, that scope on screen, the
 * window looked at. Never before the interface says what it shows
 * (`shownScope` unset, as after a reload before it mounts).
 */
function inView(scope: string, tab: TerminalTab): boolean {
  return shownScope !== undefined && !isOffScreen(scope, tab.id) && windowLookedAt();
}

function dropPending(tab: TerminalTab): void {
  const p = pendingClose.get(tab);
  if (p?.timer) clearTimeout(p.timer);
  pendingClose.delete(tab);
}

function addPending(scope: string, tab: TerminalTab): void {
  pendingClose.set(tab, { scope, seen: false, timer: null });
  settlePendingCloses();
}

/** `closeTab` of the composable, which `settlePendingCloses` calls. */
let closePending: ((scope: string, tabId: number) => void) | null = null;

/**
 * Called wherever what is in view changes: a pending tab in view for
 * `SEEN_MS` is seen; one seen and then off screen (another tab or scope)
 * closes. A window put behind another app only stops the wait. A tab no
 * longer listed is forgotten.
 */
function settlePendingCloses(): void {
  for (const [tab, p] of pendingClose) {
    if (!tabsByScope.get(p.scope)?.includes(tab)) {
      dropPending(tab);
    } else if (inView(p.scope, tab)) {
      if (!p.seen && !p.timer) {
        p.timer = setTimeout(() => {
          p.timer = null;
          if (pendingClose.get(tab) === p && inView(p.scope, tab)) p.seen = true;
        }, SEEN_MS);
      }
    } else {
      if (p.timer) {
        clearTimeout(p.timer);
        p.timer = null;
      }
      if (p.seen && isOffScreen(p.scope, tab.id)) {
        dropPending(tab);
        closePending?.(p.scope, tab.id);
      }
    }
  }
}

// The scope whose terminal is on screen, set by both interfaces (the classic
// one: the repository shown with its panel open). `null` = none shown;
// `undefined` = not set yet (before the interface mounts, or after the
// workspace unmounts): only the active-tab rule applies to unread output,
// and no tab counts as in view for a clean exit.
let shownScope: string | null | undefined;
const removedListeners: Array<(tabId: number) => void> = [];
type TabExitListener = (scope: string, tab: TerminalTab, code: number | null) => void;
const exitListeners = new Set<TabExitListener>();

// Restore after a window reload (terminalOutput.restoreTerminalSessions):
// openTab waits for it, and the tab record is not written until it settles,
// so a half-restored page never overwrites the record it is reading.
let restoreWork: Promise<void> | null = null;
const restored = ref(false);
// Sessions the backend holds that no restored tab claimed.
const unclaimed = shallowRef<readonly TerminalSessionInfo[]>([]);
let recordQueued = false;
// openTab calls waiting for the restore. A dispose meanwhile cancels the ones
// it covers: they spawn nothing once the restore settles, as if they had been
// listed and closed.
const waiting = new Set<{ scope: string; cwd: string; cancelled: boolean }>();

function cancelWaiting(covered: (w: { scope: string; cwd: string }) => boolean): void {
  for (const w of waiting) if (covered(w)) w.cancelled = true;
}

/** Writes the tab record once per burst of changes, after restore. */
function saveRecord(): void {
  if (!restored.value || recordQueued) return;
  recordQueued = true;
  queueMicrotask(() => {
    recordQueued = false;
    if (restored.value) writeRecord(buildRecord(tabsByScope, activeByScope, repoByScope));
  });
}

// Called before an agent tab GitWand launches is spawned (v4 restore points:
// the capture before the session). Set by the workspace; the snapshot code
// stays out of this module. Returning null (no capture to wait for) lets the
// spawn start in the same tick.
type BeforeAgentSpawn = (scope: string, cwd: string, tab: TerminalTab) => Promise<void> | null;
let beforeAgentSpawn: BeforeAgentSpawn | null = null;
/** How long a launch waits for the pre-spawn hook; past that it goes on, the hook finishing on its own. */
const BEFORE_SPAWN_MAX_MS = 2000;

export function setBeforeAgentSpawn(hook: BeforeAgentSpawn | null): void {
  beforeAgentSpawn = hook;
}

/**
 * The pre-spawn hook's wait for an agent tab, at most 2 s, never rejecting;
 * null when there is nothing to wait for (no hook, or a shell / setup tab):
 * the spawn then starts in the same tick, as before.
 */
function beforeSpawnWait(scope: string, cwd: string, tab: TerminalTab): Promise<void> | null {
  const hook = beforeAgentSpawn;
  if (!hook || tab.type === "shell" || tab.type === "setup") return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let run: Promise<void>;
  try {
    const r = hook(scope, cwd, tab);
    if (!r) return null;
    run = r.catch(() => {});
  } catch {
    // A hook that throws synchronously does not stop the launch.
    return null;
  }
  return Promise.race([run, new Promise<void>((resolve) => (timer = setTimeout(resolve, BEFORE_SPAWN_MAX_MS)))]).finally(
    () => clearTimeout(timer),
  );
}

/** Records the agent first seen running in `tab` (a shell where one was started). */
export function markAgentSeen(tab: TerminalTab, agent: AgentType | null): void {
  if (tab.agentSeen !== null || agent === null) return;
  tab.agentSeen = agent;
  saveRecord();
}

/** Called for each tab that leaves a list (closed, disposed, failed to spawn). */
export function onTabRemoved(cb: (tabId: number) => void): void {
  removedListeners.push(cb);
}

function emitRemoved(tabId: number): void {
  for (const cb of removedListeners) {
    try { cb(tabId); } catch (err) { console.error(err); }
  }
}

/** The tab is drawn while its scope is on screen: the active one, or one in another pane. */
function isDrawn(scope: string, tabId: number): boolean {
  return activeByScope.get(scope) === tabId || (drawnByScope.get(scope)?.includes(tabId) ?? false);
}

/** Output to this tab is not seen: background tab, or its scope is off screen. */
function isOffScreen(scope: string, tabId: number): boolean {
  if (!isDrawn(scope, tabId)) return true;
  return shownScope !== undefined && shownScope !== scope;
}

/**
 * Called when a listed tab's session ends by itself while this page watches
 * it: not for a tab closed or disposed first, nor for a session that had
 * already ended when it was re-attached after a reload. Returns the unsubscribe.
 */
export function onTabExit(cb: TabExitListener): () => void {
  exitListeners.add(cb);
  return () => void exitListeners.delete(cb);
}

/** The session of a live tab ended: announced only while the tab is still listed. */
function exitLive(scope: string, tab: TerminalTab, code: number | null): void {
  const wasLive = tab.alive;
  markExited(tab, code);
  if (!wasLive || !tabsByScope.get(scope)?.includes(tab)) return;
  for (const cb of exitListeners) {
    try { cb(scope, tab, code); } catch (err) { console.error(err); }
  }
}

function markExited(tab: TerminalTab, code: number | null = null): void {
  tab.exitCode = code;
  tab.alive = false;
  tab.status = "exited";
  tab.statusSource = "process";
  tab.statusSince = Date.now();
}

/** A tab whose session never came (spawn or attach failed) leaves its list. */
function dropFailed(scope: string, list: TerminalTab[], tab: TerminalTab): void {
  const idx = list.indexOf(tab);
  if (idx !== -1) {
    list.splice(idx, 1);
    emitRemoved(tab.id); // once: a tab already removed was announced then
  }
  tab.alive = false;
  // Restore focus to the previous active tab if we displaced it.
  if (activeByScope.get(scope) === tab.id) {
    activeByScope.set(scope, nextActive(scope, list));
  }
  settlePendingCloses();
  saveRecord();
}

/**
 * Which tab a scope shows next when its active one leaves: set by the split
 * layout (a neighbour in the same pane), which stays out of this module. Null
 * from it, or without it: the last tab.
 */
type NextActive = (scope: string, tabIds: readonly number[]) => number | null;
let chooseNext: NextActive | null = null;
export function setNextActive(fn: NextActive | null): void {
  chooseNext = fn;
}
function nextActive(scope: string, list: readonly TerminalTab[]): number | null {
  if (list.length === 0) return null;
  const id = chooseNext?.(scope, list.map((t) => t.id)) ?? null;
  return id !== null && list.some((t) => t.id === id) ? id : list[list.length - 1].id;
}

function listFor(scope: string): TerminalTab[] {
  if (!tabsByScope.has(scope)) tabsByScope.set(scope, []);
  return tabsByScope.get(scope)!;
}

/** Reset all module-level state. Used in tests only. */
export function __resetForTests(): void {
  tabsByScope.clear();
  activeByScope.clear();
  drawnByScope.clear();
  repoByScope.clear();
  nextLocalId = 1;
  opening.clear();
  for (const timer of debounceTimers.values()) clearTimeout(timer);
  debounceTimers.clear();
  firstPendingAt.clear();
  mutationHandler = null;
  terminalFocused.value = false;
  shownScope = undefined;
  removedListeners.length = 0;
  exitListeners.clear();
  for (const tab of [...pendingClose.keys()]) dropPending(tab);
  closePending = null;
  restoreWork = null;
  restored.value = false;
  unclaimed.value = [];
  recordQueued = false;
  waiting.clear();
  beforeAgentSpawn = null;
}

export function useTerminalSessions() {
  closePending = (scope, tabId) => {
    closeTab(scope, tabId).catch((err) => console.error(err));
  };
  function tabsFor(scope: string): TerminalTab[] {
    return listFor(scope);
  }

  /** Whether `scope` has tabs. Unlike `tabsFor`, never creates an entry. */
  function hasTabs(scope: string): boolean {
    return (tabsByScope.get(scope)?.length ?? 0) > 0;
  }

  /** Whether something still runs in the tabs of `scope`. */
  function isLive(scope: string): boolean {
    return tabsByScope.get(scope)?.some((tab) => tab.alive) ?? false;
  }

  function rememberRepo(scope: string, repo: string): void {
    if (repoOf(scope) === repo) return;
    repoByScope.set(scope, repo);
    if (hasTabs(scope)) saveRecord();
  }

  /** The repository `scope` belongs to: itself when nothing else is known. */
  function repoOf(scope: string): string {
    return repoByScope.get(scope) ?? scope;
  }

  /** The folders of `repo` that have tabs, its own included. */
  function scopesOf(repo: string): string[] {
    return [...tabsByScope.keys()].filter((scope) => hasTabs(scope) && (scope === repo || repoOf(scope) === repo));
  }

  function activeTabId(scope: string): number | null {
    return activeByScope.get(scope) ?? null;
  }

  /** The tabs of `scope` on screen when it is shown, in tab order: the active one and those drawn beside it. */
  function visibleTabs(scope: string): readonly TerminalTab[] {
    return (tabsByScope.get(scope) ?? []).filter((tab) => isDrawn(scope, tab.id));
  }

  function isVisible(scope: string, tabId: number): boolean {
    return isDrawn(scope, tabId);
  }

  /**
   * What the surface of `scope` draws beside the active tab; empty when it
   * draws the active one only, or unmounts. A tab that comes on screen is read.
   */
  function setDrawn(scope: string, tabIds: readonly number[]): void {
    if (tabIds.length === 0) drawnByScope.delete(scope);
    else drawnByScope.set(scope, [...tabIds]);
    if (shownScope === undefined || shownScope === scope) markVisibleRead(scope);
    settlePendingCloses();
  }

  /** The scope comes on screen: every tab it draws is read. */
  function markVisibleRead(scope: string): void {
    for (const tab of visibleTabs(scope)) tab.hasUnread = false;
  }

  async function openTab(
    scope: string,
    cwd: string,
    onChunk: (tabId: number, chunk: string) => void,
    opts?: OpenTabOptions,
  ): Promise<TerminalTab> {
    const tabType = opts?.type ?? "shell";
    // Reactive: the PTY callbacks below change hasUnread, alive and sessionId
    // through this very object, and what shows them must update.
    const tab: TerminalTab = reactive({
      id: nextLocalId++,
      sessionId: -1,
      title: opts?.title ?? defaultTabTitle(tabType),
      titleManual: false,
      alive: true,
      exitCode: null,
      type: tabType,
      hasUnread: false,
      cwd,
      readOnly: opts?.readOnly ?? false,
      status: "unknown",
      statusSource: null,
      statusSince: Date.now(),
      agentSeen: tabType === "run" ? (opts?.agent ?? null) : tabType === "shell" || tabType === "setup" ? null : tabType,
      hooked: false,
    });
    // A new tab must not take a slot or a session a restored one owns. Only
    // while the restore runs: after it, the tab is listed in this very tick,
    // so a dispose right after the call still finds it.
    if (restoreWork && !restored.value) {
      const w = { scope, cwd, cancelled: false };
      waiting.add(w);
      try {
        await restoreWork;
      } finally {
        waiting.delete(w);
      }
      // Disposed meanwhile: like a tab closed during its spawn (Fix 3), the
      // caller gets it unlisted and dead, and no session is opened.
      // onExit too: runHookTab waits for it.
      // emitRemoved: its output (runHookTab's exit line) must not stay buffered.
      if (w.cancelled) {
        markExited(tab);
        emitRemoved(tab.id);
        opts?.onExit?.(null);
        return tab;
      }
    }
    const list = listFor(scope);
    list.push(tab);
    activeByScope.set(scope, tab.id);
    settlePendingCloses();
    // Taille initiale standard ; le panel re-fit au mount.
    // Route output by stable tab.id so chunks arriving before terminalOpen
    // resolves (and before sessionId is assigned) are never dropped.
    const wait = beforeSpawnWait(scope, cwd, tab);
    const done = wait ? wait.then(() => spawnInto(tab, list, scope, cwd, onChunk, opts)) : spawnInto(tab, list, scope, cwd, onChunk, opts);
    opening.set(tab.id, done);
    try {
      await done;
    } finally {
      opening.delete(tab.id);
    }
    return tab;
  }

  async function spawnInto(
    tab: TerminalTab,
    list: TerminalTab[],
    scope: string,
    cwd: string,
    onChunk: (tabId: number, chunk: string) => void,
    opts?: OpenTabOptions,
  ): Promise<void> {
    const tabType = tab.type;
    const onOutput = (chunk: string) => {
      if (isOffScreen(scope, tab.id)) tab.hasUnread = true;
      onChunk(tab.id, chunk);
    };
    const onExit: OnTerminalExit = (code, timedOutAfter) => {
      endLive(scope, tab, code);
      opts?.onExit?.(code, timedOutAfter);
    };
    spawnedAt.set(tab, Date.now());
    try {
      const sessionId = opts?.spawn
        ? await opts.spawn(onOutput, onExit)
        : await terminalOpen(
            cwd,
            {
              cols: 80,
              rows: 24,
              shell: opts?.shell || undefined,
              // Agent tabs ("claude"/"codex") launch as a first-class agent CLI,
              // never smuggled through the `shell` parameter.
              agent: tabType !== "shell" ? tabType : undefined,
              ...(opts?.resume ? { resume: opts.resume } : {}),
              ...(opts?.guarded && tabType !== "shell" ? { guarded: true } : {}),
              onExit,
            },
            onOutput,
          );

      // Fix 3 — Check if the tab was closed while we were awaiting the PTY spawn.
      // If closeTab() fired during the await window, it skipped terminalClose()
      // because sessionId was still -1. Now that we have the real sessionId, we
      // must clean up the orphaned PTY process.
      const stillExists = list.includes(tab);
      if (!stillExists) {
        await terminalClose(sessionId);
        return; // caller has the ref; the tab is already gone from the list
      }

      tab.sessionId = sessionId;
      // The quick-exit window counts from the session being up, not from
      // the request: a slow PTY or a cold CLI start must not use it up.
      // Set at the request too, for an exit that comes before this.
      if (tab.alive) spawnedAt.set(tab, Date.now());
      saveRecord();
    } catch (err) {
      // Fix 4 — PTY spawn failed (backend error, invalid cwd, PTY exhaustion, etc.).
      // Remove the ghost tab that was pushed before the await, so the UI doesn't
      // render a non-functional tab.
      dropFailed(scope, list, tab);
      throw err; // re-throw: openSession / runHookTab's callers (App.vue, TerminalSurface, WorkspaceBody) surface it
    }
  }

  /**
   * A live session ended. Announced first (the activity feed reads the tab
   * while it is listed); then a clean exit (code 0) closes the tab once it
   * has been seen and is left (see `pendingClose`): an agent that quit leaves
   * an empty screen behind (QA 2026-12-11), but its last lines, such as
   * `claude --resume <id>`, stay readable until then (Laurent, 2026-12-14:
   * on screen too, the tab closes when left). A failed or killed session stays, to
   * read its error and code; so does one that exited right after it started
   * (see `spawnedAt`), and a hook tab, its output being the point. The
   * session has already ended: the backend dropped it before delivering the
   * exit, so `closeTab`'s `terminalClose` finds nothing to signal (what the
   * program left running in the background keeps running).
   */
  function endLive(scope: string, tab: TerminalTab, code: number | null): void {
    exitLive(scope, tab, code);
    const started = spawnedAt.get(tab);
    const quick = started !== undefined && Date.now() - started < QUICK_EXIT_MS;
    if (code !== 0 || quick || tab.type === "setup" || tab.type === "run" || !tabsByScope.get(scope)?.includes(tab)) return;
    addPending(scope, tab);
  }

  async function closeTab(scope: string, tabId: number): Promise<void> {
    const list = listFor(scope);
    const idx = list.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    const [tab] = list.splice(idx, 1);
    tab.alive = false;
    // Before the await: a second close meanwhile (a quick second Cmd+W) must
    // find the next tab active, not this one.
    if (activeByScope.get(scope) === tabId) {
      activeByScope.set(scope, nextActive(scope, list));
    }
    dropPending(tab);
    settlePendingCloses();
    emitRemoved(tab.id);
    saveRecord();
    if (tab.sessionId >= 0) {
      await terminalClose(tab.sessionId);
    }
    // sessionId === -1 means openTab is still awaiting terminalOpen. The "Fix 3"
    // guard inside openTab detects that the tab is gone from the list and calls
    // terminalClose once the sessionId arrives. No extra bookkeeping needed here —
    // `tab` is still referenced by openTab's closure even after being spliced.
  }

  function setActive(scope: string, tabId: number): void {
    activeByScope.set(scope, tabId);
    settlePendingCloses();
    saveRecord();
  }

  /**
   * Puts a tab before `before`, or last. In place, as an open in progress holds
   * the list; in one splice, so no watcher sees the list without the tab.
   */
  function moveTab(scope: string, tabId: number, before: number | null): void {
    const list = listFor(scope);
    const tab = list.find((t) => t.id === tabId);
    if (!tab || before === tabId) return;
    const next = list.filter((t) => t !== tab);
    const at = before === null ? -1 : next.findIndex((t) => t.id === before);
    next.splice(at < 0 ? next.length : at, 0, tab);
    if (next.every((t, i) => t === list[i])) return;
    list.splice(0, list.length, ...next);
    saveRecord();
  }

  function renameTab(scope: string, tabId: number, title: string): void {
    const tab = listFor(scope).find((t) => t.id === tabId);
    if (tab) {
      tab.title = title;
      tab.titleManual = true;
      saveRecord();
    }
  }

  function setTitleFromShell(scope: string, tabId: number, title: string): void {
    const tab = listFor(scope).find((t) => t.id === tabId);
    if (tab && !tab.titleManual && title.trim()) {
      tab.title = title;
      saveRecord();
    }
  }

  /**
   * Lists a tab for a session the backend already holds (after a window
   * reload) and attaches it: its buffer arrives first, flagged as a replay,
   * then live output, or its exit for an ended session. Rejects, the tab
   * removed, when the session is gone.
   */
  async function attachSession(
    scope: string,
    info: TerminalSessionInfo,
    look: { type: TerminalTabType; title?: string; titleManual?: boolean; readOnly?: boolean; agentSeen?: unknown },
    onChunk: (tabId: number, chunk: string, replay: boolean) => void,
    opts?: { activate?: boolean },
  ): Promise<TerminalTab> {
    const tab: TerminalTab = reactive({
      id: nextLocalId++,
      sessionId: info.id,
      title: look.title ?? defaultTabTitle(look.type),
      titleManual: look.titleManual ?? false,
      alive: true,
      exitCode: null,
      type: look.type,
      hasUnread: false,
      cwd: info.cwd,
      readOnly: look.readOnly ?? false,
      status: "unknown",
      statusSource: null,
      statusSince: Date.now(),
      // The session's own agent, else the one seen in the tab before the
      // reload (read back from sessionStorage: checked, not trusted).
      agentSeen: [info.kind, look.agentSeen].find((k): k is AgentType => AGENT_KINDS.includes(k as string)) ?? null,
      hooked: false,
      replaySize: info.cols > 0 && info.rows > 0 ? { cols: info.cols, rows: info.rows } : undefined,
    });
    const list = listFor(scope);
    list.push(tab);
    if (info.alive) spawnedAt.set(tab, Date.now());
    // Keeps "a scope has an active tab exactly when it has tabs".
    if (opts?.activate || activeByScope.get(scope) == null) activeByScope.set(scope, tab.id);
    settlePendingCloses();
    saveRecord();
    const done = terminalAttach(
      info.id,
      {
        // A session that had ended before the reload is not a new exit.
        // `info.alive` is the list snapshot: a session that ends between the
        // list and the attach is announced (the previous page never saw that exit).
        // One that had ended before the reload stays as it is: a tab waiting
        // to be seen and one kept on purpose (a quick exit) cannot be told
        // apart, as `pendingClose` is not saved (ROADMAP follow-up).
        onExit: (code) => (info.alive ? endLive(scope, tab, code) : markExited(tab, code)),
        // Output seen before the reload: no unread dot.
        onReplay: (chunk) => onChunk(tab.id, chunk, true),
      },
      (chunk) => {
        if (isOffScreen(scope, tab.id)) tab.hasUnread = true;
        onChunk(tab.id, chunk, false);
      },
    );
    opening.set(tab.id, done);
    try {
      await done;
    } catch (err) {
      dropFailed(scope, list, tab);
      throw err;
    } finally {
      opening.delete(tab.id);
    }
    return tab;
  }

  function beginRestore(work: Promise<unknown>): void {
    restoreWork = work.then(
      () => true,
      () => false,
    ).then((ok) => {
      restored.value = true;
      // The restored tabs, minus the sessions that were gone. A failed
      // restore keeps the old record: a later reload may still use it.
      if (ok) saveRecord();
    });
  }

  function whenRestored(): Promise<void> {
    return restoreWork ?? Promise.resolve();
  }

  function setUnclaimed(list: readonly TerminalSessionInfo[]): void {
    unclaimed.value = [...list];
  }

  function takeUnclaimed(id: number): TerminalSessionInfo | null {
    const info = unclaimed.value.find((i) => i.id === id) ?? null;
    if (info) unclaimed.value = unclaimed.value.filter((i) => i !== info);
    return info;
  }

  function tabBySession(sessionId: number): { scope: string; tab: TerminalTab } | null {
    for (const [scope, list] of tabsByScope) {
      const tab = list.find((t) => t.sessionId === sessionId);
      if (tab) return { scope, tab };
    }
    return null;
  }

  async function disposeScope(scope: string): Promise<void> {
    cancelWaiting((w) => w.scope === scope);
    const t = debounceTimers.get(scope);
    if (t) { clearTimeout(t); debounceTimers.delete(scope); }
    firstPendingAt.delete(scope);
    const list = listFor(scope);
    // Emptied in place: a tab still spawning checks this very array once its
    // PTY is up, and closes it when gone (openTab's Fix 3) — we wait for that.
    const tabs = list.splice(0);
    activeByScope.set(scope, null);
    settlePendingCloses();
    saveRecord();
    // Independent IPC calls — close all sessions concurrently.
    const closed = await Promise.allSettled(
      tabs.map((tab) => (tab.sessionId >= 0 ? terminalClose(tab.sessionId) : undefined)),
    );
    await Promise.all(tabs.map((tab) => opening.get(tab.id)?.catch(() => {})));
    // A session that could not be closed stays listed: it still runs, and
    // whoever disposed the scope must not act as if it were gone.
    const kept = tabs.filter((_, i) => closed[i].status === "rejected");
    for (const tab of tabs) if (!kept.includes(tab)) emitRemoved(tab.id);
    if (kept.length > 0) {
      list.push(...kept.filter((tab) => !list.includes(tab)));
      activeByScope.set(scope, list[list.length - 1].id);
      settlePendingCloses();
      saveRecord();
      throw (closed.find((r) => r.status === "rejected") as PromiseRejectedResult).reason;
    }
  }

  /**
   * Close every tab opened in `root` or under it (a worktree's path), in any
   * scope, waiting for tabs still opening — like `disposeScope`, but by the
   * tabs' own directory rather than the scope they are listed under.
   */
  async function disposeCwd(root: string): Promise<void> {
    cancelWaiting((w) => isUnderPath(w.cwd, root));
    const closing: Promise<unknown>[] = [];
    for (const [scope, list] of tabsByScope) {
      // Removed in place: a tab still spawning checks this very array once
      // its PTY is up, and closes it when gone (openTab's Fix 3).
      const gone = list.filter((tab) => isUnderPath(tab.cwd, root));
      if (gone.length === 0) continue;
      for (const tab of gone) list.splice(list.indexOf(tab), 1);
      const active = activeByScope.get(scope);
      if (gone.some((tab) => tab.id === active)) {
        activeByScope.set(scope, nextActive(scope, list));
      }
      settlePendingCloses();
      for (const tab of gone) {
        emitRemoved(tab.id);
        if (tab.sessionId >= 0) closing.push(terminalClose(tab.sessionId));
        const pending = opening.get(tab.id);
        if (pending) closing.push(pending.catch(() => {}));
      }
      saveRecord();
    }
    await Promise.all(closing);
  }

  /** Tabs with a live session, across all scopes. */
  function liveCount(): number {
    let n = 0;
    for (const list of tabsByScope.values()) {
      for (const tab of list) if (tab.alive) n++;
    }
    return n;
  }

  /** `disposeScope` on every scope that has tabs. */
  async function disposeAll(): Promise<void> {
    cancelWaiting(() => true);
    const scopes = [...tabsByScope].filter(([, list]) => list.length > 0).map(([scope]) => scope);
    await Promise.all(scopes.map((scope) => disposeScope(scope)));
  }

  function setShownScope(scope: string | null | undefined): void {
    shownScope = scope;
    settlePendingCloses();
  }

  function notifyOutput(scope: string): void {
    const now = Date.now();
    const pendingSince = firstPendingAt.get(scope);
    if (pendingSince === undefined) {
      firstPendingAt.set(scope, now);
    } else if (now - pendingSince >= MAX_WAIT_MS) {
      // Output has been flowing past the max wait — fire now instead of
      // rescheduling, so a continuous stream can't starve the refresh forever.
      const prev = debounceTimers.get(scope);
      if (prev) clearTimeout(prev);
      debounceTimers.delete(scope);
      firstPendingAt.delete(scope);
      mutationHandler?.(scope);
      return;
    }
    const prev = debounceTimers.get(scope);
    if (prev) clearTimeout(prev);
    debounceTimers.set(
      scope,
      setTimeout(() => {
        debounceTimers.delete(scope);
        firstPendingAt.delete(scope);
        mutationHandler?.(scope);
      }, DEBOUNCE_MS),
    );
  }

  function setMutationHandler(cb: (scope: string) => void): void {
    mutationHandler = cb;
  }

  function markRead(scope: string, tabId: number): void {
    const tab = listFor(scope).find((t) => t.id === tabId);
    if (tab) tab.hasUnread = false;
  }

  function write(sessionId: number, data: string) {
    return terminalWrite(sessionId, data);
  }

  function resize(sessionId: number, cols: number, rows: number) {
    return terminalResize(sessionId, cols, rows);
  }

  return {
    tabsFor,
    hasTabs,
    isLive,
    rememberRepo,
    repoOf,
    scopesOf,
    activeTabId,
    visibleTabs,
    isVisible,
    setDrawn,
    markVisibleRead,
    openTab,
    attachSession,
    beginRestore,
    whenRestored,
    restored: restored as Readonly<Ref<boolean>>,
    unclaimed: unclaimed as Readonly<ShallowRef<readonly TerminalSessionInfo[]>>,
    setUnclaimed,
    takeUnclaimed,
    closeTab,
    setActive,
    moveTab,
    renameTab,
    setTitleFromShell,
    tabBySession,
    disposeScope,
    disposeCwd,
    disposeAll,
    liveCount,
    setShownScope,
    notifyOutput,
    setMutationHandler,
    write,
    resize,
    markRead,
    terminalFocused: terminalFocused as Ref<boolean>,
  };
}

/** Test-only helper: simulates a PTY chunk arriving for a tab.
 * Used in tests to trigger the hasUnread path without a real PTY.
 */
export function simulateChunkForTab(scope: string, tabId: number): void {
  if (isOffScreen(scope, tabId)) {
    const tab = listFor(scope).find((t) => t.id === tabId);
    if (tab) tab.hasUnread = true;
  }
}
