// useBranchFreshness.ts — Session's status bar for the shown task: is its branch up to date
// with its remote and with its target, and Pull / Push. The repository is kept fresh by the
// shared fetch poller; the task's own worktree is read again after each fetch, on task
// change and after each action. Pull is a fast-forward, or a rebase when diverged; Push is
// Integration's push, with Integration's refusals and sentences. Lazy: workspace chunk only.

import { computed, readonly, ref, shallowRef, watch, type Ref } from "vue";
import {
  getGitStatus,
  gitExec,
  gitFastForwardToUpstream,
  gitPull,
  gitRepoState,
  type FastForwardResult,
  type GitPushPullResult,
  type GitStatus,
  type RepoOperationState,
} from "../utils/backend";
import { gitAheadBehind, type RefStanding } from "../utils/backend-integration";
import type { TaskTarget } from "../utils/backend-task-changes";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw } from "../utils/workspaceStrings";
import { pullOffer, pullRefusal, pushOffered, remoteChip, targetChip, type FetchMeta, type PullOffer, type RemoteChip } from "./branchFreshness";
import {
  isDetached,
  isDirty,
  otherOperation,
  pushRefusal,
  refusalSentence,
  type AgentState,
  type Refusal,
} from "./integrationRefusal";
import { readTargetStanding, type TargetStanding } from "./taskAhead";
import { backendIntegrationActionDeps, createIntegrationActions, type ActionOutcome } from "./useIntegrationActions";
import { STOPPED_KEYS } from "./useIntegrationFlow";
import { holdRepoTicks, useRepoFetchPoller, whenRepoIdle } from "./useRepoFetchPoller";

export interface FreshnessReaders {
  status(cwd: string): Promise<GitStatus>;
  repoState(cwd: string): Promise<RepoOperationState>;
  standing(cwd: string, ref: string): Promise<RefStanding>;
  /** The repository's remote names (`git remote`), for `targetChip`. */
  remotes(cwd: string): Promise<string[]>;
  fastForward(cwd: string): Promise<FastForwardResult>;
  /** `gitPull(cwd, "rebase", false)`: no autostash, a dirty tree is refused before. */
  pullRebase(cwd: string): Promise<GitPushPullResult>;
  /** Integration's push. */
  push(taskPath: string, repoPath: string): Promise<ActionOutcome>;
}

export function backendFreshnessReaders(): FreshnessReaders {
  return {
    status: (cwd) => getGitStatus(cwd),
    repoState: (cwd) => gitRepoState(cwd),
    standing: (cwd, r) => gitAheadBehind(cwd, r),
    remotes: async (cwd) => {
      const r = await gitExec(cwd, ["remote"]);
      if (r.exitCode !== 0) throw new Error(r.stderr.trim() || "git remote failed");
      return r.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
    },
    fastForward: (cwd) => gitFastForwardToUpstream(cwd),
    pullRebase: (cwd) => gitPull(cwd, "rebase", false),
    push: (taskPath, repoPath) =>
      createIntegrationActions(() => taskPath, () => repoPath, backendIntegrationActionDeps()).push(),
  };
}

type Busy = "pull" | "push" | "fetch" | null;
type PollerOptions = Omit<Parameters<typeof useRepoFetchPoller>[0], "repo">;

/** Why `gitFastForwardToUpstream` refused; null when nothing needs saying (already up to date). */
function fastForwardSentence(r: FastForwardResult): string | null {
  switch (r.reason) {
    case "upToDate":
      return null;
    case "detached":
      return tw("integration.detached");
    case "conflicts":
    case "trackedEdits":
      return tw("integration.dirty");
    case "operation":
      return tw("freshness.ff.operation");
    case "noUpstream":
      return tw("freshness.ff.noUpstream");
    case "localCommits":
      return tw("freshness.ff.localCommits");
    default:
      return tw("freshness.pullFailed", r.stderr?.trim() || r.reason || "git merge --ff-only");
  }
}

