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
import { pullOffer, pullRefusal, pushOffered, remoteChip, targetChip, type PullOffer, type RemoteChip } from "./branchFreshness";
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
import { useRepoFetchPoller, whenRepoIdle } from "./useRepoFetchPoller";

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
 * `task` is null when Session shows no task. The poller fetches `task.repo` (shared by all
 * the repository's worktrees); everything else reads `task.path`. A read started before the
 * task (or its target) changed is dropped. `line` is set only by a clicked action (pull,
 * push, a chip click), never by a background fetch; it clears on task change and on the
 * next action. One action at a time.
 */
export function useBranchFreshness(opts: {
  task: Readonly<Ref<{ path: string; repo: string } | null>>;
  target: Readonly<Ref<TaskTarget | null>>;
  agent: Readonly<Ref<AgentState>>;
  readers?: FreshnessReaders;
  poller?: PollerOptions;
}) {
  const readers = opts.readers ?? backendFreshnessReaders();
  const repo = computed(() => opts.task.value?.repo ?? null);
  const { fetchNow, meta } = useRepoFetchPoller({ ...opts.poller, repo });

  const status = shallowRef<GitStatus | null>(null);
  const repoState = shallowRef<RepoOperationState | null>(null);
  const standing = shallowRef<TargetStanding | null>(null);
  const remotes = shallowRef<string[] | undefined>(undefined);
  const busy = ref<Busy>(null);
  const line = ref("");

  /** Bumped when the task or its target changes: reads started before are dropped. */
  let epoch = 0;
  /** Bumped when the task changes: an action's sentence about the previous task is dropped. */
  let taskEpoch = 0;
  let started = 0;
  let applied = 0;

  async function reread(): Promise<void> {
    const t = opts.task.value;
    if (!t) return;
    const e = epoch;
    const id = ++started;
    const [s, rs, ts, rm] = await Promise.all([
      readers.status(t.path).catch(() => null),
      readers.repoState(t.path).catch(() => null),
      readTargetStanding(t.path, opts.target.value, readers.standing),
      readers.remotes(t.path).catch(() => undefined),
    ]);
    // A newer read already landed, or the task changed meanwhile.
    if (e !== epoch || id < applied) return;
    applied = id;
    status.value = s;
    repoState.value = rs;
    standing.value = ts;
    remotes.value = rm;
  }

  watch(
    () => opts.task.value?.path ?? null,
    () => {
      epoch++;
      taskEpoch++;
      status.value = null;
      repoState.value = null;
      standing.value = null;
      remotes.value = undefined;
      line.value = "";
      void reread();
    },
    { immediate: true },
  );
  watch(
    () => opts.target.value?.ref ?? null,
    () => {
      epoch++;
      standing.value = null;
      void reread();
    },
  );
  // Each settled fetch (a tick's or a click's) brings new remote refs: read again.
  watch([() => meta.value.lastOk, () => meta.value.lastError], () => void reread());

  const remote = computed<RemoteChip>(() => remoteChip(status.value, meta.value));
  const target = computed(() => targetChip(standing.value, status.value?.branch ?? null, remotes.value));

  function facts(anyway: boolean) {
    const s = status.value;
    return {
      state: repoState.value?.state ?? "clean",
      detached: s ? isDetached(s.branch) : false,
      agent: opts.agent.value,
      dirty: s ? isDirty(s) : false,
      anyway,
    } as const;
  }
  const pullFor = (anyway: boolean): { offer: PullOffer; refusal: Refusal | null } => {
    const offer = pullOffer(status.value);
    return { offer, refusal: pullRefusal({ offer, ...facts(anyway) }) };
  };
  const pushFor = (anyway: boolean): { offered: boolean; refusal: Refusal | null } => {
    const offered = pushOffered(status.value);
    const { state, detached, agent } = facts(anyway);
    return { offered, refusal: offered ? pushRefusal({ state, detached, agent, anyway }) : null };
  };
  const pull = computed(() => pullFor(false));
  const push = computed(() => pushFor(false));

  /**
   * Run a clicked action on the shown task: clear the line, mark busy, and `say` a sentence
   * only while the same task is shown. Does nothing while another action runs or with no task.
   */
  async function act(kind: Exclude<Busy, null>, body: (t: { path: string; repo: string }, say: (text: string) => void) => Promise<void>) {
    const t = opts.task.value;
    if (!t || busy.value !== null) return;
    const e = taskEpoch;
    const say = (text: string) => {
      if (e === taskEpoch) line.value = text;
    };
    line.value = "";
    busy.value = kind;
    try {
      await body(t, say);
    } finally {
      busy.value = null;
    }
  }

  function refresh(): Promise<void> {
    return act("fetch", async (_t, say) => {
      await fetchNow();
      await reread();
      const err = meta.value.lastError;
      if (err) say(tw(err === "offline" ? "freshness.fetchOffline" : "freshness.fetchFailed"));
    });
  }

  function doPull(anyway = false): Promise<void> {
    return act("pull", async (t, say) => {
      try {
        await whenRepoIdle(t.repo);
        await reread();
        const { offer, refusal } = pullFor(anyway);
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
      }
      await reread();
    });
  }

  function doPush(anyway = false): Promise<void> {
    return act("push", async (t, say) => {
      const failKey: WorkspaceKey = "integration.pushFailed";
      try {
        await whenRepoIdle(t.repo);
        await reread();
        const { offered, refusal } = pushFor(anyway);
        if (!offered) return;
        if (refusal) return say(refusalSentence(refusal, "integration.pushAgentWorking"));
        const out = await readers.push(t.path, t.repo);
        if (out.kind === "stopped") say(tw(STOPPED_KEYS[out.reason]));
        else if (out.kind === "failed") say(tw(failKey, out.message));
      } catch (e) {
        say(tw(failKey, message(e)));
      }
      await reread();
    });
  }

  return {
    remote,
    target,
    pull,
    push,
    busy: readonly(busy),
    line: readonly(line),
    refresh,
    doPull,
    doPush,
  };
}
