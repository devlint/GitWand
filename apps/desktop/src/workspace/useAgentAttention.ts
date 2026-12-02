// OS notifications for agent status: a Claude Code session that waits while
// its task is out of sight or the window is in the background. Lazy: imported
// dynamically by WorkspaceBody, since useAgentStatus stays out of the main chunk.
import { onStatusChange } from "../composables/useAgentStatus";
import type { TerminalTab } from "../composables/useTerminalSessions";
import { tw } from "../utils/workspaceStrings";
import { notificationFor } from "./agentAttention";

export interface AgentNotificationDeps {
  label(scope: string): string | null;
  shownScope(): string | null;
  enabled(): boolean;
  focused(): boolean;
  notify(title: string, body: string): void;
}

/** Starts the notifications; returns the stop function. */
export function startAgentNotifications(deps: AgentNotificationDeps): () => void {
  // One flag per tab for the current waiting episode; it dies with the tab.
  const notified = new WeakMap<TerminalTab, boolean>();
  return onStatusChange((c) => {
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
    const body = kind === "blocked" ? c.event?.message || tw("notify.blockedBody") : "";
    deps.notify(tw(kind === "blocked" ? "notify.blocked" : "notify.yourTurn", label), body);
  });
}
