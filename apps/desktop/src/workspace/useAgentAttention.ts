// OS notifications and the tray for agent status: a Claude Code session that
// waits while its task is out of sight or the window is in the background, and
// the tray menu (macOS, Windows) listing what waits and what works. Imported by
// WorkspaceBody (a lazy chunk), never by the main chunk.
import { effect, stop as stopEffect } from "vue";
import { onStatusChange, type StatusChange } from "../composables/useAgentStatus";
import { onTabExit, type TerminalTab } from "../composables/useTerminalSessions";
import { onTrayEvent, traySetTasks, type TrayEvent, type TrayLabels, type TrayTask } from "../utils/backend-agent";
import { firstLine, stripHidden } from "../utils/agentPermissions";
import { tw } from "../utils/workspaceStrings";
import { agentEntryFor, notificationFor } from "./agentAttention";
import type { NewEntry } from "./activityFeed";
import type { RunOrigin } from "./runRecords";

/** An OSC 7501 entry (and its notification) for a tab within this long of the previous one for that tab is skipped. */
export const OSC_NOTIFY_COOLDOWN_MS = 10_000;
/** A burst of status changes rebuilds the tray menu once. */
export const TRAY_SYNC_MS = 300;
/** ...but a continual stream of changes still syncs this often. */
export const TRAY_MAX_WAIT_MS = 1000;

export interface AgentNotificationDeps {
  label(scope: string): string | null;
  shownScope(): string | null;
  /** The task's terminal draws this tab; another tab of the shown task is out of sight. */
  isVisible(scope: string, tabId: number): boolean;
  enabled(): boolean;
  focused(): boolean;
  notify(title: string, body: string): void;
  /** Adds an activity feed entry. */
  record(entry: NewEntry): void;
  /** The agent a tab runs, as the feed names it. */
  agentName(scope: string, tab: TerminalTab): string;
  /** The repository of a task; null when the scope is not a known task. */
  repoOf(scope: string): string | null;
  /**
   * How a background run's process ended, for its feed entry: the outcome and
   * its sentence ("Done in 4 turns"). Optional: a shell without runs has none.
   */
  runExit?(scope: string, tab: TerminalTab, code: number | null): { outcome: string; sentence: string };
  /**
   * What started a run tab (its run record's origin). A Bot's run names the Bot
   * when it waits on a card and when it ends (B5): nobody started it by hand.
   */
  runOrigin?(tab: TerminalTab): RunOrigin | null;
  /** What the tray lists (reactive: a change is sent, debounced). */
  trayTasks(): TrayTask[];
  trayLabels(): TrayLabels;
  /** Every tab of the workspace's tasks: what Mark all as read clears. */
  tabs(): Iterable<TerminalTab>;
  /** A task picked in the tray: select it and bring that tab up. */
  onSelect(taskPath: string, tabId: number): void;
  onSettings(): void;
}

/**
 * The first line of an agent's OSC message as plain text: a lone CR, U+2028
 * or U+2029 ends it too, invisible and control characters go, then trimmed, at most 200 characters.
 */
function oscLine(msg: string): string {
  return stripHidden(msg.split(/\r\n|[\r\n\u2028\u2029]/, 1)[0] ?? "")
    .trim()
    .slice(0, 200);
}

/**
 * The body of a "blocked" notification: the first line of what the agent said,
 * at most 200 characters (a PermissionRequest's message is "<tool>: <summary>",
 * maybe 500 chars over several lines), else the generic text.
 */
function blockedBody(c: StatusChange): string {
  let message: string | undefined;
  if (c.source === "osc") message = c.message ? oscLine(c.message) : undefined;
  else if (c.event?.event === "PermissionRequest" && c.event.message) message = firstLine(c.event.message);
  else message = c.event?.message;
  return message || tw("notify.blockedBody");
}

/** The Bot that started a run tab, if any. */
function botNameOf(deps: AgentNotificationDeps, tab: TerminalTab): string | null {
  if (tab.type !== "run" || !deps.runOrigin) return null;
  const origin = deps.runOrigin(tab);
  return origin?.kind === "bot" ? origin.botName : null;
}

