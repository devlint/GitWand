/**
 * "Send to agent" from the workspace's PR view (v4, slice 15): what
 * `WorkspaceBody` provides under `PR_SEND_KEY`.
 *
 * The target is the task's live agent tab used last (`agentTabIn`, with one
 * tracker over every task path), looked up again at click time. A send pastes
 * the formatted unresolved threads through the task's `TerminalSurface`
 * (`pasteText`: the terminal's own paste, never a raw PTY write, never a
 * submit), after switching the task to Session on that tab. It changes
 * nothing on the forge. A send that pastes nothing sets `error`, which the
 * next send (or another task's PR view) clears. A send while one runs (a
 * double click) is ignored; with no agent tab or no surface, nothing is
 * switched and the failure line shows.
 */
import { computed, nextTick, ref, watch, type InjectionKey, type Ref } from "vue";
import type { PrSendToAgent } from "../composables/usePrPane";
import type { TerminalTab } from "../composables/useTerminalSessions";
import type { PrReviewComment } from "../utils/backend-pr";
import { tw } from "../utils/workspaceStrings";
import { formatReviewForAgent, sendableThreads } from "./agentReviewText";
import { agentTabIn, createActiveTracker } from "./agentTab";

/**
 * `PR_SEND_KEY` itself (the same registered symbol), for the workspace to
 * provide: importing `usePrPane` at runtime from here would split it out of
 * the PrDetailView chunk and add that chunk to the main chunk's preloads.
 */
export const PR_SEND_PROVIDE_KEY = Symbol.for("gitwand.prSend") as InjectionKey<PrSendToAgent>;

export interface PrSendOptions {
  sessions: {
    tabsFor(scope: string): readonly TerminalTab[];
    activeTabId(scope: string): number | null;
    setActive(scope: string, tabId: number): void;
  };
  /** Every task path: the tracker's scopes. */
  taskPaths: () => readonly string[];
  /** The task whose PR view is on screen, or null. */
  path: () => string | null;
  /** The PR number of that view's standing, or null while it has none. */
  prNumber: () => number | null;
  branch: (path: string) => string;
  setMode: (path: string, mode: "session") => void;
  /** The task's mounted terminal surface. */
  surface: (path: string) => { pasteText(tabId: number, text: string): Promise<boolean> } | undefined;
}

export function createPrSendToAgent(o: PrSendOptions): {
  api: PrSendToAgent;
  error: Readonly<Ref<string | null>>;
  stop(): void;
} {
  const tracker = createActiveTracker(o.sessions, o.taskPaths);
  const target = (path: string) => agentTabIn(o.sessions.tabsFor(path), tracker.lastActiveAt);
  const error = ref<string | null>(null);
  let generation = 0;
  const offPath = watch(o.path, () => {
    generation++;
    error.value = null;
  });

  /** A send is running: another (a double click) is ignored until it ends. */
  let inFlight = false;

  async function send(comments: readonly PrReviewComment[], rootId: number | null): Promise<void> {
    if (inFlight) return;
    const mine = ++generation;
    error.value = null;
    const path = o.path();
    const number = o.prNumber();
    const threads = sendableThreads(comments).filter((t) => rootId === null || t[0].id === rootId);
    if (path === null || number === null || threads.length === 0) return;
    const tab = target(path);
    // No agent, or no surface to paste through: fail before touching the mode.
    if (!tab || !o.surface(path)) {
      error.value = tw("pr.send.failed");
      return;
    }
    inFlight = true;
    let ok = false;
    try {
      const text = formatReviewForAgent({ number, branch: o.branch(path), threads });
      o.setMode(path, "session");
      o.sessions.setActive(path, tab.id);
      await nextTick();
      ok = (await o.surface(path)?.pasteText(tab.id, text)) ?? false;
    } catch {
      // A throw (mode switch, paste) is a failed paste, not an unhandled rejection.
      ok = false;
    } finally {
      inFlight = false;
    }
    // Not after the PR view moved to another task (`generation` bumped).
    if (!ok && mine === generation) error.value = tw("pr.send.failed");
  }

  const api: PrSendToAgent = {
    disabledReason: computed(() => {
      const path = o.path();
      return path !== null && target(path) ? null : tw("pr.send.noAgent");
    }),
    labels: computed(() => ({ one: tw("pr.send.one"), all: tw("pr.send.all"), none: tw("pr.send.none") })),
    send: (comments, rootId) => void send(comments, rootId),
    sendableCount: (comments) => sendableThreads(comments).length,
  };
  return {
    api,
    error,
    stop() {
      tracker.stop();
      offPath();
    },
  };
}
