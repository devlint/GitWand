/**
 * useIntegrationState — where a task stands against its target, kept live for
 * Integration mode (v4).
 *
 * Two watched loads share one gated watcher (Files mode's mechanism, see
 * `useGatedWatcher` / `useWatchedLoad`): the target (`taskChanges`, on refs
 * and head only: it lists files, so index events would only make it re-run for
 * nothing) and the snapshot (the merge plan, the ref's standing, the repo
 * operation state and `git status`, on refs / head / index / mergeState). The
 * snapshot waits for the target, and is read again when the target changes.
 *
 * While `suspended` (an update running) the snapshot load keeps the value it
 * has; one refresh runs when it ends.
 *
 * The conflict prediction is a merge preview of the ref's **oid**, cached per
 * (HEAD oid, ref oid): a refresh that finds the same key does not preview
 * again, and the key and the prediction describe the same commit.
 */
import { computed, shallowRef, watch, type Ref, type ShallowRef } from "vue";
import type { TreeWatcher } from "../composables/useLazyRepoTree";
import { useMergePreview } from "../composables/useMergePreview";
import { getGitStatus, gitRepoState, type GitStatus, type RepoOperationState } from "../utils/backend";
import { gitAheadBehind, type RefStanding } from "../utils/backend-integration";
import { taskChanges, type TaskChanges, type TaskTarget } from "../utils/backend-task-changes";
import { useResolutionSelection } from "../composables/useResolutionSelection";
import { isDetached } from "./integrationRefusal";
import { readTargetFacts, type MergePlan } from "./integrationTarget";
import type { AskMeeting, Meeting, MeetingFile } from "./taskMeeting";
import { useGatedWatcher } from "./useGatedWatcher";
import { useWatchedLoad } from "./useTaskChanges";

export interface IntegrationSnapshot {
  target: TaskTarget | null;
  /** Null without a target. */
  plan: MergePlan | null;
  /** Against `plan.ref`. */
  standing: RefStanding | null;
  ownTarget: boolean;
  repoState: RepoOperationState;
  status: GitStatus;
  /**
   * The task's HEAD oid when there is no target (the standing carries it otherwise); null
   * when unknown (detached, unborn, unreadable). Absent with a target.
   */
  head?: string | null;
}

export interface IntegrationReaders {
  standing(cwd: string, ref: string): Promise<RefStanding>;
  repoState(cwd: string): Promise<RepoOperationState>;
  status(cwd: string): Promise<GitStatus>;
}

const DEFAULT_READERS: IntegrationReaders = {
  standing: gitAheadBehind,
  repoState: gitRepoState,
  status: (cwd) => getGitStatus(cwd),
};

/**
 * One read: the status, then where the task stands (`readTargetFacts`).
 */
export async function readIntegration(
  path: string,
  target: TaskTarget | null,
  r: IntegrationReaders = DEFAULT_READERS,
): Promise<IntegrationSnapshot> {
  const [status, repoState] = await Promise.all([r.status(path), r.repoState(path)]);
  if (!target) {
    // The branch's own standing carries HEAD; detached or unborn, it stays unknown.
    let head: string | null = null;
    if (status.branch && !isDetached(status.branch)) {
      try {
        head = (await r.standing(path, status.branch)).headOid;
      } catch {
        head = null;
      }
    }
    return { target: null, plan: null, standing: null, ownTarget: false, repoState, status, head };
  }
  const { plan, standing, ownTarget } = await readTargetFacts(path, target, status.branch, r.standing);
  return {
    target,
    plan,
    standing,
    ownTarget,
    repoState,
    status,
  };
}

export type Prediction =
  | { kind: "up-to-date" }
  | { kind: "pending" }
  | { kind: "clean" }
  | { kind: "conflicts"; files: number; auto: number; manual: number; estimate: number; list?: MeetingFile[] }
  /** The repository names a merge program of its own, which a prediction does not start. */
  | { kind: "merge-driver" }
  | { kind: "failed"; message: string };

/** A failed prediction is retried on the same key at most this often. */
export const FAILED_RETRY_MS = 60_000;

/**
 * `${headOid}\n${oid}` when the state is clean, behind > 0, HEAD is born and the
 * task is not its own target (nothing to update, so nothing to predict); null otherwise.
 */
export function predictionKey(s: IntegrationSnapshot): string | null {
  const st = s.standing;
  if (!st || s.ownTarget || s.repoState.state !== "clean" || st.behind <= 0 || !st.headOid) return null;
  return `${st.headOid}\n${st.oid}`;
}

type PreviewResult =
  | { ok: true; files: number; auto: number; manual: number; estimate: number }
  | { ok: false; message: string };

/** Previews merging `oid` into the HEAD of `cwd`, through the engine. */
async function defaultPreview(cwd: string, oid: string): Promise<PreviewResult> {
  const p = useMergePreview(() => cwd);
  await p.computePreview(oid, "merge");
  if (p.error.value !== null) return { ok: false, message: p.error.value };
  const s = p.summary.value;
  if (!s) return { ok: false, message: "no preview" };
  return {
    ok: true,
    files: s.conflictingFiles,
    auto: s.autoResolvableFiles,
    manual: s.manualFiles,
    estimate: p.estimatedAutoResolutions.value,
  };
}

