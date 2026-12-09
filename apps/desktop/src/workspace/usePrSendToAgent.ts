/**
 * "Send to agent" from the workspace's PR view (v4, slice 15): what
 * `WorkspaceBody` provides under `PR_SEND_KEY`, built on the workspace's one
 * agent send service (`agentSend.ts`, slice 16: target, sanitising, mode
 * switch and switch-back, paste, in-flight guard).
 *
 * A send formats the unresolved threads and hands them to the service. It
 * changes nothing on the forge. A send that pastes nothing sets `error`,
 * which the next send (or another task's PR view) clears. A send while one
 * runs (a double click) is ignored and changes nothing on screen.
 */
import { computed, ref, watch, type InjectionKey, type Ref } from "vue";
import type { PrSendToAgent } from "../composables/usePrPane";
import type { PrReviewComment } from "../utils/backend-pr";
import { tw } from "../utils/workspaceStrings";
import type { AgentSend, SendOutcome } from "./agentSend";
import { formatReviewForAgent, sendableThreads } from "./agentReviewText";

/**
 * `PR_SEND_KEY` itself (the same registered symbol), for the workspace to
 * provide: importing `usePrPane` at runtime from here would split it out of
 * the PrDetailView chunk and add that chunk to the main chunk's preloads.
 */
export const PR_SEND_PROVIDE_KEY = Symbol.for("gitwand.prSend") as InjectionKey<PrSendToAgent>;

export interface PrSendOptions {
  /** The workspace's agent send service. */
  send: AgentSend;
  /** The task whose PR view is on screen, or null. */
  path: () => string | null;
  /** The PR number of that view's standing, or null while it has none. */
  prNumber: () => number | null;
  branch: (path: string) => string;
}

export function createPrSendToAgent(o: PrSendOptions): {
  api: PrSendToAgent;
  error: Readonly<Ref<string | null>>;
  stop(): void;
} {
  const error = ref<string | null>(null);
  let generation = 0;
  const offPath = watch(o.path, () => {
    generation++;
    error.value = null;
  });

  async function send(comments: readonly PrReviewComment[], rootId: number | null): Promise<void> {
    // A double click: ignored, the running send's line (or none) stays.
    if (o.send.busy()) return;
    const mine = ++generation;
    error.value = null;
    const path = o.path();
    const number = o.prNumber();
    const threads = sendableThreads(comments).filter((t) => rootId === null || t[0].id === rootId);
    if (path === null || number === null || threads.length === 0) return;
    // "ignored" is dropped on purpose: `busy()` above and the call below run in
    // the same synchronous step, so the service cannot be busy here. An async
    // step put before the call would turn a real click into a silent no-op.
    let r: SendOutcome;
    try {
      r = await o.send.send(path, formatReviewForAgent({ number, branch: o.branch(path), threads }));
    } catch {
      // A throw (formatting) is a failed send, not an unhandled rejection.
      r = "failed";
    }
    // Not after the PR view moved to another task (`generation` bumped).
    if (r === "failed" && mine === generation) error.value = tw("pr.send.failed");
  }

  const api: PrSendToAgent = {
    disabledReason: computed(() => {
      const path = o.path();
      return path === null ? tw("pr.send.noAgent") : o.send.disabledReason(path);
    }),
    labels: computed(() => ({ one: tw("pr.send.one"), all: tw("pr.send.all"), none: tw("pr.send.none") })),
    send: (comments, rootId) => void send(comments, rootId),
    sendableCount: (comments) => sendableThreads(comments).length,
  };
  return { api, error, stop: offPath };
}
