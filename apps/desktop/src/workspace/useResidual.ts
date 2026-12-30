// useResidual.ts — the conflicts an update left in a task's worktree (v4 Integration mode).
//
// A merge in progress, decided through a useGitWand instance: each hunk / file action,
// then the rule of App.vue's `checkAndSaveIfResolved` (a file with no conflict left is
// saved, staged, and the state refreshed) without its auto-advance. Which files are
// shown follows git's conflicted set (`sync`), never the in-memory list. Finish runs
// `merge --continue`, Abort asks first then runs `merge --abort`. Never continues or
// aborts by itself (the v3.11 apply rules).

import { computed, ref, type Ref } from "vue";
import { NO_CONFLICTED_FILES, type ApplyPredicate, type useGitWand } from "../composables/useGitWand";
import type { ResolutionMemoryEntry } from "../composables/useResolutionMemory";
import { gitOperationAction, gitStage } from "../utils/backend";
import { isSettled, needsChoice } from "../utils/conflictSettled";
import { tw } from "../utils/workspaceStrings";
import { selectionPredicate } from "./useTaskUpdate";

export type ResidualSession = Pick<
  ReturnType<typeof useGitWand>,
  | "files" | "openPath" | "resolveHunkManual" | "resolveHunkCustom" | "resolveFile" | "resolveFileBulk"
  | "resolveTreeConflictFile" | "resolveByStaging" | "reconstructAndResolve" | "applyMemoryToFile" | "saveFile" | "reset" | "selectFile"
  | "error" | "selectedFile"
>;

export interface ResidualDeps {
  session: ResidualSession;
  stage(cwd: string, paths: string[]): Promise<void>;
  operation(cwd: string, action: "continue" | "abort"): Promise<void>;
  applyPredicateFor(path: string): ApplyPredicate | undefined;
  confirm(o: { title: string; message: string; confirmLabel: string; danger: boolean }): Promise<boolean>;
  /** The whole state read again (useIntegrationState's `refresh`): after Finish / Abort, which move HEAD. */
  refresh(): Promise<void>;
  /** The snapshot alone (`refreshSnapshot`): after a decision, which moves only the index and the files. */
  refreshSnapshot(): Promise<void>;
}

type HunkChoice = "ours" | "theirs" | "both" | "both-theirs-first";

/** A failed open of the same conflicted set is tried again after this long, not before. */
export const REOPEN_RETRY_MS = 30_000;

