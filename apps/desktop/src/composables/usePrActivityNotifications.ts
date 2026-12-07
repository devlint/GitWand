import { onMounted } from "vue";
import type { WorkspaceRepo } from "../utils/backend";
import { t } from "./useI18n";
import { useLaunchpadPoller } from "./useLaunchpadPoller";
import { useLaunchpadPrs, type PrWithRepo } from "./useLaunchpadPrs";
import { diffLaunchpad, isBotAuthor, type LaunchpadEvent } from "./useLaunchpadNotifications";
import { useLogs } from "./useLogs";
import { osNotify } from "./useOsNotification";
import { useSettings, type AppSettings } from "./useSettings";

/** Granularity + "by people" gate for a single event. */
export function notifyEventAllowed(
  ev: LaunchpadEvent,
  s: Pick<AppSettings, "notificationLevel" | "notificationsByPeople">,
): boolean {
  const level = s.notificationLevel;
  if (level === "none") return false;
  if (s.notificationsByPeople && isBotAuthor(ev.author)) return false;
  if (level === "all") return true;
  if (level === "reviews") {
    return ev.kind === "review-requested" || ev.kind === "review-decided" || ev.kind === "new-comment";
  }
  if (level === "ci") {
    return ev.kind === "ci-flip" && ev.detail === "FAILURE";
  }
  return false;
}

/** Localised one-line body for an event. */
export function notifyBody(ev: LaunchpadEvent): string {
  switch (ev.kind) {
    case "new-pr": return t("notify.newPr", ev.prNumber, ev.prTitle);
    case "closed": return t("notify.closed", ev.prNumber, ev.prTitle);
    case "ci-flip": return t("notify.ciFlip", ev.detail ?? "", ev.prNumber, ev.prTitle);
    case "review-requested": return t("notify.reviewRequested", ev.prNumber, ev.prTitle);
    case "review-decided": return t("notify.reviewDecided", ev.detail ?? "", ev.prNumber, ev.prTitle);
    case "new-comment": return t("notify.newComment", ev.prNumber, ev.prTitle);
  }
  return ev.prTitle;
}

/** A repository of the tick's poll; `ok`: its PRs were fetched. */
export type PolledRepo = { repoPath: string; ok: boolean };

/**
 * PR Activity Notifications (v2.16), shared by both interfaces: background
 * poll → snapshot diff → an entry in the app log (Settings › Logs) and, when
 * the window is hidden, a native OS notification. A dedicated poller (not
 * useRepoPoller, which pauses when hidden) keeps running in the background;
 * in the foreground the snapshot just advances. Starts on mount, stops on
 * unmount (useLaunchpadPoller).
 */
export function usePrActivityNotifications(opts: {
  /** The repositories to poll: the open repository tabs. */
  repos: () => WorkspaceRepo[];
  isOffline: () => boolean;
  /** Replaces the default gate (the workspace has its own). */
  isEnabled?: () => boolean;
  /** Receives the allowed events (already logged); then no OS notification here, the receiver echoes. */
  onEvents?: (events: LaunchpadEvent[], prs: readonly PrWithRepo[], polled: readonly PolledRepo[]) => void;
}) {
  const { settings } = useSettings();
  const { allPrs, refresh, repos: fetched } = useLaunchpadPrs();
  const { log } = useLogs();

  const poller = useLaunchpadPoller({
    isEnabled: opts.isEnabled ?? (() =>
      // Skip work when the Launchpad has been removed from the dock — the user
      // opted out of that surface, so there's no reason to spend a cross-repo PR
      // poll (and GitHub quota) on its notifications.
      !settings.value.dockHideLaunchpad &&
      settings.value.notifications &&
      settings.value.notificationLevel !== "none" &&
      !opts.isOffline()),
    onTick: async () => {
      const repos = opts.repos();
      // No repository: the sink's memory is not refreshed, harmless (nothing to route).
      if (repos.length === 0) return;
      await refresh(repos);
      const events = diffLaunchpad(allPrs.value);
      const polled = fetched.value.map((r) => ({ repoPath: r.repoPath, ok: r.error === null }));
      // The sink also needs the call with no event: it remembers the PRs.
      if (events.length === 0) {
        opts.onEvents?.([], allPrs.value, polled);
        return;
      }
      // Emit OS notifications only when the window is in the background.
      const hidden = typeof document !== "undefined" && document.hidden;
      const allowed: LaunchpadEvent[] = [];
      for (const ev of events) {
        if (!notifyEventAllowed(ev, settings.value)) continue;
        const body = notifyBody(ev);
        log("info", `${ev.repoName}: ${body}`, "notifications");
        if (opts.onEvents) allowed.push(ev);
        else if (hidden) void osNotify(ev.repoName, body);
      }
      opts.onEvents?.(allowed, allPrs.value, polled);
    },
  });

  onMounted(() => poller.start());
  return poller;
}
