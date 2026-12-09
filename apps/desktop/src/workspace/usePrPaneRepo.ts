/**
 * The PR pane's forge state (v4, slice 14): at most one live `usePrPanel`
 * instance, on the worktree of the task whose pane shows its pull request.
 *
 * Each `show` of another path builds a fresh instance in its own detached
 * effect scope and stops the previous one (its listeners, poll and live-CI
 * timers go with the scope), so a late answer for the previous task lands in a
 * replaced instance and never in `panel`. `usePrPanel` itself is untouched.
 *
 * `selectPr` works without `init()`: `forge` defaults to GitHub and follows
 * `remote`, so only `loadRemote()` (one `git remote` read, no forge call) is
 * needed to pick the right forge. `init()` would add `gh pr list`, the current
 * user lookup, fork info and the 5-minute poll; this pane wants none of them.
 *
 * See docs/superpowers/specs/2026-12-09-v4-pr-pane-design.md.
 */
import { effectScope, ref, shallowRef, type EffectScope, type Ref, type ShallowRef } from "vue";
import { usePrPanel, type PrPanelState } from "../composables/usePrPanel";
import { CLOSED_AUTO_MERGE, ghPrDetail, type PullRequest, type PullRequestDetail } from "../utils/backend-pr";

/** The light-list row `selectPr` takes, from a detail (the pane has no list). */
export function prFromDetail(d: PullRequestDetail): PullRequest {
  return {
    number: d.number,
    title: d.title,
    state: d.state,
    author: d.author,
    branch: d.branch,
    base: d.base,
    draft: d.draft,
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
    url: d.url,
    additions: d.additions,
    deletions: d.deletions,
    labels: d.labels,
    assignees: [],
    reviewRequested: [],
    reviewDecision: "",
    mergeStateStatus: d.mergeStateStatus,
    checksRollup: "",
    commentCount: 0,
    autoMerge: d.autoMerge ?? CLOSED_AUTO_MERGE,
  };
}

export function usePrPaneRepo(): {
  /** The live instance, or null when no pane is shown. */
  panel: Readonly<ShallowRef<PrPanelState | null>>;
  /** Why the last `open` could not read the pull request (null: it could, or none was asked). */
  error: Readonly<Ref<string | null>>;
  /** Point at a task's worktree (null: dispose). The same path keeps its instance. */
  show(taskPath: string | null): void;
  /** Open pull request `number` of the shown task; an answer for a replaced instance is dropped. */
  open(number: number): Promise<void>;
  /** Revalidate the open pull request's detail; no-op without a panel or an open PR. */
  refresh(): Promise<void>;
} {
  const panel = shallowRef<PrPanelState | null>(null);
  const error = ref<string | null>(null);
  let scope: EffectScope | null = null;
  let shownPath: string | null = null;

  function dispose() {
    panel.value = null;
    shownPath = null;
    error.value = null;
    scope?.stop();
    scope = null;
  }

  function show(path: string | null): void {
    if (path !== null && path === shownPath && panel.value) return;
    dispose();
    if (path === null) return;
    // Detached: the instance lives until the next show, not with the caller's scope.
    const s = effectScope(true);
    const inst = s.run(() => usePrPanel(ref(path)))!;
    scope = s;
    shownPath = path;
    panel.value = inst;
  }

  async function open(number: number): Promise<void> {
    const inst = panel.value;
    const path = shownPath;
    if (!inst || path === null) return;
    error.value = null;
    try {
      // The remote read (git only) settles the forge before selectPr uses it.
      const [detail] = await Promise.all([ghPrDetail(path, number), inst.loadRemote()]);
      if (panel.value !== inst) return;
      await inst.selectPr(prFromDetail(detail));
    } catch (e) {
      if (panel.value !== inst) return;
      error.value = e instanceof Error ? e.message : String(e);
    }
  }

  async function refresh(): Promise<void> {
    const inst = panel.value;
    if (!inst || !inst.selectedPr.value) return;
    await inst.revalidateOpenDetail();
  }

  return { panel, error, show, open, refresh };
}