/** A meeting as Integration says it; null when this git cannot simulate one (`preview` answers instead). */
function predictionOf(m: Meeting): Prediction | null {
  switch (m.kind) {
    case "clean":
      return { kind: "clean" };
    case "failed":
      return m;
    case "unavailable":
      return m.why === "merge-driver" ? { kind: "merge-driver" } : null;
    case "conflicts": {
      const bar = useResolutionSelection().minScore.value;
      return {
        kind: "conflicts",
        files: m.files.length,
        auto: m.files.length - m.toDecide,
        manual: m.toDecide,
        estimate: m.autoScores.filter((score) => score >= bar).length,
        list: m.files,
      };
    }
  }
}

export interface IntegrationDeps {
  /** The workspace's predictions, shared with the sidebar; without them, `preview`. */
  ask?: AskMeeting | null;
  readers?: IntegrationReaders;
  loadChanges?: (path: string) => Promise<TaskChanges>;
  preview?: (cwd: string, oid: string) => Promise<PreviewResult>;
  /** The clock for the failed-prediction retry delay. */
  now?: () => number;
}

export function useIntegrationState(
  path: Readonly<Ref<string>>,
  watcher: TreeWatcher | null,
  opts: { active: Readonly<Ref<boolean>>; suspended: Readonly<Ref<boolean>> },
  deps: IntegrationDeps = {},
): {
  snapshot: ShallowRef<IntegrationSnapshot | null>;
  error: Readonly<Ref<string | null>>;
  prediction: ShallowRef<Prediction | null>;
  refresh(): Promise<void>;
  /** The snapshot alone (status, operation, standing): not the target's changed files. */
  refreshSnapshot(): Promise<void>;
  catchUp(): void;
} {
  const readers = deps.readers ?? DEFAULT_READERS;
  const preview = deps.preview ?? defaultPreview;
  const now = deps.now ?? Date.now;
  const gated = useGatedWatcher(shallowRef(watcher), opts.active);
  const { active, suspended } = opts;

  const changes = useWatchedLoad<TaskChanges>(path, gated, deps.loadChanges ?? taskChanges, {
    active,
    kinds: ["refs", "head"],
  });

  // Not read before the target is: a snapshot with a null target would flash
  // "no target" while it loads. Suspended, the value it has stays.
  // `held` is assigned right after: the first load starts synchronously, inside the call.
  let held: ShallowRef<IntegrationSnapshot | null> | null = null;
  const snap = useWatchedLoad<IntegrationSnapshot | null>(
    path,
    gated,
    async (p) => {
      if (suspended.value) return held?.value ?? null;
      const c = changes.data.value;
      if (!c) return null;
      const read = await readIntegration(p, c.target, readers);
      // An update started while this read ran: it may have seen the merge half-done.
      if (suspended.value) return held?.value ?? null;
      return read;
    },
    { active, kinds: ["refs", "head", "index", "mergeState"] },
  );

  held = snap.data as ShallowRef<IntegrationSnapshot | null>;

  // Re-read when the target itself changes (not on each reload of its list).
  watch(
    () => {
      const t = changes.data.value?.target;
      return t === undefined ? null : `${t?.ref ?? ""}\n${t?.source ?? ""}`;
    },
    (key, before) => {
      if (key !== before && key !== null) void snap.refresh();
    },
  );
  watch(suspended, (now, before) => {
    if (before && !now) void snap.refresh();
  });

  // Prediction, cached per key.
  const prediction = shallowRef<Prediction | null>(null);
  let lastKey: string | null = null;
  let predSeq = 0;
  let failedAt = 0;
  watch(
    snap.data,
    (s) => {
      const key = s ? predictionKey(s) : null;
      if (key === null) {
        predSeq++;
        lastKey = null;
        if (s && !s.ownTarget && s.standing && s.standing.behind <= 0) {
          if (prediction.value?.kind !== "up-to-date") prediction.value = { kind: "up-to-date" };
        } else {
          prediction.value = null;
        }
        return;
      }
      let retry = false;
      if (key === lastKey) {
        const cur = prediction.value;
        if (cur?.kind !== "failed" || now() - failedAt < FAILED_RETRY_MS) return;
        retry = true; // keep showing `failed` until the new result arrives
      }
      lastKey = key;
      if (retry) failedAt = now();
      const mine = ++predSeq;
      if (!retry) prediction.value = { kind: "pending" };
      void (async () => {
        let next: Prediction;
        try {
          const { headOid, oid } = s!.standing!;
          const asked = deps.ask ? predictionOf(await deps.ask(path.value, { ref: s!.plan!.ref, ours: headOid!, theirs: oid })) : null;
          const res = asked ? null : await preview(path.value, oid);
          if (asked || !res) next = asked!;
          else next = !res.ok
            ? { kind: "failed", message: res.message }
            : res.files === 0
              ? { kind: "clean" }
              : { kind: "conflicts", files: res.files, auto: res.auto, manual: res.manual, estimate: res.estimate };
        } catch (err) {
          next = { kind: "failed", message: err instanceof Error ? err.message : String(err) };
        }
        if (mine !== predSeq) return;
        if (next.kind === "failed") failedAt = now();
        prediction.value = next;
      })();
    },
    { flush: "sync" },
  );

  const error = computed(() => changes.error.value ?? snap.error.value);

  return {
    snapshot: snap.data,
    error,
    prediction,
    async refresh() {
      await changes.refresh();
      await snap.refresh();
    },
    refreshSnapshot: () => snap.refresh(),
    catchUp: () => gated.catchUp(),
  };
}
