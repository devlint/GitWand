import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { effectScope, ref } from "vue";
import type { FastForwardResult, GitPushPullResult, GitStatus, RepoOperationState } from "../../utils/backend";
import type { RefStanding } from "../../utils/backend-integration";
import type { TaskTarget } from "../../utils/backend-task-changes";
import { tw } from "../../utils/workspaceStrings";
import type { AgentState } from "../integrationRefusal";
import type { ActionOutcome } from "../useIntegrationActions";
import { FETCH_INTERVAL_MS, _resetRepoFetch, repoFetch } from "../useRepoFetchPoller";
import { useBranchFreshness, type FreshnessReaders } from "../useBranchFreshness";

const OK: GitPushPullResult = { success: true, message: "" };

function st(p: Partial<GitStatus> = {}): GitStatus {
  return {
    branch: "feat",
    remote: "origin/feat",
    remoteBranchExists: true,
    ahead: 0,
    behind: 0,
    mainCommitCount: 0,
    pushRemote: null,
    aheadPush: 0,
    staged: [],
    unstaged: [],
    untracked: [],
    conflicted: [],
    ...p,
  };
}

function rs(state: RepoOperationState["state"] = "clean"): RepoOperationState {
  return { state, hasConflict: false, operationHead: null, targetBranch: null, step: 0, total: 0 };
}

function standing(behind = 0): RefStanding {
  return { oid: "t", headOid: "h", ahead: 0, behind, localBranch: false, upstream: null, remote: "origin" };
}

/** Fake readers: per-path status, spies on the actions. */
function fakeReaders(init: Record<string, GitStatus> = {}) {
  const statuses: Record<string, GitStatus> = { ...init };
  const states: Record<string, RepoOperationState> = {};
  const holds: Record<string, Promise<void> | undefined> = {};
  const failStates = new Set<string>();
  const r = {
    statuses,
    states,
    holds,
    failStates,
    /** The status as it is when the read starts, returned once its hold (if any) is released. */
    status: vi.fn(async (cwd: string) => {
      const s = statuses[cwd] ?? st();
      const h = holds[cwd];
      if (h) await h;
      return s;
    }),
    repoState: vi.fn(async (cwd: string) => {
      if (failStates.has(cwd)) throw new Error("unreadable");
      return states[cwd] ?? rs();
    }),
    standing: vi.fn(async (_cwd: string, _ref: string) => standing(0)),
    remotes: vi.fn(async (_cwd: string) => ["origin"]),
    fastForward: vi.fn(async (_cwd: string): Promise<FastForwardResult> => ({ fastForwarded: true, behind: 1 })),
    pullRebase: vi.fn(async (_cwd: string): Promise<GitPushPullResult> => OK),
    push: vi.fn(async (_t: string, _r: string): Promise<ActionOutcome> => ({ kind: "done" })),
  };
  return r satisfies FreshnessReaders;
}

const noFetch = vi.fn(async (_repo: string): Promise<GitPushPullResult> => OK);
const poller = { fetch: noFetch, readRemotes: async () => "origin\n", online: async () => true, visible: ref(true) };

function mount(readers: FreshnessReaders, task: { path: string; repo: string } | null = { path: "/a", repo: "/repo" }) {
  const t = ref(task);
  const target = ref<TaskTarget | null>({ ref: "main", source: "default-branch" });
  const agent = ref<AgentState>(null);
  const scope = effectScope();
  const f = scope.run(() => useBranchFreshness({ task: t, target, agent, readers, poller }))!;
  return { f, task: t, target, agent, stop: () => scope.stop() };
}

/** Let promises and the poller's 0 ms timer run. */
async function settle() {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
}

beforeEach(() => {
  _resetRepoFetch();
  noFetch.mockClear();
});
afterEach(() => vi.useRealTimers());

const text = (m: { f: { line: { value: { text: string } | null } } }) => m.f.line.value?.text ?? "";

