/**
 * Whether the PR view is shown in the workspace's split pane.
 *
 * Provided by `PrDetailView` (its `pane` prop) so the comment threads it
 * renders, directly or through `PrInlineDiff`, can hide "Apply suggestion":
 * applying one writes the file in the repository's own worktree, not the
 * task's. Imported only by lazy-chunk components, never by the main chunk.
 */
import type { InjectionKey, Ref } from "vue";

export const PR_PANE_KEY: InjectionKey<Readonly<Ref<boolean>>> = Symbol("prPane");
