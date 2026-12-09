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
import { effectScope, ref, shallowRef, type EffectScope, type Ref, type ShallowRef } from "vue";
import { useGitRepo } from "../composables/useGitRepo";
import { getGitRefsFingerprint } from "../utils/backend";

export type TreePaneGitRepo = ReturnType<typeof useGitRepo> & {
  /** Leave the selected commit: no commit selected, its diffs dropped. A late
   *  `git show` for it is then refused (it no longer matches the selection). */
  clearSelectedCommit(): void;
  /** The selected commit whose `git show` failed, and why (null: none failed). Cleared
   *  by a new selection and by `clearSelectedCommit`; never set for a commit left meanwhile. */
  commitError: Readonly<Ref<{ hash: string; message: string } | null>>;
};

/** How `useGitRepo.selectCommit` words a failed `git show` in its `error`. */
const SHOW_FAILED = "git show:";

/** The refs fingerprint of `path`; null when it cannot be read (then: reload). */
async function refsFingerprint(path: string): Promise<string | null> {
  try {
    return await getGitRefsFingerprint(path);
  } catch {
    return null;
  }
}

/** A read-only `useGitRepo` on "current branch", with `clearSelectedCommit` and `commitError`.
 *  Both live here, not in `useGitRepo`, which is in the main chunk. */
function paneGitRepo(): TreePaneGitRepo {
  const r = useGitRepo({ readOnly: true });
  r.logBranchFilter.value = "current";
  const commitError = ref<{ hash: string; message: string } | null>(null);
  return {
    ...r,
    commitError,
    async selectCommit(hash: string) {
      commitError.value = null;
      // An earlier failure's message must not pass for this commit's.
      if (String(r.error.value ?? "").startsWith(SHOW_FAILED)) r.error.value = null;
      await r.selectCommit(hash);
      const e = r.error.value;
      if (r.selectedCommitHash.value === hash && typeof e === "string" && e.startsWith(SHOW_FAILED)) {
        commitError.value = { hash, message: e };
      }
    },
    clearSelectedCommit() {
      commitError.value = null;
      r.selectedCommitHash.value = null;
      r.commitDiffs.value = [];
      r.commitDiffsHash.value = null;
    },
  };
}

export function useTreePaneRepo(): {
  /** The live instance, or null when no pane is shown. */
  repo: Readonly<ShallowRef<TreePaneGitRepo | null>>;
  /** Why the shown instance could not open its worktree (null: it opened, or nothing is shown).
   *  Only the open: a later error of the instance (a failed `git show`) is not one. */
  openError: Readonly<Ref<string | null>>;
  /** Point at a task's worktree (null: dispose). */
  show(path: string | null): Promise<void>;
  /** Reload status, log (keeping depth), branches, stashes (log and lists only when a ref moved) — no fetch; after a failed open, retry
   *  the open. No-op when nothing is shown. */
  refresh(): Promise<void>;
} {
  const repo = shallowRef<TreePaneGitRepo | null>(null);
  let scope: EffectScope | null = null;
  let shownPath: string | null = null;
  /** The shown instance's first load, while it runs. */
  let loading: Promise<void> | null = null;
  const openError = ref<string | null>(null);
  /** The one refresh owed once the open in flight settles (refreshes asked meanwhile, coalesced). */
  let followUp: Promise<void> | null = null;
  /** The refs fingerprint read before the shown instance's branches and stashes last loaded. */
  let listsFp: string | null = null;

  /** @param keepError A retry of the same path: the error line stays until the open succeeds. */
  function dispose(keepError = false) {
    const old = repo.value;
    repo.value = null;
    shownPath = null;
    loading = null;
    followUp = null;
    listsFp = null;
    if (!keepError) openError.value = null;
    // closeRepo clears the folder: the instance's own guards (loadLog,
    // loadBranches compare the folder they started on) drop what is in flight.
    old?.closeRepo();
    scope?.stop();
    scope = null;
  }

  function show(path: string | null): Promise<void> {
    if (path !== null && path === shownPath && repo.value) {
      // Still loading: the same load. Opened: nothing to do. Open failed: retry.
      if (loading) return loading;
      if (openError.value === null) return Promise.resolve();
    }
    dispose(path !== null && path === shownPath && openError.value !== null);
    if (path === null) return Promise.resolve();
    // Detached: the instance lives until the next show, not with the caller's
    // component or scope.
    const s = effectScope(true);
    const inst = s.run(paneGitRepo)!;
    scope = s;
    shownPath = path;
    repo.value = inst;
    const load = open(inst, path).finally(() => {
      if (loading === load) loading = null;
    });
    loading = load;
    return load;
  }

  async function open(inst: TreePaneGitRepo, path: string): Promise<void> {
    // Status first: the "current branch" log reads the branch from it.
    await inst.openRepo(path);
    if (repo.value !== inst) return;
    // openRepo clears the error, then keeps the status read's: the open failed.
    // (Setting the same message again changes nothing: no new announcement.)
    if (inst.error.value) {
      openError.value = String(inst.error.value);
      return;
    }
    openError.value = null;
    // openRepo without a fetch loads no log (v3 loads it after the fetch).
    // Forced, so it records the refs fingerprint it read: the next refresh
    // reloads the log only if a ref or a HEAD moved since.
    await Promise.all([inst.loadLog(undefined, true), loadLists(inst, path)]);
  }

  /** Branches and stashes, read after the fingerprint they are recorded with. */
  async function loadLists(inst: TreePaneGitRepo, path: string): Promise<void> {
    const fp = await refsFingerprint(path);
    if (repo.value !== inst) return;
    listsFp = fp;
    await Promise.all([inst.loadBranches(), inst.loadStashes()]);
  }

  async function refresh(): Promise<void> {
    const inst = repo.value;
    if (!inst) return;
    // An open in flight (the first load, or a retry): a ref may move after
    // the fingerprint it read, so one refresh follows it — however many were
    // asked meanwhile — unless the open failed or the instance was replaced.
    if (loading) {
      if (!followUp) {
        const p: Promise<void> = loading.then(() => {
          if (followUp === p) followUp = null;
          if (repo.value !== inst || openError.value !== null) return;
          return refresh();
        });
        followUp = p;
      }
      return followUp;
    }
    // The worktree could not be opened: try the open again (as show of the
    // same path does), so a worktree readable again clears the error.
    if (openError.value !== null && shownPath !== null) return show(shownPath);
    // refreshOnRefsEvent reloads status, and the log forced to the loaded
    // depth when a ref or a worktree's HEAD moved (refs fingerprint) — it
    // never fetches. Cheap when nothing moved, which matters: the pane
    // refreshes on terminal output too. Branches and stashes likewise reload
    // only when the fingerprint (which covers every branch and refs/stash)
    // moved since they last loaded, or cannot be read.
    const path = shownPath;
    if (path === null) return;
    const [, fp] = await Promise.all([inst.refreshOnRefsEvent(), refsFingerprint(path)]);
    if (repo.value !== inst || (fp !== null && fp === listsFp)) return;
    listsFp = fp;
    await Promise.all([inst.loadBranches(), inst.loadStashes()]);
  }

  return { repo, openError, show, refresh };
}
