/**
 * Whether the PR view is shown in the workspace's split pane.
 *
 * Provided by `PrDetailView` (its `pane` prop) so the comment threads it
 * renders, directly or through `PrInlineDiff`, can hide "Apply suggestion":
 * applying one writes the file in the repository's own worktree, not the
 * task's. Read by `PrDetailView` and `PrCommentThread`, which build into the
 * lazy `PrDetailView` chunk (checked: no `prSend` in the main chunk).
 */
import type { InjectionKey, Ref } from "vue";
import type { PrReviewComment } from "../utils/backend";

export const PR_PANE_KEY: InjectionKey<Readonly<Ref<boolean>>> = Symbol("prPane");

/**
 * Where "Send to agent" goes: provided by the workspace's PR pane. The PR
 * components only see translated labels and these callbacks.
 */
export interface PrSendToAgent {
  /** null when sending is possible, else why the buttons are disabled. */
  disabledReason: Readonly<Ref<string | null>>;
  labels: Readonly<Ref<{ one: string; all: string; none: string }>>;
  /** rootId null = every sendable thread. */
  send(comments: readonly PrReviewComment[], rootId: number | null): void;
  sendableCount(comments: readonly PrReviewComment[]): number;
}
/** Registered (`Symbol.for`): the workspace provides it without importing this
 *  module, which would split it out of the PrDetailView chunk into one the main
 *  chunk lists among its preloads. */
export const PR_SEND_KEY: InjectionKey<PrSendToAgent> = Symbol.for("gitwand.prSend");
