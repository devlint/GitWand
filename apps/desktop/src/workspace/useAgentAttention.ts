// OS notifications and the tray for agent status: a Claude Code session that
// waits while its task is out of sight or the window is in the background, and
// the tray menu (macOS, Windows) listing what waits and what works. Imported by
// WorkspaceBody (a lazy chunk), never by the main chunk.
import { effect, stop as stopEffect } from "vue";
import { onStatusChange, type StatusChange } from "../composables/useAgentStatus";
import type { TerminalTab } from "../composables/useTerminalSessions";
import { onTrayEvent, traySetTasks, type TrayEvent, type TrayLabels, type TrayTask } from "../utils/backend-agent";
import { firstLine, stripHidden } from "../utils/agentPermissions";
import { tw } from "../utils/workspaceStrings";
import { notificationFor } from "./agentAttention";

/** An OSC 7501 notification for a tab within this long of the previous one for that tab is skipped. */
export const OSC_NOTIFY_COOLDOWN_MS = 10_000;
/** A burst of status changes rebuilds the tray menu once. */
export const TRAY_SYNC_MS = 300;
/** ...but a continual stream of changes still syncs this often. */
export const TRAY_MAX_WAIT_MS = 1000;

export interface AgentNotificationDeps {
  label(scope: string): string | null;
  shownScope(): string | null;
  /** The tab on screen for a task; another tab of the shown task is out of sight. */
  activeTabId(scope: string): number | null;
  enabled(): boolean;
  focused(): boolean;
  notify(title: string, body: string): void;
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

/** Starts the notifications and the tray; returns the stop function. */
export function startAgentNotifications(deps: AgentNotificationDeps): () => void {
  // One flag per tab for the current waiting episode; it dies with the tab.
  const notified = new WeakMap<TerminalTab, boolean>();
  // When each tab last notified from OSC: an agent's own reports are rate-limited.
  const lastOscNotify = new WeakMap<TerminalTab, number>();
  const offStatus = onStatusChange((c) => {
    const next = c.tab.status;
    // A tab that left both waiting states starts a new episode.
    if (next !== "blocked" && next !== "yourTurn") notified.delete(c.tab);
    // Replayed output after a window reload: the previous page had its chance
    // to notify this waiting state, so it counts as notified, and the same
    // state seen live next does not notify either.
    if (c.replay) {
      if (next === "blocked" || next === "yourTurn") notified.set(c.tab, true);
      return;
    }
    // Exits are not emitted: read the tab itself.
    if (!c.tab.alive || next === "exited") return;
    const kind = notificationFor(
      { prev: c.prev, next, source: c.source },
      {
        enabled: deps.enabled(),
        focused: deps.focused(),
        shown: deps.shownScope() === c.scope && deps.activeTabId(c.scope) === c.tab.id,
        notified: notified.get(c.tab) === true,
      },
    );
    if (!kind) return;
    const now = Date.now();
    if (c.source === "osc") {
      const last = lastOscNotify.get(c.tab);
      if (last !== undefined && now - last < OSC_NOTIFY_COOLDOWN_MS) return;
    }
    const label = deps.label(c.scope);
    if (label === null) return;
    notified.set(c.tab, true);
    if (c.source === "osc") lastOscNotify.set(c.tab, now);
    const body = kind === "blocked" ? blockedBody(c) : tw("notify.yourTurnBody");
    deps.notify(tw(kind === "blocked" ? "notify.blocked" : "notify.yourTurn", label), body);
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
    stopEffect(read);
    if (timer !== null) clearTimeout(timer);
    timer = null;
    offTray?.();
    offTray = null;
  };
}