export function createResidual(path: () => string, deps: ResidualDeps, clock: { now(): number } = Date) {
  const now = () => clock.now();
  const { session } = deps;
  const busy = ref(false);
  const error = ref<string | null>(null);
  /** Conflicted files git reports that the session cannot list; set and cleared by `sync` only. */
  const unreadable = ref<string | null>(null);
  /**
   * Files with a decision held in the session only: decided hunks with other conflicts
   * left (not saved yet), or every hunk decided but the save failed.
   */
  const decided = ref<string[]>([]);
  const forget = (keep: (p: string) => boolean = () => false) => {
    if (decided.value.some((p) => !keep(p))) decided.value = decided.value.filter(keep);
  };
  /**
   * The files whose decisions exist in memory only (conflicts left, or a failed save):
   * an agent given the conflicts never sees them, and the reload after its run drops them.
   */
  const unsaved = computed(() => decided.value.filter((p) => session.files.value.some((f) => f.path === p)));
  const remember = (p: string) => {
    if (!decided.value.includes(p)) decided.value = [...decided.value, p];
  };

  let running = 0;
  async function track<T>(job: () => Promise<T>): Promise<T> {
    running++;
    busy.value = true;
    try {
      return await job();
    } finally {
      running--;
      busy.value = running > 0;
    }
  }

  /**
   * One queue for decisions, sync, Finish and Abort: each job sees what the previous one
   * left, the `session.error` check after a save reads only that save, and a decision is
   * never overwritten by a sync putting held files back. Neither `deps.refresh` nor
   * `deps.refreshSnapshot` (the one each decision calls) may wait for a `sync`: both run
   * inside this queue, so they would wait for themselves.
   */
  let queue: Promise<unknown> = Promise.resolve();
  function serial<T>(job: () => Promise<T>): Promise<T> {
    const run = queue.then(job, job);
    queue = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  /**
   * A file whose conflicts are all decided is saved, staged, then the state refreshed.
   * A markerless, tree or unreadable file is never saved this way: its content is not
   * what an editor decided (keep / reconstruct / the tree choice settle those).
   */
  async function saveIfDecided(p: string): Promise<void> {
    const file = session.files.value.find((f) => f.path === p);
    if (!file || needsChoice(file)) return;
    if (!isSettled(file)) {
      remember(p);
      return;
    }
    // saveFile never throws: it returns what it did not write. Staging after it
    // would stage what is on disk, git's markers.
    session.error.value = null;
    const [failed] = await session.saveFile(p);
    if (failed) {
      // The decisions are still in memory only.
      remember(p);
      throw new Error(failed.message);
    }
    // Written: what is on disk is the decision, whatever staging does next.
    forget((q) => q !== p);
    await deps.stage(path(), [p]);
    await deps.refreshSnapshot();
  }

  /**
   * One file action; errors go to `error`, never to the template. `error` is cleared
   * when the action is asked for, not when it runs: a queued action that succeeds does
   * not hide the failure of the one before it.
   */
  function act(p: string, action: () => Promise<unknown>, after: (p: string) => Promise<void>): Promise<void> {
    error.value = null;
    return track(() =>
      serial(async () => {
        try {
          await action();
          await after(p);
        } catch (e) {
          error.value = tw("integration.saveFailed", p, message(e));
        }
      }),
    );
  }
  const decide = (p: string, action: () => Promise<unknown>) => act(p, action, saveIfDecided);
  const refreshAfter = () => deps.refreshSnapshot();
  /** Rebuilt without any conflict in its text: settled. Else nothing is decided in it yet. */
  const saveIfSettled = async (p: string) => {
    if (session.files.value.some((f) => f.path === p && isSettled(f))) await saveIfDecided(p);
  };

  // ─── git's conflicted set ──────────────────────────────
  /** The conflicted set the session was last opened for: never opened twice for the same one. */
  let openedFor: string | null = null;
  /** When the last open of `openedFor` failed (session.error); null when it did not. */
  let openFailedAt: number | null = null;

  async function follow(conflicted: readonly string[]): Promise<void> {
    const files = session.files;
    if (conflicted.length === 0) {
      openedFor = null;
      openFailedAt = null;
      unreadable.value = null;
      forget();
      if (files.value.length > 0) session.reset();
      return;
    }
    const key = [...conflicted].sort().join("\n");
    const missing = conflicted.some((p) => !files.value.some((f) => f.path === p));
    if (!missing) {
      unreadable.value = null;
    } else if (key !== openedFor || (openFailedAt !== null && now() - openFailedAt >= REOPEN_RETRY_MS)) {
      openedFor = key;
      await track(() => reopen(conflicted));
    }
    const want = new Set(conflicted);
    forget((p) => want.has(p));
    if (files.value.some((f) => !want.has(f.path))) {
      files.value = files.value.filter((f) => want.has(f.path));
    }
  }

  /**
   * Open the session over the worktree. The files already held keep their in-memory
   * edits (only the new ones come from disk) and the selection stays. A path git reports
   * that the session still cannot list, or a failed open, is shown in `unreadable`. A
   * set is not opened again after a successful open (see `openedFor`), so a file the
   * session cannot list does not loop; a failed open is retried after REOPEN_RETRY_MS.
   * An open that finds no conflicted file (git decided them between the read and the
   * open) has nothing to show: no message, and the same quiet retry.
   */
  async function reopen(conflicted: readonly string[]): Promise<void> {
    const files = session.files;
    const held = new Map(files.value.map((f) => [f.path, f]));
    const selected = session.selectedFile.value?.path ?? null;
    session.error.value = null;
    await session.openPath(path());
    if (session.error.value === NO_CONFLICTED_FILES) {
      session.error.value = null;
      openFailedAt = now();
      if (held.size > 0) files.value = [...held.values()];
      unreadable.value = null;
      return;
    }
    const failed = session.error.value;
    if (failed !== null) {
      openFailedAt = now();
      if (held.size > 0) files.value = [...held.values()];
      unreadable.value = tw("integration.conflictsUnreadable", failed);
    } else {
      openFailedAt = null;
      if (held.size > 0) files.value = files.value.map((f) => held.get(f.path) ?? f);
    }
    if (selected && files.value.some((f) => f.path === selected)) session.selectFile(selected);
    if (failed === null) {
      const missing = conflicted.filter((p) => !files.value.some((f) => f.path === p));
      unreadable.value = missing.length > 0 ? tw("integration.conflictsUnreadable", missing.join(", ")) : null;
    }
  }

  function sync(conflicted: readonly string[]): Promise<void> {
    // `follow` reaches only the session, whose methods do not throw (openPath keeps its
    // failure in `session.error`): this catch is a last guard, worded as the rest.
    return serial(() =>
      follow(conflicted).catch((e) => void (unreadable.value = tw("integration.conflictsUnreadable", message(e)))),
    );
  }

  /**
   * Forget what the session holds (its files, in-memory edits included, and the set it
   * was opened for), in the queue: the next `sync` opens every conflicted file again
   * from disk. For when someone else (an agent's run) worked on the files meanwhile.
   */
  function reload(): Promise<void> {
    return serial(async () => {
      session.reset();
      forget();
      openedFor = null;
      openFailedAt = null;
      unreadable.value = null;
    });
  }

  // ─── Finish / Abort ────────────────────────────────────
  /** Finish or Abort running (Abort from its question on): a second click does nothing. */
  let operating = false;

  async function settleOperation(job: () => Promise<void>, failed: "integration.finishFailed" | "integration.abortFailed"): Promise<void> {
    try {
      await job();
    } catch (e) {
      // A decision queued before keeps its more specific message.
      error.value ??= tw(failed, message(e));
    }
    try {
      await deps.refresh();
    } catch (e) {
      error.value ??= tw(failed, message(e));
    }
  }

  async function finish(): Promise<void> {
    if (operating) return;
    operating = true;
    error.value = null;
    try {
      await track(() => serial(() => settleOperation(() => deps.operation(path(), "continue"), "integration.finishFailed")));
    } finally {
      operating = false;
    }
  }

  async function abort(): Promise<void> {
    if (operating) return;
    operating = true;
    try {
      const ok = await deps.confirm({
        title: tw("integration.abortTitle"),
        message: tw("integration.abortMessage"),
        confirmLabel: tw("integration.abortConfirm"),
        danger: true,
      });
      if (!ok) return;
      error.value = null;
      await track(() =>
        serial(() =>
          settleOperation(async () => {
            await deps.operation(path(), "abort");
            session.reset();
            forget();
          }, "integration.abortFailed"),
        ),
      );
    } finally {
      operating = false;
    }
  }

  return {
    sync,
    reload,
    resolveHunk: (p: string, i: number, c: HunkChoice) => decide(p, () => session.resolveHunkManual(p, i, c)),
    resolveHunkCustom: (p: string, i: number, content: string) =>
      decide(p, () => session.resolveHunkCustom(p, i, content)),
    acceptProposal: (p: string) => decide(p, () => session.resolveFile(p, { shouldApply: deps.applyPredicateFor(p) })),
    resolveFileBulk: (p: string, c: "ours" | "theirs" | "both") => decide(p, () => session.resolveFileBulk(p, c)),
    applyMemory: (p: string, entry: ResolutionMemoryEntry) => decide(p, () => session.applyMemoryToFile(p, entry)),
    resolveTree: (p: string, c: "ours" | "theirs" | "delete") =>
      act(p, () => session.resolveTreeConflictFile(p, c), refreshAfter),
    keepWorkingTree: (p: string) => act(p, () => session.resolveByStaging(p), refreshAfter),
    /** The markers rebuilt from the index; the file then goes through the hunk actions. */
    reconstruct: (p: string) => act(p, () => session.reconstructAndResolve(p), saveIfSettled),
    finish,
    abort,
    busy: busy as Ref<boolean>,
    error,
    unreadable,
    unsaved: unsaved as Readonly<Ref<readonly string[]>>,
  };
}

/** The backend wrappers (the same ones the update uses, `backendTaskUpdateDeps`). */
export function backendResidualDeps(
  session: ResidualSession,
  host: Pick<ResidualDeps, "confirm" | "refresh" | "refreshSnapshot">,
): ResidualDeps {
  return {
    session,
    stage: (cwd, paths) => gitStage(cwd, paths),
    // Throws when git refused; a halt on a further conflict is progress (merge never halts).
    operation: async (cwd, action) => {
      await gitOperationAction(cwd, "merge", action);
    },
    applyPredicateFor: selectionPredicate(session.files),
    confirm: host.confirm,
    refresh: host.refresh,
    refreshSnapshot: host.refreshSnapshot,
  };
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