/** A held `/repo` fetch: actions wait for it. */
function holdFetch(repo = "/repo") {
  let release!: () => void;
  const held = new Promise<void>((res) => (release = res));
  void repoFetch(repo, async () => {
    await held;
    return OK;
  });
  return release;
}

function hold(r: ReturnType<typeof fakeReaders>, path: string) {
  let release!: () => void;
  r.holds[path] = new Promise<void>((res) => (release = res));
  return () => {
    r.holds[path] = undefined;
    release();
  };
}

describe("useBranchFreshness", () => {
  it("reads the shown task: chips and offers", async () => {
    const r = fakeReaders({ "/a": st({ behind: 2 }) });
    r.standing.mockImplementation(async () => standing(3));
    const m = mount(r);
    await settle();
    expect(m.f.remote.value).toMatchObject({ kind: "counts", behind: 2, ahead: 0 });
    expect(m.f.pull.value).toEqual({ offer: { kind: "ff" }, refusal: null });
    expect(m.f.push.value.offered).toBe(false);
    expect(m.f.target.value).toEqual({ ref: "main", label: "main", behind: 3, stale: false });
    m.stop();
  });

  it("a read that lands after the task changed is dropped", async () => {
    const r = fakeReaders({ "/a": st({ behind: 5 }), "/b": st({ ahead: 1 }) });
    const releaseA = hold(r, "/a");
    const m = mount(r);
    await settle();
    const releaseB = hold(r, "/b");
    m.task.value = { path: "/b", repo: "/repo" };
    await settle();
    releaseA();
    await settle();
    // /a's late read is not shown for /b: still unknown, not /a's counts.
    expect(m.f.remote.value.kind).toBe("unknown");
    releaseB();
    await settle();
    expect(m.f.remote.value).toMatchObject({ kind: "counts", ahead: 1, behind: 0 });
    m.stop();
  });

  it("a read from a previous showing of the same task is dropped", async () => {
    const r = fakeReaders({ "/a": st({ behind: 5 }), "/b": st() });
    const releaseOld = hold(r, "/a");
    const m = mount(r);
    await settle();
    // /b's read does not land: no newer read is applied that would hide the old one.
    const releaseB = hold(r, "/b");
    m.task.value = { path: "/b", repo: "/repo" };
    await settle();
    r.statuses["/a"] = st({ ahead: 1 });
    const releaseNew = hold(r, "/a");
    m.task.value = { path: "/a", repo: "/repo" };
    await settle();
    releaseOld();
    await settle();
    // The first showing's read (behind 5) belongs to an older epoch.
    expect(m.f.remote.value.kind).toBe("unknown");
    releaseNew();
    await settle();
    expect(m.f.remote.value).toMatchObject({ kind: "counts", ahead: 1, behind: 0 });
    releaseB();
    await settle();
    m.stop();
  });

  // `gh pr checkout` of a fork may leave a real upstream and an address to push to.
  it("a branch pushed to an address still pulls from its upstream", async () => {
    const r = fakeReaders({ "/a": st({ behind: 2, pushToAddress: true }) });
    const m = mount(r);
    await settle();
    await m.f.refresh();
    expect(m.f.remote.value.kind).toBe("unknown");
    expect(m.f.push.value.offered).toBe(false);
    expect(m.f.pull.value).toEqual({ offer: { kind: "ff" }, refusal: null });
    await m.f.doPull();
    expect(r.fastForward).toHaveBeenCalledWith("/a");
    m.stop();
  });

  it("before a fetch has succeeded, a branch pushed to an address offers no pull", async () => {
    noFetch.mockResolvedValueOnce({ success: false, message: "unreachable" });
    const m = mount(fakeReaders({ "/a": st({ behind: 2, pushToAddress: true }) }));
    await settle();
    expect(m.f.pull.value.offer).toBeNull();
    m.stop();
  });

  it("pull waits for the in-flight fetch", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    await settle();
    const release = holdFetch();
    const pulling = m.f.doPull();
    await settle();
    expect(m.f.busy.value).toBe("pull");
    expect(r.fastForward).not.toHaveBeenCalled();
    release();
    await pulling;
    expect(r.fastForward).toHaveBeenCalledWith("/a");
    expect(m.f.busy.value).toBeNull();
    m.stop();
  });

  it("push waits for the in-flight fetch", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1 }) });
    const m = mount(r);
    await settle();
    const release = holdFetch();
    const pushing = m.f.doPush();
    await settle();
    expect(m.f.busy.value).toBe("push");
    expect(r.push).not.toHaveBeenCalled();
    release();
    await pushing;
    expect(r.push).toHaveBeenCalledWith("/a", "/repo");
    m.stop();
  });

  it("a pull clicked for a task that is no longer shown does nothing", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }), "/b": st({ behind: 1 }) });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    const release = holdFetch();
    const pulling = m.f.doPull();
    await settle();
    m.task.value = { path: "/b", repo: "/repo" };
    m.agent.value = null;
    release();
    await pulling;
    expect(r.fastForward).not.toHaveBeenCalled();
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("a push clicked for a task that is no longer shown does nothing", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1 }), "/b": st({ ahead: 1 }) });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    const release = holdFetch();
    const pushing = m.f.doPush();
    await settle();
    m.task.value = { path: "/b", repo: "/repo" };
    m.agent.value = null;
    release();
    await pushing;
    expect(r.push).not.toHaveBeenCalled();
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("an action running in one task does not block the next task's buttons", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }), "/b": st({ ahead: 1 }) });
    const m = mount(r);
    await settle();
    const release = holdFetch("/repo");
    const pulling = m.f.doPull();
    await settle();
    expect(m.f.busy.value).toBe("pull");
    m.task.value = { path: "/b", repo: "/repo2" };
    await settle();
    expect(m.f.busy.value).toBeNull();
    await m.f.doPush();
    expect(r.push).toHaveBeenCalledWith("/b", "/repo2");
    release();
    await pulling;
    m.stop();
  });

  it("pull refused while an agent works", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    expect(m.f.pull.value.refusal).toEqual({ kind: "agent-working" });
    await m.f.doPull();
    expect(m.f.line.value).toEqual({ text: tw("freshness.pullAgentWorking"), kind: "error" });
    expect(r.fastForward).not.toHaveBeenCalled();
    m.stop();
  });

  it("an unknown agent does not block the fast-forward", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    m.agent.value = "unknown";
    await settle();
    await m.f.doPull();
    expect(r.fastForward).toHaveBeenCalled();
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("the fast-forward is refused up front on edited tracked files, not on untracked ones", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1, unstaged: [{ path: "x", status: "modified" }] }) });
    const m = mount(r);
    await settle();
    expect(m.f.pull.value).toEqual({ offer: { kind: "ff" }, refusal: { kind: "dirty" } });
    await m.f.doPull();
    expect(r.fastForward).not.toHaveBeenCalled();
    expect(text(m)).toBe(tw("integration.dirty"));
    r.statuses["/a"] = st({ behind: 1, untracked: ["new.txt"] });
    await m.f.doPull();
    expect(r.fastForward).toHaveBeenCalledWith("/a");
    m.stop();
  });

  it("the rebase is refused on a dirty tree", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1, unstaged: [{ path: "x", status: "modified" }] }) });
    const m = mount(r);
    await settle();
    expect(m.f.pull.value).toEqual({ offer: { kind: "rebase" }, refusal: { kind: "dirty" } });
    await m.f.doPull();
    expect(r.pullRebase).not.toHaveBeenCalled();
    expect(text(m)).toBe(tw("integration.dirty"));
    m.stop();
  });

  it("the rebase with an unknown agent needs anyway", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1 }) });
    const m = mount(r);
    m.agent.value = "unknown";
    await settle();
    await m.f.doPull();
    expect(r.pullRebase).not.toHaveBeenCalled();
    expect(text(m)).toBe(tw("integration.agentUnknown"));
    await m.f.doPull(true);
    expect(r.pullRebase).toHaveBeenCalledWith("/a");
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("fails closed while the repository state cannot be read", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1, ahead: 0 }) });
    r.failStates.add("/a");
    const m = mount(r);
    await settle();
    expect(m.f.pull.value).toEqual({ offer: null, refusal: null });
    await m.f.doPull();
    expect(r.fastForward).not.toHaveBeenCalled();
    r.statuses["/a"] = st({ ahead: 1 });
    await settle();
    await m.f.doPush();
    expect(m.f.push.value.offered).toBe(false);
    expect(r.push).not.toHaveBeenCalled();
    m.stop();
  });

  it("push refused while an agent works, Push anyway pushes", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 2 }) });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    expect(m.f.push.value).toEqual({ offered: true, refusal: { kind: "agent-working" } });
    await m.f.doPush();
    expect(r.push).not.toHaveBeenCalled();
    expect(text(m)).toBe(tw("integration.pushAgentWorking"));
    // Integration's rule: "working" refuses even anyway; "unknown" lets anyway through.
    m.agent.value = "unknown";
    await settle();
    await m.f.doPush();
    expect(r.push).not.toHaveBeenCalled();
    expect(text(m)).toBe(tw("integration.agentUnknown"));
    await m.f.doPush(true);
    expect(r.push).toHaveBeenCalledWith("/a", "/repo");
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("a stopped or failed push says what Integration says, nothing to push as a notice", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1 }) });
    const m = mount(r);
    await settle();
    r.push.mockResolvedValueOnce({ kind: "stopped", reason: "diverged" });
    await m.f.doPush();
    expect(m.f.line.value).toEqual({ text: tw("integration.stopped.diverged"), kind: "error" });
    r.push.mockResolvedValueOnce({ kind: "stopped", reason: "up-to-date" });
    await m.f.doPush();
    expect(m.f.line.value).toEqual({ text: tw("integration.stopped.upToDate"), kind: "notice" });
    r.push.mockResolvedValueOnce({ kind: "failed", message: "rejected" });
    await m.f.doPush();
    expect(m.f.line.value).toEqual({ text: tw("integration.pushFailed", "rejected"), kind: "error" });
    m.stop();
  });

  it("a refused fast-forward explains why", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    await settle();
    r.fastForward.mockResolvedValueOnce({ fastForwarded: false, reason: "localCommits", behind: 1 });
    await m.f.doPull();
    expect(m.f.line.value).toEqual({ text: tw("freshness.ff.localCommits"), kind: "error" });
    r.fastForward.mockResolvedValueOnce({ fastForwarded: false, reason: "noUpstream", behind: 0 });
    await m.f.doPull();
    expect(text(m)).toBe(tw("freshness.ff.noUpstream"));
    r.fastForward.mockResolvedValueOnce({ fastForwarded: false, reason: "gitRefused", stderr: "nope\n", behind: 1 });
    await m.f.doPull();
    expect(text(m)).toBe(tw("freshness.pullFailed", "nope"));
    r.fastForward.mockResolvedValueOnce({ fastForwarded: false, reason: "upToDate", behind: 0 });
    await m.f.doPull();
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("a failed rebase that leaves a rebase in progress points to Integration", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1 }) });
    const m = mount(r);
    await settle();
    r.pullRebase.mockImplementationOnce(async () => {
      r.states["/a"] = rs("rebase");
      return { success: false, message: "CONFLICT", conflicts: true };
    });
    await m.f.doPull();
    expect(text(m)).toBe(tw("freshness.rebaseStopped"));
    m.stop();
  });

  it("a failed rebase with nothing in progress says it failed", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1 }) });
    const m = mount(r);
    await settle();
    r.pullRebase.mockResolvedValueOnce({ success: false, message: "fatal: no network\n" });
    await m.f.doPull();
    expect(text(m)).toBe(tw("freshness.pullFailed", "fatal: no network"));
    m.stop();
  });

  it("a result survives a switch away and back", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1 }), "/b": st() });
    const m = mount(r);
    await settle();
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    r.pullRebase.mockImplementationOnce(async () => {
      await held;
      return { success: false, message: "fatal: refused\n" };
    });
    const pulling = m.f.doPull();
    await settle();
    expect(r.pullRebase).toHaveBeenCalledWith("/a");
    m.task.value = { path: "/b", repo: "/repo" };
    await settle();
    m.task.value = { path: "/a", repo: "/repo" };
    await settle();
    release();
    await pulling;
    expect(m.f.line.value).toEqual({ text: tw("freshness.pullFailed", "fatal: refused"), kind: "error" });
    m.stop();
  });

  it("a result for a task no longer shown is not said", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1 }), "/b": st() });
    const m = mount(r);
    await settle();
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    r.pullRebase.mockImplementationOnce(async () => {
      await held;
      return { success: false, message: "fatal: refused\n" };
    });
    const pulling = m.f.doPull();
    await settle();
    m.task.value = { path: "/b", repo: "/repo" };
    await settle();
    release();
    await pulling;
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("line clears on task change", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }), "/b": st() });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    await m.f.doPull();
    expect(m.f.line.value).not.toBeNull();
    m.task.value = { path: "/b", repo: "/repo" };
    await settle();
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("line clears on the next action", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    await m.f.doPull();
    expect(m.f.line.value).not.toBeNull();
    m.agent.value = null;
    await m.f.doPull();
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("a settled fetch re-reads; a failed one is reported only when clicked", async () => {
    const r = fakeReaders({ "/a": st() });
    const m = mount(r);
    await settle();
    // A tick: the background fetch fails. The task is read again, the line says nothing.
    const before = r.status.mock.calls.length;
    noFetch.mockResolvedValueOnce({ success: false, message: "could not resolve host" });
    await repoFetch("/repo", noFetch, { online: async () => true });
    await settle();
    expect(r.status.mock.calls.length).toBeGreaterThan(before);
    expect(m.f.line.value).toBeNull();
    // The same failure from a chip click is reported.
    noFetch.mockClear();
    noFetch.mockResolvedValueOnce({ success: false, message: "could not resolve host" });
    await m.f.refresh();
    // The task's upstream is `origin/feat`: its remote is fetched by name.
    expect(noFetch).toHaveBeenCalledWith("/repo", "origin");
    expect(m.f.line.value).toEqual({ text: tw("freshness.fetchOffline"), kind: "error" });
    await m.f.refresh();
    expect(m.f.line.value).toBeNull();
    m.stop();
  });

  it("the target chip is stale after a failed fetch", async () => {
    const r = fakeReaders({ "/a": st() });
    r.standing.mockImplementation(async () => standing(2));
    const m = mount(r);
    m.target.value = { ref: "origin/main", source: "created-from" };
    await settle();
    expect(m.f.target.value).toEqual({ ref: "origin/main", label: "main", behind: 2, stale: false });
    noFetch.mockResolvedValueOnce({ success: false, message: "boom" });
    await repoFetch("/repo", noFetch, { online: async () => true });
    await settle();
    expect(m.f.target.value).toEqual({ ref: "origin/main", label: "main", behind: 2, stale: true });
    m.stop();
  });

  it("the label drops the longest matching remote, even one whose name holds a slash", async () => {
    const r = fakeReaders({ "/a": st() });
    r.remotes.mockResolvedValue(["team", "team/eu"]);
    r.standing.mockImplementation(async () => standing(2));
    const m = mount(r);
    m.target.value = { ref: "team/eu/main", source: "created-from" };
    await settle();
    expect(m.f.target.value).toMatchObject({ ref: "team/eu/main", label: "main" });
    m.stop();
  });

  it("a ref under no known remote keeps its full name as its label", async () => {
    const r = fakeReaders({ "/a": st() });
    r.standing.mockImplementation(async () => standing(2));
    const m = mount(r);
    m.target.value = { ref: "feature/base", source: "created-from" };
    await settle();
    expect(m.f.target.value).toMatchObject({ ref: "feature/base", label: "feature/base", stale: false });
    m.stop();
  });

  it("a local target is never stale from the fetch state", async () => {
    const r = fakeReaders({ "/a": st() });
    r.standing.mockImplementation(async () => standing(2));
    const m = mount(r);
    m.target.value = { ref: "release", source: "created-from" };
    await settle();
    noFetch.mockResolvedValueOnce({ success: false, message: "boom" });
    await repoFetch("/repo", noFetch, { online: async () => true });
    await settle();
    expect(m.f.target.value).toEqual({ ref: "release", label: "release", behind: 2, stale: false });
    m.stop();
  });

  it("a settled fetch reads the remote names again", async () => {
    const r = fakeReaders({ "/a": st() });
    r.standing.mockImplementation(async (_cwd, ref) => ({ ...standing(2), oid: ref }));
    const m = mount(r);
    m.target.value = { ref: "upstream/main", source: "created-from" };
    await settle();
    const calls = r.remotes.mock.calls.length;
    r.remotes.mockResolvedValue(["origin", "upstream"]);
    // This fetch fails, and so does the one the new remote set starts.
    noFetch.mockResolvedValueOnce({ success: false, message: "boom" }).mockResolvedValueOnce({ success: false, message: "boom" });
    await repoFetch("/repo", noFetch, { online: async () => true });
    await settle();
    // Read again after the settled fetch; `upstream` now known, the target's remote joins the
    // fetched set, which fetches at once (and reads the names once more when it settles).
    expect(r.remotes.mock.calls.length).toBeGreaterThanOrEqual(calls + 1);
    expect(noFetch).toHaveBeenLastCalledWith("/repo", "origin");
    expect(noFetch.mock.calls.length).toBeGreaterThanOrEqual(2);
    // `upstream` is now known: its ref goes stale with the failed fetch.
    expect(m.f.target.value).toEqual({ ref: "upstream/main", label: "main", behind: 2, stale: true });
    m.stop();
  });

  it("the target chip is stale before the first fetch", async () => {
    const r = fakeReaders({ "/a": st() });
    r.standing.mockImplementation(async () => standing(2));
    const release = holdFetch();
    const m = mount(r);
    m.target.value = { ref: "origin/main", source: "created-from" };
    await settle();
    expect(m.f.target.value).toEqual({ ref: "origin/main", label: "main", behind: 2, stale: true });
    release();
    m.stop();
  });

  it("reads the remote names once per shown task", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }), "/b": st() });
    // Hidden window: no fetch settles (each would read the names again), only the reads count.
    poller.visible.value = false;
    onTestFinished(() => {
      poller.visible.value = true;
    });
    const m = mount(r);
    await settle();
    // The re-reads of an action (no fetch settles) do not read them again.
    const calls = r.remotes.mock.calls.length;
    await m.f.doPull();
    await m.f.doPull();
    expect(r.remotes).toHaveBeenCalledTimes(calls);
    m.task.value = { path: "/b", repo: "/repo" };
    await settle();
    m.task.value = { path: "/a", repo: "/repo" };
    await settle();
    expect(r.remotes).toHaveBeenCalledTimes(calls + 2);
    m.stop();
  });

  it("no task: nothing is read, actions do nothing", async () => {
    const r = fakeReaders();
    const m = mount(r, null);
    await settle();
    expect(r.status).not.toHaveBeenCalled();
    expect(m.f.remote.value.kind).toBe("unknown");
    await m.f.doPull();
    await m.f.doPush();
    expect(r.fastForward).not.toHaveBeenCalled();
    expect(r.push).not.toHaveBeenCalled();
    m.stop();
  });

  describe("final-review fixes", () => {
    it("the poller fetches the task's upstream remote and the target's, by name", async () => {
      const r = fakeReaders({ "/a": st({ remote: "upstream/feat" }) });
      r.remotes.mockResolvedValue(["origin", "upstream", "team/eu"]);
      const m = mount(r);
      m.target.value = { ref: "team/eu/main", source: "created-from" };
      await settle();
      const names = noFetch.mock.calls.map((c) => (c as unknown[])[1]);
      expect(names).toContain("upstream");
      expect(names).toContain("team/eu");
      expect(names).not.toContain("origin");
      expect(names).not.toContain(undefined);
      m.stop();
    });

    it("no Pull while the remote chip is unknown; Push stays for an unpublished branch", async () => {
      const release = holdFetch();
      const r = fakeReaders({ "/a": st({ behind: 2 }) });
      const m = mount(r);
      await settle();
      // Before the first fetch: "…", and no Pull beside it.
      expect(m.f.remote.value.kind).toBe("unknown");
      expect(m.f.pull.value).toEqual({ offer: null, refusal: null });
      release();
      await settle();
      expect(m.f.pull.value.offer).toEqual({ kind: "ff" });
      m.stop();
      // Offline from the start (never a successful fetch): unknown, and a pull does nothing.
      _resetRepoFetch();
      noFetch.mockResolvedValue({ success: false, message: "could not resolve host" });
      onTestFinished(() => {
        noFetch.mockImplementation(async () => OK);
      });
      const o = fakeReaders({ "/a": st({ behind: 2 }) });
      const k = mount(o);
      await settle();
      expect(k.f.remote.value).toMatchObject({ kind: "unknown", reason: "offline" });
      expect(k.f.pull.value.offer).toBeNull();
      await k.f.doPull();
      expect(o.fastForward).not.toHaveBeenCalled();
      k.stop();
      _resetRepoFetch();
      noFetch.mockImplementation(async () => OK);
      const u = fakeReaders({ "/a": st({ branch: "feat", remote: null, remoteBranchExists: false }) });
      const n = mount(u);
      await settle();
      expect(n.f.remote.value.kind).toBe("unpublished");
      expect(n.f.push.value.offered).toBe(true);
      n.stop();
    });

    it("a rebase in progress (detached HEAD): the chip is unknown, never Not pushed; no Pull, no Push", async () => {
      const r = fakeReaders({ "/a": st({ branch: "(detached)", remote: null, remoteBranchExists: false }) });
      r.states["/a"] = rs("rebase");
      const m = mount(r);
      await settle();
      expect(m.f.remote.value).toMatchObject({ kind: "unknown", reason: "no-branch" });
      expect(m.f.pull.value.offer).toBeNull();
      expect(m.f.push.value.offered).toBe(false);
      m.stop();
    });

    it("while a pull runs, the poller's ticks start no fetch in that repository", async () => {
      vi.useFakeTimers();
      const r = fakeReaders({ "/a": st({ behind: 1 }) });
      const m = mount(r);
      await vi.advanceTimersByTimeAsync(0);
      expect(m.f.pull.value.offer).toEqual({ kind: "ff" });
      let finish!: () => void;
      r.fastForward.mockImplementationOnce(
        () => new Promise<FastForwardResult>((res) => (finish = () => res({ fastForwarded: true, behind: 1 }))),
      );
      const pulling = m.f.doPull();
      await vi.advanceTimersByTimeAsync(0);
      expect(r.fastForward).toHaveBeenCalled();
      noFetch.mockClear();
      await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS * 2);
      expect(noFetch).not.toHaveBeenCalled();
      finish();
      await pulling;
      await vi.advanceTimersByTimeAsync(FETCH_INTERVAL_MS);
      expect(noFetch).toHaveBeenCalled();
      m.stop();
    });
  });
});
