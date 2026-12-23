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
import type { BlockedState } from "../composables/useRepoAdmission";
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

export function usePrPaneRepo(
  /** Why the repository of the task at this path may not be used for now, `null` when it may. Reactive. */
  blocked: (taskPath: string) => BlockedState | null = () => null,
): {
  /** The live instance, or null when no pane is shown. */
  panel: Readonly<ShallowRef<PrPanelState | null>>;
  /** Why the last `open` could not read the pull request (null: it could, or none was asked). */
  error: Readonly<Ref<string | null>>;
  /** Record the task's worktree (null: none). Another path disposes the instance; none is created before `open`. */
  show(taskPath: string | null): void;
  /** Open pull request `number` of the shown task, creating the instance; an answer for an older open or a replaced instance is dropped. */
  open(number: number): Promise<void>;
  /** Revalidate the open pull request's detail; no-op without a panel or an open PR. */
  refresh(): Promise<void>;
} {
  const panel = shallowRef<PrPanelState | null>(null);
  const error = ref<string | null>(null);
  let scope: EffectScope | null = null;
  let shownPath: string | null = null;
  /** Bumped by every `open` and every dispose: an answer for an older one is dropped. */
  let token = 0;

  function dispose() {
    token++;
    panel.value = null;
    error.value = null;
    scope?.stop();
    scope = null;
  }

  /** Only records the path: no instance exists until a pull request is opened,
   *  so a task without one never polls (usePrPanel's poll lists PRs when none is selected). */
  function show(path: string | null): void {
    if (path === shownPath) return;
    dispose();
    shownPath = path;
  }

  function ensure(path: string): PrPanelState {
    if (panel.value) return panel.value;
    // Detached: the instance lives until the path changes, not with the caller's scope.
    const s = effectScope(true);
    const inst = s.run(() => usePrPanel(ref(path), { blocked: () => blocked(path) }))!;
    scope = s;
    panel.value = inst;
    return inst;
  }

  async function open(number: number): Promise<void> {
    const path = shownPath;
    if (path === null) return;
    const mine = ++token;
    const inst = ensure(path);
    error.value = null;
    try {
      // The remote read (git only) settles the forge before selectPr uses it.
      const [detail] = await Promise.all([
        ghPrDetail(path, number),
        inst.loadRemote().catch(() => undefined),
      ]);
      if (token !== mine || panel.value !== inst) return;
      await inst.selectPr(prFromDetail(detail));
    } catch (e) {
      if (token !== mine || panel.value !== inst) return;
      const message = e instanceof Error ? e.message : String(e);
      // An instance with no PR would poll the PR list, and one on another PR would keep
      // revalidating a PR no longer the task's: drop it, keep the message. A failed
      // reopen of the PR it shows keeps it.
      if (inst.selectedPr.value?.number !== number) dispose();
      error.value = message;
    }
  }

  async function refresh(): Promise<void> {
    const inst = panel.value;
    if (!inst || !inst.selectedPr.value || blocked(inst.cwd.value)) return;
    await inst.revalidateOpenDetail();
  }

  return { panel, error, show, open, refresh };
}
