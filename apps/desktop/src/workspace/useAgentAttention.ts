// OS notifications and the tray for agent status: a Claude Code session that
// waits while its task is out of sight or the window is in the background, and
// the tray menu (macOS, Windows) listing what waits and what works. Imported by
// WorkspaceBody (a lazy chunk), never by the main chunk.
import { watch } from "vue";
import { onStatusChange } from "../composables/useAgentStatus";
import type { TerminalTab } from "../composables/useTerminalSessions";
import { onTrayEvent, traySetTasks, type TrayEvent, type TrayLabels, type TrayTask } from "../utils/backend-agent";
import { tw } from "../utils/workspaceStrings";
import { notificationFor } from "./agentAttention";

/** A burst of status changes rebuilds the tray menu once. */
export const TRAY_SYNC_MS = 300;

export interface AgentNotificationDeps {
  label(scope: string): string | null;
  shownScope(): string | null;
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

/** Starts the notifications and the tray; returns the stop function. */
export function startAgentNotifications(deps: AgentNotificationDeps): () => void {
  // One flag per tab for the current waiting episode; it dies with the tab.
  const notified = new WeakMap<TerminalTab, boolean>();
  const offStatus = onStatusChange((c) => {
    const next = c.tab.status;
    // A tab that left both waiting states starts a new episode.
    if (next !== "blocked" && next !== "yourTurn") notified.delete(c.tab);
    // Exits are not emitted: read the tab itself.
    if (!c.tab.alive || next === "exited") return;
    const kind = notificationFor(
      { prev: c.prev, next, source: c.event ? "hook" : null },
      {
        enabled: deps.enabled(),
        focused: deps.focused(),
        shown: deps.shownScope() === c.scope,
        notified: notified.get(c.tab) === true,
      },
    );
    if (!kind) return;
    const label = deps.label(c.scope);
    if (label === null) return;
    notified.set(c.tab, true);
    const body = kind === "blocked" ? c.event?.message || tw("notify.blockedBody") : tw("notify.yourTurnBody");
    deps.notify(tw(kind === "blocked" ? "notify.blocked" : "notify.yourTurn", label), body);
  });

  // ─── Tray: the list, sent debounced and only when it changed ─────────
  let lastSent: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const sync = () => {
    timer = null;
    const tasks = deps.trayTasks();
    const labels = deps.trayLabels();
    const payload = JSON.stringify([tasks, labels]);
    if (payload === lastSent) return;
    lastSent = payload;
    traySetTasks(tasks, labels).catch((err) => {
      // Sent again with the next change.
      lastSent = null;
      console.error("[tray] update failed", err);
    });
  };
  const schedule = () => {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(sync, TRAY_SYNC_MS);
  };
  const stopWatch = watch(() => [deps.trayTasks(), deps.trayLabels()], schedule, { flush: "sync", immediate: true });

  /** Mark all as read: no tab keeps unread output, your-turn tabs go idle; a blocked one still waits. */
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
    stopWatch();
    if (timer !== null) clearTimeout(timer);
    timer = null;
    offTray?.();
    offTray = null;
  };
}