/** The session id an entry keeps, when the tab has one. */
function sessionOf(tab: TerminalTab): { sessionId?: number } {
  return typeof tab.sessionId === "number" && tab.sessionId >= 0 ? { sessionId: tab.sessionId } : {};
}

/**
 * Starts the activity feed entries for agents, their OS notifications and
 * the tray; returns the stop function.
 */
export function startAgentNotifications(deps: AgentNotificationDeps): () => void {
  // One flag per tab for the current waiting episode; it dies with the tab.
  // `recorded`: the episode has its feed entry; `notified`: its OS notification.
  const recorded = new WeakMap<TerminalTab, boolean>();
  const notified = new WeakMap<TerminalTab, boolean>();
  // When each tab last made an OSC entry: an agent's own reports are rate-limited.
  const lastOscNotify = new WeakMap<TerminalTab, number>();
  const offStatus = onStatusChange((c) => {
    const next = c.tab.status;
    // A tab that left both waiting states starts a new episode.
    if (next !== "blocked" && next !== "yourTurn") {
      recorded.delete(c.tab);
      notified.delete(c.tab);
    }
    // Replayed output after a window reload: the previous page had its chance
    // to record and notify this waiting state, so it counts as both, and the
    // same state seen live next does neither.
    if (c.replay) {
      if (next === "blocked" || next === "yourTurn") {
        recorded.set(c.tab, true);
        notified.set(c.tab, true);
      }
      return;
    }
    // Exits are not emitted: read the tab itself.
    if (!c.tab.alive || next === "exited") return;
    // The entry first; only a change that made one may be echoed to the OS.
    const entry = agentEntryFor({ next, source: c.source }, { recorded: recorded.get(c.tab) === true });
    if (!entry) return;
    const now = Date.now();
    if (c.source === "osc") {
      const last = lastOscNotify.get(c.tab);
      if (last !== undefined && now - last < OSC_NOTIFY_COOLDOWN_MS) return;
    }
    const label = deps.label(c.scope);
    const repoPath = deps.repoOf(c.scope);
    if (label === null || repoPath === null) return;
    recorded.set(c.tab, true);
    if (c.source === "osc") lastOscNotify.set(c.tab, now);
    const name = deps.agentName(c.scope, c.tab);
    const isRun = c.tab.type === "run";
    // A Bot's run waiting on a card waits for a person (B5): the entry names the Bot.
    const bot = isRun && entry === "blocked" ? botNameOf(deps, c.tab) : null;
    deps.record({
      kind: entry,
      repoPath,
      taskPath: c.scope,
      title: isRun
        ? entry === "blocked"
          ? bot !== null
            ? tw("feed.botRunBlocked", bot)
            : tw("feed.runBlocked", name)
          : c.message
            ? tw("feed.runYourTurn", name, c.message)
            : tw("feed.runYourTurnBare", name)
        : tw(entry === "blocked" ? "feed.blocked" : "feed.yourTurn", name),
      body: label,
      ...sessionOf(c.tab),
    });
    const kind = notificationFor(
      { prev: c.prev, next, source: c.source },
      {
        enabled: deps.enabled(),
        focused: deps.focused(),
        shown: deps.shownScope() === c.scope && deps.isVisible(c.scope, c.tab.id),
        notified: notified.get(c.tab) === true,
      },
    );
    if (!kind) return;
    notified.set(c.tab, true);
    // A run's turn ends with its own sentence ("Done in 4 turns") when it has one.
    const yourTurnTitle = isRun ? tw("notify.runYourTurn", label) : tw("notify.yourTurn", label);
    const body = kind === "blocked" ? blockedBody(c) : isRun && c.message ? firstLine(c.message) : tw("notify.yourTurnBody");
    // A Bot's run on a card is named as its feed line names it (B5).
    const blockedTitle = bot !== null ? tw("notify.botRunBlocked", label, bot) : tw("notify.blocked", label);
    deps.notify(kind === "blocked" ? blockedTitle : yourTurnTitle, body);
  });

  // An agent tab whose process ended by itself (a tab the user closed is not
  // announced): an entry, never an OS notification.
  const offExit = onTabExit((scope, tab, code) => {
    if (!tab.agentSeen) return;
    const label = deps.label(scope);
    const repoPath = deps.repoOf(scope);
    if (label === null || repoPath === null) return;
    const name = deps.agentName(scope, tab);
    if (tab.type === "run" && deps.runExit) {
      // A background run: how it ended says more than the exit code ("stopped" is not a failure to read about).
      const { outcome, sentence } = deps.runExit(scope, tab, code);
      const bot = botNameOf(deps, tab);
      deps.record({
        kind: outcome === "stopped" || outcome === "crashed" || outcome === "error" ? "agent-failed" : "agent-finished",
        repoPath,
        taskPath: scope,
        title:
          bot !== null
            ? // Stopped or crashed after a turn: the last turn's sentence ("Done in 4 turns") is not how it ended.
              tw(
                "feed.botRunEnded",
                bot,
                outcome === "stopped" ? tw("run.exitStopped") : outcome === "crashed" ? tw("run.exitCrashed") : sentence,
              )
            : outcome === "stopped"
            ? tw("feed.runStopped", name)
            : outcome === "crashed"
              ? tw("feed.runCrashed", name)
              : tw("feed.runEnded", name, sentence),
        body: label,
        ...sessionOf(tab),
      });
      return;
    }
    deps.record({
      kind: code === 0 ? "agent-finished" : "agent-failed",
      repoPath,
      taskPath: scope,
      title:
        code === 0
          ? tw("feed.agentFinished", name)
          : code === null
            ? tw("feed.agentKilled", name)
            : tw("feed.agentFailed", name, code),
      body: label,
      ...sessionOf(tab),
    });
  });

  // ─── Tray: the list, sent debounced and only when it changed ─────────
  let lastSent: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** When the first change not yet sent came: a stream of changes still syncs every TRAY_MAX_WAIT_MS. */
  let pendingSince: number | null = null;
  // An effect with a scheduler: a change only calls `schedule`; the list is
  // computed (and its dependencies tracked again) when the timer fires, not on
  // every change. Vue runs it once here, to track the first dependencies.
  const read = effect(() => [deps.trayTasks(), deps.trayLabels()] as const, { scheduler: () => schedule() });
  const sync = () => {
    timer = null;
    pendingSince = null;
    const [tasks, labels] = read();
    const payload = JSON.stringify([tasks, labels]);
    if (payload === lastSent) return;
    lastSent = payload;
    traySetTasks(tasks, labels).catch((err) => {
      // Sent again with the next change.
      lastSent = null;
      console.error("[tray] update failed", err);
    });
  };
  function schedule() {
    const now = Date.now();
    if (pendingSince === null) pendingSince = now;
    if (timer !== null) clearTimeout(timer);
    const delay = Math.max(0, Math.min(TRAY_SYNC_MS, pendingSince + TRAY_MAX_WAIT_MS - now));
    timer = setTimeout(sync, delay);
  }
  // The first list goes out too, even empty: the workspace creates the tray.
  schedule();

  /**
   * Mark all as read: no tab keeps unread output, your-turn tabs go idle; a
   * blocked one still waits. Written on the tabs directly, on purpose: no
   * status change is emitted (only this module's episode flags listen to one).
   */
  const markAllRead = () => {
    const now = Date.now();
    for (const tab of deps.tabs()) {
      tab.hasUnread = false;
      if (tab.status === "yourTurn") {
        tab.status = "idle";
        tab.statusSince = now;
        recorded.delete(tab);
        notified.delete(tab);
      }
    }
  };
  const onEvent = (e: TrayEvent) => {
    if (e.kind === "select") deps.onSelect(e.taskPath, e.tabId);
    else if (e.kind === "markAllRead") markAllRead();
    else deps.onSettings();
  };
  let stopped = false;
  let offTray: (() => void) | null = null;
  onTrayEvent(onEvent).then(
    (off) => {
      if (stopped) off();
      else offTray = off;
    },
    (err) => console.error("[tray] listen failed", err),
  );

  return () => {
    stopped = true;
    offStatus();
    offExit();
    stopEffect(read);
    if (timer !== null) clearTimeout(timer);
    timer = null;
    offTray?.();
    offTray = null;
  };
}
