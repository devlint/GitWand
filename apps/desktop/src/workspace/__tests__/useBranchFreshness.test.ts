import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref } from "vue";
import type { FastForwardResult, GitPushPullResult, GitStatus, RepoOperationState } from "../../utils/backend";
import type { RefStanding } from "../../utils/backend-integration";
import type { TaskTarget } from "../../utils/backend-task-changes";
import { tw } from "../../utils/workspaceStrings";
import type { AgentState } from "../integrationRefusal";
import type { ActionOutcome } from "../useIntegrationActions";
import { _resetRepoFetch, repoFetch } from "../useRepoFetchPoller";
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
  const r = {
    statuses,
    states,
    holds,
    status: vi.fn(async (cwd: string) => {
      if (holds[cwd]) await holds[cwd];
      return statuses[cwd] ?? st();
    }),
    repoState: vi.fn(async (cwd: string) => states[cwd] ?? rs()),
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

describe("useBranchFreshness", () => {
  it("reads the shown task: chips and offers", async () => {
    const r = fakeReaders({ "/a": st({ behind: 2 }) });
    r.standing.mockImplementation(async () => standing(3));
    const m = mount(r);
    await settle();
    expect(m.f.remote.value).toMatchObject({ kind: "counts", behind: 2, ahead: 0 });
    expect(m.f.pull.value).toEqual({ offer: { kind: "ff" }, refusal: null });
    expect(m.f.push.value.offered).toBe(false);
    expect(m.f.target.value).toEqual({ ref: "main", behind: 3 });
    m.stop();
  });

  it("a read that lands after the task changed is dropped", async () => {
    const r = fakeReaders({ "/a": st({ behind: 5 }), "/b": st({ ahead: 1 }) });
    let release!: () => void;
    r.holds["/a"] = new Promise<void>((res) => (release = res));
    const m = mount(r);
    await settle();
    m.task.value = { path: "/b", repo: "/repo" };
    await settle();
    expect(m.f.remote.value).toMatchObject({ kind: "counts", ahead: 1, behind: 0 });
    release();
    await settle();
    // /a's late read does not overwrite /b's.
    expect(m.f.remote.value).toMatchObject({ kind: "counts", ahead: 1, behind: 0 });
    expect(m.f.pull.value.offer).toBeNull();
    m.stop();
  });

  it("pull waits for the in-flight fetch", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    await settle();
    let release!: () => void;
    const held = new Promise<void>((res) => (release = res));
    void repoFetch("/repo", async () => {
      await held;
      return OK;
    });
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

  it("pull refused while an agent works", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    expect(m.f.pull.value.refusal).toEqual({ kind: "agent-working" });
    await m.f.doPull();
    expect(m.f.line.value).toBe(tw("freshness.pullAgentWorking"));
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
    expect(m.f.line.value).toBe("");
    m.stop();
  });

  it("the rebase is refused on a dirty tree", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1, unstaged: [{ path: "x", status: "modified" }] }) });
    const m = mount(r);
    await settle();
    expect(m.f.pull.value).toEqual({ offer: { kind: "rebase" }, refusal: { kind: "dirty" } });
    await m.f.doPull();
    expect(r.pullRebase).not.toHaveBeenCalled();
    expect(m.f.line.value).toBe(tw("integration.dirty"));
    m.stop();
  });

  it("the rebase with an unknown agent needs anyway", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1 }) });
    const m = mount(r);
    m.agent.value = "unknown";
    await settle();
    await m.f.doPull();
    expect(r.pullRebase).not.toHaveBeenCalled();
    expect(m.f.line.value).toBe(tw("integration.agentUnknown"));
    await m.f.doPull(true);
    expect(r.pullRebase).toHaveBeenCalledWith("/a");
    expect(m.f.line.value).toBe("");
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
    expect(m.f.line.value).toBe(tw("integration.pushAgentWorking"));
    // Integration's rule: "working" refuses even anyway; "unknown" lets anyway through.
    m.agent.value = "unknown";
    await settle();
    await m.f.doPush();
    expect(r.push).not.toHaveBeenCalled();
    expect(m.f.line.value).toBe(tw("integration.agentUnknown"));
    await m.f.doPush(true);
    expect(r.push).toHaveBeenCalledWith("/a", "/repo");
    expect(m.f.line.value).toBe("");
    m.stop();
  });

  it("a stopped or failed push says what Integration says", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1 }) });
    const m = mount(r);
    await settle();
    r.push.mockResolvedValueOnce({ kind: "stopped", reason: "diverged" });
    await m.f.doPush();
    expect(m.f.line.value).toBe(tw("integration.stopped.diverged"));
    r.push.mockResolvedValueOnce({ kind: "failed", message: "rejected" });
    await m.f.doPush();
    expect(m.f.line.value).toBe(tw("integration.pushFailed", "rejected"));
    m.stop();
  });

  it("a refused fast-forward explains why", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    await settle();
    r.fastForward.mockResolvedValueOnce({ fastForwarded: false, reason: "trackedEdits", behind: 1 });
    await m.f.doPull();
    expect(m.f.line.value).toBe(tw("integration.dirty"));
    r.fastForward.mockResolvedValueOnce({ fastForwarded: false, reason: "localCommits", behind: 1 });
    await m.f.doPull();
    expect(m.f.line.value).toBe(tw("freshness.ff.localCommits"));
    r.fastForward.mockResolvedValueOnce({ fastForwarded: false, reason: "gitRefused", stderr: "nope\n", behind: 1 });
    await m.f.doPull();
    expect(m.f.line.value).toBe(tw("freshness.pullFailed", "nope"));
    r.fastForward.mockResolvedValueOnce({ fastForwarded: false, reason: "upToDate", behind: 0 });
    await m.f.doPull();
    expect(m.f.line.value).toBe("");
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
    expect(m.f.line.value).toBe(tw("freshness.rebaseStopped"));
    m.stop();
  });

  it("a failed rebase with nothing in progress says it failed", async () => {
    const r = fakeReaders({ "/a": st({ ahead: 1, behind: 1 }) });
    const m = mount(r);
    await settle();
    r.pullRebase.mockResolvedValueOnce({ success: false, message: "fatal: no network\n" });
    await m.f.doPull();
    expect(m.f.line.value).toBe(tw("freshness.pullFailed", "fatal: no network"));
    m.stop();
  });

  it("line clears on task change", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }), "/b": st() });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    await m.f.doPull();
    expect(m.f.line.value).not.toBe("");
    m.task.value = { path: "/b", repo: "/repo" };
    await settle();
    expect(m.f.line.value).toBe("");
    m.stop();
  });

  it("line clears on the next action", async () => {
    const r = fakeReaders({ "/a": st({ behind: 1 }) });
    const m = mount(r);
    m.agent.value = "working";
    await settle();
    await m.f.doPull();
    expect(m.f.line.value).not.toBe("");
    m.agent.value = null;
    await m.f.doPull();
    expect(m.f.line.value).toBe("");
    m.stop();
  });

  it("re-reads after each fetch settles, and a tick's failure never reaches the line", async () => {
    const r = fakeReaders({ "/a": st() });
    const m = mount(r);
    await settle();
    const before = r.status.mock.calls.length;
    noFetch.mockResolvedValueOnce({ success: false, message: "could not resolve host" });
    await repoFetch("/repo", noFetch, { online: async () => true });
    await settle();
    expect(r.status.mock.calls.length).toBeGreaterThan(before);
    expect(m.f.line.value).toBe("");
    m.stop();
  });

  it("a chip click fetches, re-reads and reports its own failure", async () => {
    const r = fakeReaders({ "/a": st() });
    const m = mount(r);
    await settle();
    noFetch.mockClear();
    noFetch.mockResolvedValueOnce({ success: false, message: "could not resolve host" });
    await m.f.refresh();
    expect(noFetch).toHaveBeenCalledWith("/repo");
    expect(m.f.line.value).toBe(tw("freshness.fetchOffline"));
    await m.f.refresh();
    expect(m.f.line.value).toBe("");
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
});
