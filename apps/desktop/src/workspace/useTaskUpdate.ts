// useTaskUpdate.ts — "Update from target" for a task's worktree (v4 Integration mode).
//
// Refusals → fetch → re-read the standing → the v3.11 apply (`useApplyFromPreview`):
// its snapshot (kind `resolution`), a real `git merge` of the target ref, then the
// engine on what git produced. The workspace does not mount App.vue, so it builds
// the apply's deps here. The apply's rules hold: never abort, never continue past a
// residual, never trust staging (the conflicted set is re-read from git).

import { ref, type Ref } from "vue";
import {
  assertOperationSucceeded,
  useApplyFromPreview,
  type ApplyDeps,
} from "../composables/useApplyFromPreview";
import type { ApplyPredicate, ConflictFile } from "../composables/useGitWand";
import type { SaveFailure } from "../utils/stageSaved";
import { contentStamp, useResolutionSelection } from "../composables/useResolutionSelection";
import {
  getGitStatus,
  gitMerge,
  gitOperationAction,
  gitRepoState,
  gitStage,
  snapshotCreate,
  type GitPushPullResult,
  type GitStatus,
  type RepoOperationState,
} from "../utils/backend";
import { gitAheadBehind, type RefStanding } from "../utils/backend-integration";
import { fetchListedRemote } from "./fetchListedRemote";
import { isDetached, isDirty, updateRefusal, type AgentState, type Refusal } from "./integrationRefusal";
import type { MergePlan } from "./integrationTarget";

/** What the apply needs from a conflict editor: a useGitWand({ rememberFolders: false }) instance. */
export interface ConflictSession {
  files: Ref<ConflictFile[]>;
  openPath(cwd: string): Promise<void>;
  resolveAll(opts: { shouldApply?: (path: string) => ApplyPredicate | undefined }): Promise<void>;
  saveAllFiles(): Promise<SaveFailure[]>;
}

type StatusSets = Pick<GitStatus, "branch" | "staged" | "unstaged" | "untracked" | "conflicted">;

export interface TaskUpdateDeps {
  fetch(cwd: string, remote: string): Promise<{ success: boolean; message: string }>;
  standing(cwd: string, ref: string): Promise<RefStanding>;
  repoState(cwd: string): Promise<RepoOperationState>;
  status(cwd: string): Promise<StatusSets>;
  merge(cwd: string, ref: string): Promise<GitPushPullResult>;
  stage(cwd: string, paths: string[]): Promise<void>;
  continueMerge(cwd: string): Promise<void>;
  snapshot(cwd: string, kind: "resolution", label: string): Promise<{ id: string } | null>;
  session: ConflictSession;
  applyPredicateFor(path: string): ApplyPredicate | undefined;
}

export type UpdateResult =
  | { kind: "refused"; refusal: Refusal }
  | { kind: "fetch-failed"; remote: string; message: string }
  | { kind: "up-to-date" }
  | { kind: "updated"; commits: number; resolvedFiles: number }
  | { kind: "residual"; files: string[]; hunks: number }
  | { kind: "failed"; message: string }
  | { kind: "closed" };

const CLOSED = "closed";

interface UpdateInput {
  plan: MergePlan;
  agent: AgentState;
  anyway: boolean;
  estimate: number;
}

/**
 * One update at a time per instance: a call while one is in flight returns that same
 * promise (`running` stays true until it settles).
 *
 * After `closed` (disposed mid-update) the worktree may hold a merge in progress, with
 * files resolved on disk but not staged: callers read the state from git, never from
 * the UpdateResult.
 */
