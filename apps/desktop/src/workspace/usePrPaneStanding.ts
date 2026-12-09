/**
 * usePrPaneStanding.ts: the PR view's own standing of the task's pull request (the pane's
 * PR view, v4). Same lookup as Integration's (`createPrStanding`, same deps), but it reads
 * the task's HEAD and branch itself on every refresh: the agent may `git switch` under an
 * open view, and the view then follows the new branch's PR. Nothing is read while the view
 * is not shown (the standing's own timers are gated on it), and
 * `notifyPrChanged(taskPath)` from Integration refreshes it.
 *
 * Window focus is the owner's (WorkspaceBody calls `refresh()` on focus, with the panel's):
 * the inner standing gets no events of its own, so one focus is one lookup. A return to
 * visible (which restarts the inner timers, stopped while hidden) is heard here, and reads
 * the branch first like any refresh.
 */
import { shallowRef, watch, type Ref, type ShallowRef } from "vue";
import { getGitStatus, gitRemoteInfo, type GitStatus } from "../utils/backend";
import { gitAheadBehind } from "../utils/backend-integration";
import { ghBranchPr, ghPrChecks, ghPrDetail } from "../utils/backend-pr";
import { branchPublished } from "./pushStanding";
import { createPrStanding, type PrStanding } from "./usePrStanding";
import { onPrChanged } from "./prPaneSignal";

/** The readers, replaceable by tests. */
export interface PrPaneReaders {
  isGithub(repoPath: string): Promise<boolean>;
  branchPr: typeof ghBranchPr;
  checks: typeof ghPrChecks;
  detail: typeof ghPrDetail;
  status(cwd: string): Promise<GitStatus>;
  headOid(cwd: string, branch: string): Promise<string | null>;
  published(cwd: string, status: GitStatus): Promise<boolean | null>;
}

/** The inner standing listens to nothing: focus and visibility are handled around it. */
const NO_EVENTS: Pick<Window, "addEventListener" | "removeEventListener"> = {
  addEventListener() {},
  removeEventListener() {},
};

const REAL: PrPaneReaders = {
  isGithub: async (repoPath) => (await gitRemoteInfo(repoPath))?.provider === "github",
  branchPr: ghBranchPr,
  checks: ghPrChecks,
  detail: ghPrDetail,
  status: (cwd) => getGitStatus(cwd),
  headOid: async (cwd, branch) => (await gitAheadBehind(cwd, branch)).headOid,
  published: (cwd, status) => branchPublished(cwd, status),
};

export function usePrPaneStanding(
  o: {
    taskPath: () => string;
    repoPath: () => string;
    branch: () => string;
    shown: Readonly<Ref<boolean>>;
  },
  readers: Partial<PrPaneReaders> = {},
): {
  standing: ShallowRef<PrStanding>;
  /** Read again; true once the standing holds this read's answer (or a newer one it waited
   *  for), false when it did not complete as the latest read: superseded by a newer local
   *  read, stopped, not shown, or the first read handed to the inner standing (not awaited). */
  refresh(): Promise<boolean>;
  stop(): void;
} {
  const r: PrPaneReaders = { ...REAL, ...readers };
  /** What the last local read found: undefined until read; the branch is what the task is on now. */
  let localHead: string | null | undefined;
  let localBranch: string | null = null;
  let localPublished: boolean | null = null;
  let localKey = "";
  let generation = 0;
  let stopped = false;
  /** Gates the inner standing: it looks up only once the local state is read. */
  const innerShown = shallowRef(false);

  const inner = createPrStanding({
    repoPath: o.repoPath,
    branch: () => localBranch ?? o.branch(),
    shown: innerShown,
    isGithub: r.isGithub,
    branchPr: r.branchPr,
    checks: r.checks,
    localHead: () => localHead,
    published: async () => localPublished,
    detail: r.detail,
    now: () => Date.now(),
    setTimer: (fn, ms) => {
      const id = setTimeout(fn, ms);
      return () => clearTimeout(id);
    },
    hidden: () => document.hidden,
    events: NO_EVENTS,
  });

  /** Reads the task's branch, HEAD and publication; false when superseded or stopped. */
  async function readLocal(): Promise<boolean> {
    const mine = ++generation;
    const cwd = o.taskPath();
    const key = `${cwd}\n${o.repoPath()}`;
    if (key !== localKey) {
      // Another task: the earlier one's local state is not this one's.
      localKey = key;
      localHead = undefined;
      localBranch = null;
      localPublished = null;
    }
    let head: string | null = null;
    let branch: string | null = null;
    let published: boolean | null = null;
    try {
      const status = await r.status(cwd);
      // A detached HEAD has no branch of its own: the task's branch from the caller.
      branch = status.branch && status.branch !== "HEAD" ? status.branch : null;
      if (branch) {
        head = await r.headOid(cwd, branch);
        published = await r.published(cwd, status);
      }
    } catch {
      /* unknown: head null (a merged / closed PR is taken as the task's), no own branch */
    }
    if (mine !== generation || stopped) return false;
    localHead = head;
    localBranch = branch;
    localPublished = published;
    return true;
  }

  async function refresh(): Promise<boolean> {
    if (stopped || !o.shown.value) return false;
    if (!(await readLocal())) return false;
    if (!innerShown.value) {
      innerShown.value = true; // its own watch reads at once
      return false;
    }
    await inner.refresh();
    return !stopped;
  }

  const unwatch = watch(
    o.shown,
    (on) => {
      if (on) void refresh();
      else {
        generation++;
        innerShown.value = false;
      }
    },
    { flush: "sync", immediate: true },
  );
  const unsubscribe = onPrChanged((taskPath) => {
    if (taskPath === o.taskPath()) void refresh();
  });
  const onVisibility = () => {
    if (!document.hidden) void refresh();
  };
  document.addEventListener("visibilitychange", onVisibility);

  function stop(): void {
    stopped = true;
    generation++;
    unwatch();
    unsubscribe();
    document.removeEventListener("visibilitychange", onVisibility);
    innerShown.value = false;
    inner.stop();
  }

  return { standing: inner.standing, refresh, stop };
}