function message(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * The status bar's sentence: the last clicked action's refusal, stop or failure. `notice`
 * for what is no error (a push stopped because the remote already has the commits, as
 * Integration shows it), `error` for everything else. Null when there is nothing to say.
 */
export type FreshnessLine = { text: string; kind: "notice" | "error" } | null;

type Task = { path: string; repo: string };

/** What Session's status bar draws: the unwrapped state of `useBranchFreshness`. */
export interface FreshnessView {
  remote: RemoteChip;
  /** The remote branch the counts are against (`origin/main`): where a push goes, else the upstream. Null before the status is read. */
  remoteRef: string | null;
  /** `ref` is the full ref (tooltip, aria-label); `label` its short name, the remote dropped. */
  target: { ref: string; label: string; behind: number; stale: boolean } | null;
  pull: { offer: PullOffer; refusal: Refusal | null };
  push: { offered: boolean; refusal: Refusal | null };
  busy: Busy;
  line: FreshnessLine;
}

/** What one read of a task's worktree found; null where a read failed. */
interface Facts {
  status: GitStatus | null;
  repoState: RepoOperationState | null;
  standing: TargetStanding | null;
}

const NO_FACTS: Facts = { status: null, repoState: null, standing: null };

/**
 * Pull's offer and refusal from one task's facts. Fails closed: without a status or a
 * repository state (a read failed), nothing is offered; nor while the remote chip is unknown
 * (before the first fetch, offline, no branch): a Pull beside "…" would claim a known count.
 * A branch pushed to an address is the exception: its chip is unknown for the push only, and
 * Pull is counted against the upstream.
 */
function pullFor(f: Facts, meta: FetchMeta, agent: AgentState, anyway: boolean): { offer: PullOffer; refusal: Refusal | null } {
  if (!f.status || !f.repoState) return { offer: null, refusal: null };
  if (remoteChip({ ...f.status, pushToAddress: false }, meta, f.repoState.state).kind === "unknown") return { offer: null, refusal: null };
  const offer = pullOffer(f.status, f.repoState.state);
  const refusal = pullRefusal({
    offer,
    agent,
    state: f.repoState.state,
    detached: isDetached(f.status.branch),
    dirty: isDirty(f.status),
    anyway,
  });
  return { offer, refusal };
}

/** Push's offer and refusal (Integration's `pushRefusal`); fails closed as `pullFor`. */
function pushFor(f: Facts, agent: AgentState, anyway: boolean): { offered: boolean; refusal: Refusal | null } {
  if (!f.status || !f.repoState) return { offered: false, refusal: null };
  const offered = pushOffered(f.status, f.repoState.state);
  const refusal = offered
    ? pushRefusal({ state: f.repoState.state, detached: isDetached(f.status.branch), agent, anyway })
    : null;
  return { offered, refusal };
}

/**
 * `task` is null when Session shows no task. The poller fetches `task.repo` (shared by all
 * the repository's worktrees); everything else reads `task.path`. A read is applied only
 * while the task it was made for is still shown and no newer read landed.
 *
 * An action acts only on the task it was clicked for, and decides from facts read for that
 * task after the wait for an in-flight fetch: after each wait it gives up, without acting,
 * when another task is shown. `line` is set only by a clicked action (pull, push, a chip
 * click), never by a background fetch; it clears on task change and on the next action.
 * One action at a time per task: `busy` is the shown task's, so a switch never blocks the
 * new task's buttons.
 */
export function useBranchFreshness(opts: {
  task: Readonly<Ref<Task | null>>;
  target: Readonly<Ref<TaskTarget | null>>;
  agent: Readonly<Ref<AgentState>>;
  readers?: FreshnessReaders;
  poller?: PollerOptions;
}) {
  const readers = opts.readers ?? backendFreshnessReaders();
  const repo = computed(() => opts.task.value?.repo ?? null);

  const facts = shallowRef<Facts>(NO_FACTS);
  /** A read of the shown task's facts has landed (even a failed one): the remotes to fetch are known. */
  const factsRead = shallowRef(false);
  const remotes = shallowRef<string[] | undefined>(undefined);
  /** Remote names per repository, read once per shown task. */
  const remoteCache = new Map<string, Promise<string[] | undefined>>();
  /** The action running in each task's worktree. Two worktrees of one repository may act
   *  at once: a ref-lock race between them shows as an ordinary failure line. */
  const running = shallowRef<ReadonlyMap<string, Exclude<Busy, null>>>(new Map());
  const line = ref<FreshnessLine>(null);

  /**
   * The remotes the poller fetches for the shown task: its upstream's remote and the target's
   * (the plan ref and the configured ref, each `<remote>/…` for a known remote), so a fork
   * setup (the task on `upstream`, the main checkout on `origin`) sees its own refs move. Empty:
   * git's default remote (no upstream, a local target, or the remote names unread). Null until
   * the task's first read lands: the poller waits for it.
   */
  const fetchRemotes = computed<readonly string[] | null>(() => {
    if (!factsRead.value) return null;
    const names = remotes.value ?? [];
    const remoteOf = (ref: string | null | undefined) =>
      ref
        ? names
            .filter((r) => ref.startsWith(`${r}/`) && ref.length > r.length + 1)
            .reduce<string | null>((best, r) => (best === null || r.length > best.length ? r : best), null)
        : null;
    const out: string[] = [];
    for (const ref of [facts.value.status?.remote, facts.value.standing?.ref, opts.target.value?.ref]) {
      const r = remoteOf(ref);
      if (r !== null && !out.includes(r)) out.push(r);
    }
    return out;
  });
  const { fetchNow, meta } = useRepoFetchPoller({ ...opts.poller, repo, remotes: () => fetchRemotes.value });

  /** Bumped when the task or its target changes: reads started before are dropped. */
  let epoch = 0;
  /** Bumped when the task changes: an action clicked for the previous task stops. */
  let taskEpoch = 0;
  let started = 0;
  let applied = 0;

  const shown = (t: Task) => opts.task.value?.path === t.path;

  function remotesOf(t: Task): Promise<string[] | undefined> {
    let p = remoteCache.get(t.repo);
    if (!p) {
      const read: Promise<string[] | undefined> = readers.remotes(t.path).catch(() => {
        // Not known: try again on the next read (unless a newer read replaced this one).
        if (remoteCache.get(t.repo) === read) remoteCache.delete(t.repo);
        return undefined;
      });
      p = read;
      remoteCache.set(t.repo, p);
    }
    return p;
  }

  /** Read `t`'s facts; shown only while `t` is the shown task and no newer read landed. */
  async function reread(t: Task): Promise<Facts> {
    const e = epoch;
    const id = ++started;
    const [status, repoState, standing, rm] = await Promise.all([
      readers.status(t.path).catch(() => null),
      readers.repoState(t.path).catch(() => null),
      readTargetStanding(t.path, opts.target.value, readers.standing),
      remotesOf(t),
    ]);
    const f: Facts = { status, repoState, standing };
    if (e === epoch && shown(t) && id > applied) {
      applied = id;
      facts.value = f;
      remotes.value = rm;
      factsRead.value = true;
    }
    return f;
  }
  const rereadShown = () => {
    const t = opts.task.value;
    if (t) void reread(t);
  };

  // Sync: the epoch moves with the task, before any action can look at it.
  watch(
    () => opts.task.value?.path ?? null,
    () => {
      epoch++;
      taskEpoch++;
      facts.value = NO_FACTS;
      factsRead.value = false;
      remotes.value = undefined;
      remoteCache.clear();
      line.value = null;
      rereadShown();
    },
    { immediate: true, flush: "sync" },
  );
  watch(
    () => opts.target.value?.ref ?? null,
    () => {
      epoch++;
      facts.value = { ...facts.value, standing: null };
      rereadShown();
    },
  );
  // Each settled fetch (a tick's or a click's) brings new remote refs: read again.
  // The remote names are read again too, so a remote added meanwhile is seen within one tick.
  watch([() => meta.value.lastOk, () => meta.value.lastError], () => {
    const t = opts.task.value;
    if (t) remoteCache.delete(t.repo);
    rereadShown();
  });

  const remote = computed<RemoteChip>(() => remoteChip(facts.value.status, meta.value, facts.value.repoState?.state ?? null));
  /** The status counts against the push remote's branch when it differs, else the upstream, else the branch of the same name. */
  const remoteRef = computed(() => {
    const st = facts.value.status;
    return st ? (st.pushRemote ?? st.remote ?? st.branch) : null;
  });
  const target = computed(() => {
    const chip = targetChip(facts.value.standing, facts.value.status?.branch ?? null, remotes.value);
    if (!chip) return null;
    const m = meta.value;
    // Only a remote-tracking target (`<remote>/…` for a known remote) goes stale with the fetch.
    // Its label drops that remote (the longest known name that matches, `team/eu` before `team`);
    // a local ref, or one under no known remote, keeps its full name.
    const remote = (remotes.value ?? [])
      .filter((r) => chip.ref.startsWith(`${r}/`) && chip.ref.length > r.length + 1)
      .reduce<string | null>((best, r) => (best === null || r.length > best.length ? r : best), null);
    const label = remote === null ? chip.ref : chip.ref.slice(remote.length + 1);
    return { ...chip, label, stale: remote !== null && (m.lastError !== null || (m.lastOk === null && m.hasRemote)) };
  });
  const pull = computed(() => pullFor(facts.value, meta.value, opts.agent.value, false));
  const push = computed(() => pushFor(facts.value, opts.agent.value, false));
  const busy = computed<Busy>(() => {
    const t = opts.task.value;
    return t ? (running.value.get(t.path) ?? null) : null;
  });

  function setRunning(path: string, kind: Exclude<Busy, null> | null) {
    const next = new Map(running.value);
    if (kind) next.set(path, kind);
    else next.delete(path);
    running.value = next;
  }

  /**
   * Run a clicked action for the shown task `t`. `still()` is false once another task was
   * shown, even if `t` is shown again: the body gives up after each wait when it is. `say`
   * writes whenever `t` is the task shown at that moment, so a result survives a switch away
   * and back.
   * Does nothing while an action runs in `t`'s worktree, or with no task.
   */
  async function act(
    kind: Exclude<Busy, null>,
    body: (t: Task, still: () => boolean, say: (text: string, k?: "notice" | "error") => void) => Promise<void>,
  ) {
    const t = opts.task.value;
    if (!t || running.value.has(t.path)) return;
    const e = taskEpoch;
    const still = () => e === taskEpoch && shown(t);
    const say = (text: string, k: "notice" | "error" = "error") => {
      if (shown(t)) line.value = { text, kind: k };
    };
    line.value = null;
    setRunning(t.path, kind);
    try {
      await body(t, still, say);
    } finally {
      setRunning(t.path, null);
    }
  }

  function refresh(): Promise<void> {
    return act("fetch", async (t, still, say) => {
      // The remotes to fetch come from the task's facts: read them first if none landed yet.
      if (!factsRead.value) {
        await reread(t);
        if (!still()) return;
      }
      await fetchNow();
      if (!still()) return;
      await reread(t);
      const err = meta.value.lastError;
      if (err) say(tw(err === "offline" ? "freshness.fetchOffline" : "freshness.fetchFailed"));
    });
  }

  function doPull(anyway = false): Promise<void> {
    return act("pull", async (t, still, say) => {
      let release = () => {};
      try {
        await whenRepoIdle(t.repo);
        // Synchronously after the wait: no tick can start a fetch beside the pull's own.
        release = holdRepoTicks(t.repo);
        if (!still()) return;
        const f = await reread(t);
        if (!still()) return;
        // `t` is still shown, so the agent read now is `t`'s, as it is after the wait.
        const { offer, refusal } = pullFor(f, meta.value, opts.agent.value, anyway);
        if (!offer) return;
        if (refusal) return say(refusalSentence(refusal, "freshness.pullAgentWorking"));
        if (offer.kind === "ff") {
          const r = await readers.fastForward(t.path);
          const text = r.fastForwarded ? null : fastForwardSentence(r);
          if (text) say(text);
        } else {
          const r = await readers.pullRebase(t.path);
          if (!r.success) {
            const after = await readers.repoState(t.path).catch(() => null);
            say(
              otherOperation(after?.state ?? "clean") === "rebase"
                ? tw("freshness.rebaseStopped")
                : tw("freshness.pullFailed", r.message.trim() || "git pull --rebase"),
            );
          }
        }
      } catch (e) {
        say(tw("freshness.pullFailed", message(e)));
      } finally {
        release();
      }
      await reread(t);
    });
  }

  function doPush(anyway = false): Promise<void> {
    return act("push", async (t, still, say) => {
      const failKey: WorkspaceKey = "integration.pushFailed";
      let release = () => {};
      try {
        await whenRepoIdle(t.repo);
        // Synchronously after the wait: no tick can start a fetch beside the push's own.
        release = holdRepoTicks(t.repo);
        if (!still()) return;
        const f = await reread(t);
        if (!still()) return;
        const { offered, refusal } = pushFor(f, opts.agent.value, anyway);
        if (!offered) return;
        if (refusal) return say(refusalSentence(refusal, "integration.pushAgentWorking"));
        const out = await readers.push(t.path, t.repo);
        // Integration's classification: "nothing to push" is a notice, other stops are errors.
        if (out.kind === "stopped") say(tw(STOPPED_KEYS[out.reason]), out.reason === "up-to-date" ? "notice" : "error");
        else if (out.kind === "failed") say(tw(failKey, out.message));
      } catch (e) {
        say(tw(failKey, message(e)));
      } finally {
        release();
      }
      await reread(t);
    });
  }

  return {
    remote, remoteRef,
    target,
    pull,
    push,
    busy,
    line: readonly(line),
    refresh,
    doPull,
    doPush,
  };
}