export function createTaskUpdate(path: () => string, deps: TaskUpdateDeps) {
  const running = ref(false);
  /** What the running update is doing: fetching the target's remote, then updating (refusals checked, merge, engine). */
  const stage = ref<"fetching" | "updating" | null>(null);
  let closed = false;
  let inflight: Promise<UpdateResult> | null = null;

  /** Every dep goes through here: once disposed, no further step reaches git. */
  function live(): void {
    if (closed) throw new Error(CLOSED);
  }
  const d = {
    fetch: (cwd: string, remote: string) => (live(), deps.fetch(cwd, remote)),
    standing: (cwd: string, r: string) => (live(), deps.standing(cwd, r)),
    repoState: (cwd: string) => (live(), deps.repoState(cwd)),
    status: (cwd: string) => (live(), deps.status(cwd)),
    merge: (cwd: string, r: string) => (live(), deps.merge(cwd, r)),
    stage: (cwd: string, paths: string[]) => (live(), deps.stage(cwd, paths)),
    continueMerge: (cwd: string) => (live(), deps.continueMerge(cwd)),
    snapshot: (cwd: string, kind: "resolution", label: string) => (live(), deps.snapshot(cwd, kind, label)),
    openPath: (cwd: string) => (live(), deps.session.openPath(cwd)),
    resolveAll: (opts: Parameters<ConflictSession["resolveAll"]>[0]) => (live(), deps.session.resolveAll(opts)),
    saveAll: () => (live(), deps.session.saveAllFiles()),
    files: () => (live(), deps.session.files.value),
    applyPredicateFor: (p: string) => (live(), deps.applyPredicateFor(p)),
  };

  async function run(plan: MergePlan, agent: AgentState, anyway: boolean, estimate: number): Promise<UpdateResult> {
    const cwd = path();

    const [state, status] = await Promise.all([d.repoState(cwd), d.status(cwd)]);
    const refusal = updateRefusal({
      state: state.state,
      detached: isDetached(status.branch),
      agent,
      dirty: isDirty(status),
      anyway,
    });
    if (refusal) return { kind: "refused", refusal };

    if (plan.fetchRemote) {
      stage.value = "fetching";
      let fetched: { success: boolean; message: string };
      try {
        fetched = await d.fetch(cwd, plan.fetchRemote);
      } catch (e) {
        if (closed) throw e;
        fetched = { success: false, message: message(e) };
      }
      if (!fetched.success) {
        return {
          kind: "fetch-failed",
          remote: plan.fetchRemote,
          message: fetched.message.trim() || `git fetch ${plan.fetchRemote} failed`,
        };
      }
    }

    stage.value = "updating";
    // What the fetch brought, not what was predicted before it.
    const standing = await d.standing(cwd, plan.ref);
    if (standing.behind === 0) return { kind: "up-to-date" };

    let current: StatusSets = status;
    const applyDeps: ApplyDeps = {
      cwd: () => cwd,
      repoState: () => d.repoState(cwd),
      snapshot: (c, kind, label) => d.snapshot(c, kind, label),
      runMerge: async (r) => assertOperationSucceeded(await d.merge(cwd, r), `merge ${r}`),
      runCherryPick: async () => {
        throw new Error("not used");
      },
      runRebaseOnto: async () => {
        throw new Error("not used");
      },
      refresh: async () => {
        current = await d.status(cwd);
      },
      conflictedPaths: () => current.conflicted,
      openConflicts: (c) => d.openPath(c),
      resolveAll: (opts) => d.resolveAll(opts),
      saveAll: () => d.saveAll(),
      stage: (paths) => d.stage(cwd, paths),
      files: () => d.files(),
      finalize: () => d.continueMerge(cwd),
      applyPredicateFor: (p) => d.applyPredicateFor(p),
    };

    const out = await useApplyFromPreview(applyDeps).apply("merge", plan.ref, estimate);
    switch (out.stoppedReason) {
      case "clean":
        return { kind: "updated", commits: standing.behind, resolvedFiles: out.filesResolved.length };
      case "residual":
        return { kind: "residual", files: out.residualFiles, hunks: out.residualHunks };
      default:
        // A merge git left in progress stays so: the state then shows the residual view.
        return { kind: "failed", message: out.operationError ?? out.stoppedReason };
    }
  }

  async function settle(i: UpdateInput): Promise<UpdateResult> {
    try {
      const out = await run(i.plan, i.agent, i.anyway, i.estimate);
      return closed ? { kind: "closed" } : out;
    } catch (e) {
      return closed ? { kind: "closed" } : { kind: "failed", message: message(e) };
    } finally {
      inflight = null;
      running.value = false;
      stage.value = null;
    }
  }

  function update(i: UpdateInput): Promise<UpdateResult> {
    if (inflight) return inflight;
    if (closed) return Promise.resolve({ kind: "closed" });
    running.value = true;
    inflight = settle(i);
    return inflight;
  }

  function dispose(): void {
    closed = true;
  }

  return { update, running, stage, dispose };
}

/** The backend wrappers, as App.vue wires the classic apply (`App.vue` "Apply from preview"). */
export function backendTaskUpdateDeps(session: ConflictSession): TaskUpdateDeps {
  return {
    fetch: fetchListedRemote,
    standing: (cwd, r) => gitAheadBehind(cwd, r),
    repoState: (cwd) => gitRepoState(cwd),
    status: (cwd) => getGitStatus(cwd),
    merge: (cwd, r) => gitMerge(cwd, r, false),
    stage: (cwd, paths) => gitStage(cwd, paths),
    // Throws when git refused; a further halt is progress, not a failure.
    continueMerge: async (cwd) => {
      await gitOperationAction(cwd, "merge", "continue");
    },
    // The backend directly, not useSnapshots().capture: that one also prepends into the
    // list the classic Time Machine shows. Same contract as capture: never throws, a
    // snapshot that could not be laid down must not block the update.
    snapshot: (cwd, kind, label) => snapshotCreate(cwd, kind, label).catch(() => null),
    session,
    applyPredicateFor: selectionPredicate(session.files),
  };
}

/**
 * The predicate the apply paths consult, from the shared selection store, as App.vue's
 * `applyPredicateFor`. Undefined when nothing is filtered, so `buildResolvedContent`
 * keeps the engine's shortcut.
 */
export function selectionPredicate(files: Ref<ConflictFile[]>): (path: string) => ApplyPredicate | undefined {
  const selection = useResolutionSelection();
  return (p) => {
    const file = files.value.find((f) => f.path === p);
    if (!file) return undefined;
    if (selection.minScore.value <= 0 && selection.excludedCount(p) === 0) return undefined;
    const stamp = contentStamp(file.content);
    return (index, resolution) => selection.shouldApply(p, index, resolution as never, stamp);
  };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
