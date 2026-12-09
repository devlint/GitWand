/**
 * The Git Tree pane's repository (v4, slice 13): at most one live
 * `useGitRepo` instance, on the worktree of the task whose pane is shown.
 *
 * The instance is read-only in practice: opened without a fetch (the pane
 * reads local refs only), on "current branch", ignoring the classic monorepo
 * scope and without the force-push probe (no v3 side effect). Each `show` of
 * another path builds a fresh instance in its own effect scope and disposes
 * the previous one, so a late answer for the previous task lands in a closed,
 * replaced instance and never in `repo`.
 *
 * See docs/superpowers/specs/2026-12-08-v4-git-tree-pane-design.md.
 */
import { effectScope, shallowRef, type EffectScope, type ShallowRef } from "vue";
import { useGitRepo } from "../composables/useGitRepo";

export type TreePaneGitRepo = ReturnType<typeof useGitRepo>;

export function useTreePaneRepo(): {
  /** The live instance, or null when no pane is shown. */
  repo: Readonly<ShallowRef<TreePaneGitRepo | null>>;
  /** Point at a task's worktree (null: dispose). */
  show(path: string | null): Promise<void>;
  /** Reload status, log (keeping depth), branches, stashes — no fetch. No-op when nothing is shown. */
  refresh(): Promise<void>;
} {
  const repo = shallowRef<TreePaneGitRepo | null>(null);
  let scope: EffectScope | null = null;
  let shownPath: string | null = null;

  function dispose() {
    const old = repo.value;
    repo.value = null;
    shownPath = null;
    // closeRepo clears the folder: the instance's own guards (loadLog,
    // loadBranches compare the folder they started on) drop what is in flight.
    old?.closeRepo();
    scope?.stop();
    scope = null;
  }

  async function show(path: string | null): Promise<void> {
    if (path === shownPath && (path === null || repo.value)) return;
    dispose();
    if (path === null) return;
    // Detached: the instance lives until the next show, not with the caller's
    // component or scope.
    const s = effectScope(true);
    const inst = s.run(() =>
      useGitRepo({ ignoreScope: true, forcePushProbe: false, initialBranchFilter: "current" }),
    )!;
    scope = s;
    shownPath = path;
    repo.value = inst;
    // Status first: the "current branch" log reads the branch from it.
    await inst.openRepo(path, { fetch: false });
    if (repo.value !== inst) return;
    // openRepo without a fetch loads no log (v3 loads it after the fetch).
    await Promise.all([inst.loadLog(), inst.loadBranches(), inst.loadStashes()]);
  }

  async function refresh(): Promise<void> {
    const inst = repo.value;
    if (!inst) return;
    // refreshOnRefsEvent reloads status, and the log forced to the loaded
    // depth when a ref or a worktree's HEAD moved (refs fingerprint) — it
    // never fetches. Cheap when nothing moved, which matters: the pane
    // refreshes on terminal output too.
    await Promise.all([inst.refreshOnRefsEvent(), inst.loadBranches(), inst.loadStashes()]);
  }

  return { repo, show, refresh };
}
