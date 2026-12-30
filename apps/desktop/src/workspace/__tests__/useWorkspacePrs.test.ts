// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { _resetPinsForTesting, LAUNCHPAD_PINS_STORAGE_KEY, useLaunchpadPins } from "../../composables/useLaunchpadPins";
import type { MyPrsRepo, TaskBranchPr } from "../../utils/backend-my-prs";
import type { PullRequest } from "../../utils/backend-pr";
import { homeModel } from "../homeItems";
import { NO_GITHUB_ORIGIN, type PolledRepoPrs } from "../prReads";
import { createPrFeedSink } from "../prFeedSink";
import type { Task, TaskGroup } from "../useTasks";
import { createWorkspacePrs, needsHomeRefresh, READ_SOON_MS, WORKSPACE_PR_POLL_MS, type WorkspacePrsDeps } from "../useWorkspacePrs";

const NOW = 1_000_000;

const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest =>
  ({
    number,
    title: `PR ${number}`,
    url: `https://x/pr/${number}`,
    author: "bob",
    branch: `b${number}`,
    labels: [],
    createdAt: "2026-01-01T00:00:00Z",
    reviewRequested: [],
    assignees: [],
    reviewDecision: "",
    checksRollup: "",
    commentCount: 0,
    ...over,
  }) as PullRequest;

const polledRepo = (prs: PullRequest[], over: Partial<PolledRepoPrs> = {}): PolledRepoPrs => ({
  repoPath: "/r1",
  repoName: "r1",
  forge: "github",
  prs,
  error: null,
  ...over,
});

const mine = (over: Partial<MyPrsRepo> = {}): MyPrsRepo => ({
  repoPath: "/r1",
  authored: [],
  reviewRequested: [],
  assigned: [],
  detailed: false,
  error: null,
  ...over,
});

/** Each of these repositories with one task, on `task/fix`. */
const branchesOf = (paths: Iterable<string>): ReadonlyMap<string, readonly string[]> => new Map([...paths].map((p) => [p, ["task/fix"]]));

/** A PR as the read by branch gives it. */
const branchPr = (number: number, over: Partial<TaskBranchPr> = {}): TaskBranchPr =>
  ({ ...pr(number, { state: "OPEN", branch: "task/fix" }), headRefOid: `0${number}`, mergedAt: null, ...over }) as TaskBranchPr;

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(over: Partial<WorkspacePrsDeps> = {}) {
  const deps = {
    repos: vi.fn(() => [{ path: "/r1", name: "r1" }]),
    taskBranches: vi.fn((): ReadonlyMap<string, readonly string[]> => new Map()),
    online: vi.fn(() => true),
    poll: vi.fn(async (): Promise<PolledRepoPrs[]> => [polledRepo([pr(1)])]),
    myPrs: vi.fn(async (): Promise<MyPrsRepo[]> => [mine()]),
    taskPrs: vi.fn(async (): Promise<TaskBranchPr[]> => []),
    currentUser: vi.fn(async () => "me"),
    onRead: vi.fn<WorkspacePrsDeps["onRead"]>(),
    now: vi.fn(() => NOW),
    ...over,
  };
  const store = createWorkspacePrs(deps);
  return { deps, store };
}

/** A store feeding a real sink; `record` is what reached the feed. */
function withFeed(over: Partial<WorkspacePrsDeps>) {
  const record = vi.fn();
  const group = { repoPath: "/r1", tasks: [{ path: "/r1", branch: "main", isMain: true }] } as unknown as TaskGroup;
  const sink = createPrFeedSink({ groups: () => [group], record, echo: () => {} });
  return { record, ...setup({ onRead: (e, p, r) => sink(e, p, r), ...over }) };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("createWorkspacePrs", () => {
  it("start reads at once", async () => {
    const { deps, store } = setup();
    expect(store.state.value).toBe("reading");
    store.start();
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(1);
    expect(deps.poll).toHaveBeenCalledWith([{ path: "/r1", name: "r1" }]);
    expect(store.state.value).toBe("ready");
    expect(store.lastReadAt.value).toBe(NOW);
    expect(store.me.value).toBe("me");
    expect(store.prs.value.map((p) => p.number)).toEqual([1]);
    expect(store.repos.value).toEqual([{ repoPath: "/r1", repoName: "r1", ok: true, error: null }]);
    expect(deps.onRead).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("ticks every 60 s, once per tick even when started twice, and not after stop", async () => {
    const { deps, store } = setup();
    store.start();
    store.start();
    await settle();
    await vi.advanceTimersByTimeAsync(WORKSPACE_PR_POLL_MS - 1);
    expect(deps.poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.poll).toHaveBeenCalledTimes(2);
    store.stop();
    await vi.advanceTimersByTimeAsync(2 * WORKSPACE_PR_POLL_MS);
    expect(deps.poll).toHaveBeenCalledTimes(2);
  });

  it("refresh joins a read in flight", async () => {
    const gate = deferred<PolledRepoPrs[]>();
    const { deps, store } = setup({ poll: vi.fn(() => gate.promise) });
    const done = vi.fn();
    void store.refresh().then(done);
    void store.refresh().then(done);
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(1);
    expect(done).not.toHaveBeenCalled();
    gate.resolve([polledRepo([])]);
    await settle();
    expect(done).toHaveBeenCalledTimes(2);
  });

  it("offline reads nothing, and refresh is not left pending on a read in flight", async () => {
    let online = false;
    const gate = deferred<PolledRepoPrs[]>();
    const { deps, store } = setup({ online: () => online, poll: vi.fn(() => gate.promise) });
    await store.refresh();
    expect(deps.poll).not.toHaveBeenCalled();
    expect(deps.currentUser).not.toHaveBeenCalled();
    expect(store.state.value).toBe("reading");
    online = true;
    void store.refresh();
    await settle();
    online = false;
    await store.refresh();
    expect(deps.poll).toHaveBeenCalledTimes(1);
  });

  it("reads nothing with no repository", async () => {
    const { deps, store } = setup({ repos: () => [] });
    await store.refresh();
    expect(deps.poll).not.toHaveBeenCalled();
    expect(store.state.value).toBe("reading");
  });

  it("only GitHub repos are asked for yours and, those with a task, for its branches", async () => {
    const { deps, store } = setup({
      taskBranches: () => branchesOf(["/r1", "/gl"]),
      poll: async () => [
        polledRepo([]),
        polledRepo([], { repoPath: "/r2", repoName: "r2" }),
        polledRepo([], { repoPath: "/gl", repoName: "gl", forge: "gitlab" }),
      ],
    });
    await store.refresh();
    expect(deps.myPrs).toHaveBeenCalledWith(["/r1", "/r2"], []);
    expect(vi.mocked(deps.taskPrs).mock.calls).toEqual([["/r1", ["task/fix"]]]);
  });

  it("asks myPrs nothing without a GitHub repo", async () => {
    const { deps, store } = setup({ poll: async () => [polledRepo([pr(1)], { forge: "gitlab" })] });
    await store.refresh();
    expect(deps.myPrs).not.toHaveBeenCalled();
    expect(store.state.value).toBe("ready");
  });

  it("takes the task branches as they are once the poll is back", async () => {
    const gate = deferred<PolledRepoPrs[]>();
    let tasks = new Set<string>();
    const { deps, store } = setup({ poll: () => gate.promise, taskBranches: () => branchesOf(tasks) });
    const reading = store.refresh();
    await settle();
    tasks = new Set(["/r1"]);
    gate.resolve([polledRepo([])]);
    await reading;
    expect(deps.taskPrs).toHaveBeenCalledWith("/r1", ["task/fix"]);
  });

  it("myPrs throwing marks the GitHub repos failed and keeps the poll rows", async () => {
    const { store } = setup({ myPrs: async () => Promise.reject(new Error("no gh")) });
    await store.refresh();
    expect(store.repos.value).toEqual([{ repoPath: "/r1", repoName: "r1", ok: false, error: "no gh" }]);
    expect(store.prs.value.map((p) => p.number)).toEqual([1]);
    expect(store.state.value).toBe("ready");
  });

  it("with myPrs always throwing, a PR new to the poll still reaches the feed", async () => {
    let rows = [pr(1)];
    const { record, store } = withFeed({
      poll: async () => [polledRepo(rows)],
      myPrs: async () => Promise.reject(new Error("no gh")),
    });
    await store.refresh();
    await store.refresh();
    expect(record).not.toHaveBeenCalled();
    rows = [pr(2), pr(1)];
    await store.refresh();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({ kind: "pr-new", prNumber: 2 });
  });

  it("a repository gains a task, no feed entry", async () => {
    let tasks = new Set<string>();
    let reviewers = ["ann"];
    const { record, store } = withFeed({
      taskBranches: () => branchesOf(tasks),
      taskPrs: async () => [branchPr(99, { author: "me", reviewRequested: reviewers })],
    });
    await store.refresh();
    tasks = new Set(["/r1"]);
    await store.refresh();
    expect(store.prs.value.map((p) => p.number)).toContain(99);
    expect(record).not.toHaveBeenCalled();
    reviewers = ["ann", "zoe"];
    await store.refresh();
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]![0]).toMatchObject({ kind: "review-requested", prNumber: 99 });
  });

  it("snoozed PRs stay", async () => {
    localStorage.setItem(
      LAUNCHPAD_PINS_STORAGE_KEY,
      JSON.stringify({ pins: [], snoozes: [{ url: pr(1).url, type: "pr", snoozedUntil: "2999-01-01T00:00:00Z" }] }),
    );
    _resetPinsForTesting();
    expect(useLaunchpadPins().isSnoozed(pr(1).url)).toBe(true);
    const { store } = setup();
    await store.refresh();
    expect(store.prs.value.map((p) => p.url)).toContain(pr(1).url);
    localStorage.clear();
    _resetPinsForTesting();
  });

  it("asks who you are until it knows", async () => {
    const currentUser = vi.fn(async () => "me").mockRejectedValueOnce(new Error("rate limit"));
    const { store } = setup({ currentUser });
    await store.refresh();
    expect(store.me.value).toBe("");
    expect(store.state.value).toBe("ready");
    await store.refresh();
    await store.refresh();
    expect(store.me.value).toBe("me");
    expect(currentUser).toHaveBeenCalledTimes(2);
  });

  it("a thrown read changes nothing and the next one runs", async () => {
    let fail = false;
    let now = NOW;
    const { store } = setup({
      now: () => now,
      poll: async () => {
        if (fail) throw new Error("boom");
        return [polledRepo([pr(1)])];
      },
    });
    await store.refresh();
    fail = true;
    now += 1;
    await expect(store.refresh()).resolves.toBeUndefined();
    expect(store.lastReadAt.value).toBe(NOW);
    expect(store.prs.value).toHaveLength(1);
    fail = false;
    await store.refresh();
    expect(store.lastReadAt.value).toBe(NOW + 1);
  });

  it("asks who you are alongside the poll, and merges once it knows", async () => {
    const gate = deferred<string>();
    const { deps, store } = setup({ currentUser: () => gate.promise });
    const reading = store.refresh();
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(1);
    expect(store.state.value).toBe("reading");
    gate.resolve("me");
    await reading;
    expect(store.me.value).toBe("me");
    expect(deps.myPrs).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("with no repository open any more it forgets what it read (online: %s)", async (online) => {
    let open = [{ path: "/r1", name: "r1" }];
    let isOnline = true;
    const { deps, store } = setup({ repos: () => open, online: () => isOnline });
    await store.refresh();
    expect(store.prs.value).toHaveLength(1);
    open = [];
    isOnline = online;
    await store.refresh();
    expect(store.prs.value).toEqual([]);
    expect(store.repos.value).toEqual([]);
    expect(store.lastReadAt.value).toBeNull();
    expect(store.state.value).toBe("reading");
    expect(deps.poll).toHaveBeenCalledTimes(1);
  });

  it("a read drops the rows of a repository closed while it ran", async () => {
    let open = [
      { path: "/r1", name: "r1" },
      { path: "/r2", name: "r2" },
    ];
    const gate = deferred<PolledRepoPrs[]>();
    const { deps, store } = setup({ repos: () => open, poll: () => gate.promise });
    const reading = store.refresh();
    open = open.slice(0, 1);
    gate.resolve([polledRepo([pr(1)]), polledRepo([pr(2)], { repoPath: "/r2", repoName: "r2" })]);
    await reading;
    expect(store.prs.value.map((p) => p.number)).toEqual([1]);
    expect(store.repos.value.map((r) => r.repoPath)).toEqual(["/r1"]);
    expect(vi.mocked(deps.onRead).mock.calls[0]![2].map((r) => r.repoPath)).toEqual(["/r1"]);
  });

  it("a read ending with every repository closed leaves nothing", async () => {
    let open = [{ path: "/r1", name: "r1" }];
    const gate = deferred<PolledRepoPrs[]>();
    const { deps, store } = setup({ repos: () => open, poll: () => gate.promise });
    const reading = store.refresh();
    open = [];
    gate.resolve([polledRepo([pr(1)])]);
    await reading;
    expect(store.prs.value).toEqual([]);
    expect(store.lastReadAt.value).toBeNull();
    expect(deps.onRead).not.toHaveBeenCalled();
  });

  it.each(["poll", "myPrs"] as const)("a %s answering after stop writes nothing and feeds nothing", async (slow) => {
    const gate = deferred<never[]>();
    const { deps, store } = setup({ [slow]: vi.fn(() => gate.promise) });
    store.start();
    await settle();
    store.stop();
    gate.resolve([]);
    await settle();
    expect(store.state.value).toBe("reading");
    expect(store.lastReadAt.value).toBeNull();
    expect(store.prs.value).toEqual([]);
    expect(store.me.value).toBe("");
    expect(deps.onRead).not.toHaveBeenCalled();
    if (slow === "poll") expect(deps.myPrs).not.toHaveBeenCalled();
  });
});

const repo = (n: number) => ({ path: `/r${n}`, name: `r${n}` });
const polledOf = (n: number, number = n) => polledRepo([pr(number)], { repoPath: `/r${n}`, repoName: `r${n}` });

/** A poll that answers when the test says so, one call at a time. */
function heldPoll() {
  const calls: { paths: string[]; answer(prs: PolledRepoPrs[]): void }[] = [];
  const poll = vi.fn((open: { path: string }[]) => {
    const gate = deferred<PolledRepoPrs[]>();
    calls.push({ paths: open.map((r) => r.path), answer: gate.resolve });
    return gate.promise;
  });
  return { calls, poll };
}

describe("createWorkspacePrs — the open repositories change", () => {
  it.each([
    ["all swapped", [repo(2)]],
    ["one gained", [repo(1), repo(2)]],
  ])("a read is not a fresh one when the set is %s while it runs", async (_name, after) => {
    let open = [repo(1)];
    const { calls, poll } = heldPoll();
    const { store } = setup({ repos: () => open, poll });
    const reading = store.refresh();
    open = after;
    calls[0]!.answer([polledOf(1)]);
    await reading;
    expect(store.state.value).toBe("reading");
    expect(store.lastReadAt.value).toBeNull();
    expect(store.prs.value.map((p) => p.repoPath)).toEqual(after.length === 2 ? ["/r1"] : []);
  });

  it("a read sharing nothing with what is open leaves the diff and the sink alone", async () => {
    let open = [repo(1)];
    const { calls, poll } = heldPoll();
    const { deps, store } = setup({ repos: () => open, poll });
    const reading = store.refresh();
    open = [repo(2)];
    calls[0]!.answer([polledOf(1)]);
    await reading;
    expect(deps.onRead).not.toHaveBeenCalled();
  });

  it("closing every repository forgets the diff and the sink's memory", async () => {
    let open = [repo(1)];
    let rows = [pr(1)];
    const onRead = vi.fn<WorkspacePrsDeps["onRead"]>();
    const { record, store } = withFeed({ repos: () => open, poll: async () => [polledRepo(rows)] });
    const spied = setup({ repos: () => open, poll: async () => [polledRepo(rows)], onRead });
    for (const s of [store, spied.store]) await s.refresh();
    open = [];
    for (const s of [store, spied.store]) await s.refresh();
    expect(onRead).toHaveBeenLastCalledWith([], [], []);
    await spied.store.refresh();
    expect(onRead).toHaveBeenCalledTimes(2);
    open = [repo(1)];
    rows = [pr(1, { checksRollup: "FAILURE", commentCount: 3 }), pr(2)];
    for (const s of [store, spied.store]) await s.refresh();
    expect(onRead.mock.calls[2]![0]).toEqual([]);
    expect(record).not.toHaveBeenCalled();
  });

  it("reads at once when a repository is opened", async () => {
    const open = ref([repo(1)]);
    const { deps, store } = setup({ repos: () => open.value });
    store.start();
    await settle();
    open.value = [repo(1), repo(2)];
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(2);
    expect(deps.poll).toHaveBeenLastCalledWith([repo(1), repo(2)]);
    store.stop();
  });

  it("reads once more, after the running read, for repositories opened during it", async () => {
    const open = ref([repo(1)]);
    const { calls, poll } = heldPoll();
    const { store } = setup({ repos: () => open.value, poll });
    store.start();
    await settle();
    open.value = [repo(1), repo(2)];
    await settle();
    open.value = [repo(1), repo(2), repo(3)];
    await settle();
    expect(calls).toHaveLength(1);
    calls[0]!.answer([polledOf(1)]);
    await settle();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.paths).toEqual(["/r1", "/r2", "/r3"]);
    calls[1]!.answer([polledOf(1), polledOf(2), polledOf(3)]);
    await settle();
    expect(calls).toHaveLength(2);
    expect(store.state.value).toBe("ready");
    expect(store.prs.value).toHaveLength(3);
    store.stop();
  });

  it("drops a closed repository's rows without reading", async () => {
    const open = ref([repo(1), repo(2)]);
    const { deps, store } = setup({ repos: () => open.value, poll: vi.fn(async () => [polledOf(1), polledOf(2)]) });
    store.start();
    await settle();
    open.value = [repo(2)];
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(1);
    expect(store.prs.value.map((p) => p.repoPath)).toEqual(["/r2"]);
    expect(store.repos.value.map((r) => r.repoPath)).toEqual(["/r2"]);
    open.value = [];
    await settle();
    expect(store.lastReadAt.value).toBeNull();
    expect(deps.onRead).toHaveBeenLastCalledWith([], [], []);
    store.stop();
  });

  it("the same repositories in a new array, or reordered, read nothing", async () => {
    const open = ref([repo(1), repo(2)]);
    const { deps, store } = setup({ repos: () => open.value });
    store.start();
    await settle();
    open.value = [repo(2), repo(1)];
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("stops watching on stop, with a read still to come", async () => {
    const open = ref([repo(1)]);
    const { calls, poll } = heldPoll();
    const { store } = setup({ repos: () => open.value, poll });
    store.start();
    await settle();
    open.value = [repo(1), repo(2)];
    await settle();
    store.stop();
    calls[0]!.answer([polledOf(1)]);
    await settle();
    open.value = [repo(3)];
    await settle();
    expect(calls).toHaveLength(1);
  });
});

describe("createWorkspacePrs — a repository opened beside others", () => {
  it("what was read stays shown, but the read is no longer a fresh one", async () => {
    const open = ref([repo(1)]);
    const { calls, poll } = heldPoll();
    const { store } = setup({ repos: () => open.value, poll });
    store.start();
    await settle();
    calls[0]!.answer([polledOf(1)]);
    await settle();
    expect(store.lastReadAt.value).toBe(NOW);
    open.value = [repo(1), repo(2)];
    await settle();
    expect(store.lastReadAt.value).toBeNull();
    expect(store.state.value).toBe("ready");
    calls[1]!.answer([polledOf(1), polledOf(2)]);
    await settle();
    expect(store.lastReadAt.value).toBe(NOW);
    store.stop();
  });

  it("all swapped: reading again, until the new one is read", async () => {
    const open = ref([repo(1)]);
    const { calls, poll } = heldPoll();
    const { store } = setup({ repos: () => open.value, poll });
    store.start();
    await settle();
    calls[0]!.answer([polledOf(1)]);
    await settle();
    open.value = [repo(2)];
    await settle();
    expect(store.state.value).toBe("reading");
    expect(store.lastReadAt.value).toBeNull();
    calls[1]!.answer([polledOf(2)]);
    await settle();
    expect(store.state.value).toBe("ready");
    store.stop();
  });

  it("a repository that was read but listed nothing (no forge) counts as read", async () => {
    const open = ref([repo(1)]);
    const { store } = setup({ repos: () => open.value, poll: async () => [] });
    store.start();
    await settle();
    open.value = [repo(1), repo(2)];
    await vi.advanceTimersByTimeAsync(0);
    expect(store.state.value).toBe("ready");
    store.stop();
  });
});

describe("createWorkspacePrs — the task repositories change", () => {
  const taskSet = (...paths: string[]): ReadonlySet<string> => new Set(paths);

  it("a repository's first task is read at once, with its lists", async () => {
    const tasks = ref(taskSet());
    const { deps, store } = setup({ taskBranches: () => branchesOf(tasks.value) });
    store.start();
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(1);
    tasks.value = taskSet("/r1");
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(2);
    expect(deps.taskPrs).toHaveBeenLastCalledWith("/r1", ["task/fix"]);
    // Nothing more until the next tick, whatever new set says the same.
    tasks.value = taskSet("/r1");
    await vi.advanceTimersByTimeAsync(WORKSPACE_PR_POLL_MS - 1);
    expect(deps.poll).toHaveBeenCalledTimes(2);
    store.stop();
  });

  it("worktrees listed while the launch poll runs are in that read: no second one", async () => {
    const tasks = ref(taskSet());
    const { calls, poll } = heldPoll();
    const { deps, store } = setup({ taskBranches: () => branchesOf(tasks.value), poll });
    store.start();
    await settle();
    tasks.value = taskSet("/r1");
    await settle();
    calls[0]!.answer([polledOf(1)]);
    await settle();
    expect(deps.taskPrs).toHaveBeenCalledWith("/r1", ["task/fix"]);
    expect(calls).toHaveLength(1);
    store.stop();
  });

  it("repositories listed one by one after the launch read took its list: one more read in all", async () => {
    const tasks = ref(taskSet());
    const gate = deferred<MyPrsRepo[]>();
    const myPrs = vi.fn(async (): Promise<MyPrsRepo[]> => [mine()]).mockReturnValueOnce(gate.promise);
    const { deps, store } = setup({ repos: () => [repo(1), repo(2), repo(3)], taskBranches: () => branchesOf(tasks.value), myPrs });
    store.start();
    await settle();
    expect(myPrs).toHaveBeenCalledTimes(1);
    for (const paths of [["/r1"], ["/r1", "/r2"], ["/r1", "/r2", "/r3"]]) {
      tasks.value = taskSet(...paths);
      await settle();
    }
    expect(deps.poll).toHaveBeenCalledTimes(1);
    gate.resolve([mine()]);
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(WORKSPACE_PR_POLL_MS - 1);
    expect(deps.poll).toHaveBeenCalledTimes(2);
    store.stop();
  });

  it("a repository that loses its tasks, or a listing that fails and comes back, reads nothing", async () => {
    const tasks = ref(taskSet("/r1"));
    const { deps, store } = setup({ taskBranches: () => branchesOf(tasks.value) });
    store.start();
    await settle();
    for (let i = 0; i < 5; i++) {
      tasks.value = taskSet();
      await settle();
      tasks.value = taskSet("/r1");
      await settle();
    }
    expect(deps.poll).toHaveBeenCalledTimes(1);
    store.stop();
  });

  it("taskCreated reads once, joining the read a first task has just started", async () => {
    const tasks = ref(taskSet());
    const { deps, store } = setup({ taskBranches: () => branchesOf(tasks.value) });
    store.start();
    await settle();
    // The repository had no task: both ask, one read.
    tasks.value = taskSet("/r1");
    await Promise.resolve();
    store.taskCreated();
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(2);
    // It has one already: only the creation asks.
    store.taskCreated();
    store.taskCreated();
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(3);
    store.stop();
  });

  it("after stop, neither reads", async () => {
    const tasks = ref(taskSet());
    const { deps, store } = setup({ taskBranches: () => branchesOf(tasks.value) });
    store.start();
    await settle();
    store.stop();
    tasks.value = taskSet("/r1");
    store.taskCreated();
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(1);
  });
});

describe("createWorkspacePrs — the network", () => {
  it("reads at once when it comes back, not when it goes", async () => {
    const online = ref(true);
    const { deps, store } = setup({ online: () => online.value });
    store.start();
    await settle();
    online.value = false;
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(1);
    online.value = true;
    await settle();
    expect(deps.poll).toHaveBeenCalledTimes(2);
    store.stop();
  });

  it("back during a read started before it went: one more follows", async () => {
    const online = ref(true);
    const { calls, poll } = heldPoll();
    const { store } = setup({ online: () => online.value, poll });
    store.start();
    await settle();
    online.value = false;
    await settle();
    online.value = true;
    await settle();
    expect(calls).toHaveLength(1);
    calls[0]!.answer([polledOf(1)]);
    await settle();
    expect(calls).toHaveLength(2);
    store.stop();
  });
});

describe("a GitHub, a GitLab and a remote-less repository open together", () => {
  it("each says what it is, from the reads to the home and the feed", async () => {
    const repos = ["/gh", "/gl", "/none"].map((path) => ({ path, name: path.slice(1) }));
    const at = (path: string, over: Partial<PolledRepoPrs>) => polledRepo([], { repoPath: path, repoName: path.slice(1), ...over });
    const task = (repoPath: string, path: string, branch: string) =>
      ({ repoPath, path, branch, head: "f00", isMain: path === repoPath, name: null, id: null, error: null }) as Task;
    const groups = repos.map(({ path, name }) => ({
      repoPath: path, name, defaultBranch: "main", tasks: [task(path, path, "main"), task(path, `${path}-x`, "fix")],
    })) as unknown as TaskGroup[];
    const url = (r: string, n: number) => ({ url: `https://${r}/${n}` });
    let ghRows = [pr(1, { ...url("gh", 1), branch: "fix", author: "me", mergeStateStatus: "CLEAN" })];
    let glRows = [pr(1, { ...url("gl", 1), branch: "fix", author: "me", reviewDecision: "APPROVED" })];
    const record = vi.fn();
    const sink = createPrFeedSink({ groups: () => groups, record, echo: () => {} });
    const { store } = setup({
      repos: () => repos,
      taskBranches: () => new Map(repos.map((r) => [r.path, ["fix"]])),
      poll: async () => [at("/gh", { prs: ghRows }), at("/gl", { forge: "gitlab", prs: glRows }), at("/none", { error: "Could not determine GitHub repo from git remote origin" })],
      myPrs: async (paths) =>
        paths.map((repoPath) =>
          repoPath === "/none" ? mine({ repoPath, error: NO_GITHUB_ORIGIN }) : mine({ repoPath }),
        ),
      taskPrs: async (path) => {
        if (path === "/none") throw new Error(NO_GITHUB_ORIGIN);
        return ghRows.filter((p) => p.branch === "fix").map((p) => ({ ...p, state: "OPEN", headRefOid: "a", mergedAt: null }));
      },
      onRead: (events, prs, polled) => sink(events, prs, polled),
    });
    const home = () =>
      homeModel({
        groups, summaries: {}, tabs: {}, requests: [], prs: store.prs.value, prRead: store.state.value, prRepos: store.repos.value,
        me: store.me.value, feed: [], stats: new Map(),
      });
    await store.refresh();
    expect(store.repos.value.map((r) => [r.repoPath, r.ok])).toEqual([["/gh", true], ["/gl", true], ["/none", true]]);
    expect(home().notices).toEqual([]);
    expect(home().count).toBe(0);
    expect(record).not.toHaveBeenCalled();

    // One PR and one merge request open, each naming "me" as a reviewer; CI fails on both tasks' own.
    const failing = { checksRollup: "FAILURE" };
    ghRows = [{ ...ghRows[0]!, ...failing }, pr(2, { ...url("gh", 2), reviewRequested: ["me"] })];
    glRows = [{ ...glRows[0]!, ...failing }, pr(2, { ...url("gl", 2), reviewRequested: ["me"] })];
    await store.refresh();
    const m = home();
    expect(m.notices).toEqual([]);
    expect(m.forYou.map((g) => [g.taskPath, g.items.map((i) => (i.kind === "pr" ? i.case : i.kind))])).toEqual([["/gh-x", ["ci"]], ["/gl-x", ["ci"]]]);
    expect(m.unowned.map((u) => [u.pr.repoPath, u.kind])).toEqual([["/gh", "review"]]);
    expect(m.count).toBe(3);
    const fed = record.mock.calls.map(([e]) => [e.repoPath, e.kind, e.prNumber]).sort();
    expect(fed).toEqual([["/gh", "ci-failed", 1], ["/gh", "review-requested", 2], ["/gl", "ci-failed", 1], ["/gl", "pr-new", 2]]);
  });
});

describe("createWorkspacePrs — the read by branch", () => {
  const withTask = { taskBranches: () => branchesOf(["/r1"]) };

  it("a task's old PR by someone else is found, and following it is no news until its checks flip", async () => {
    let row = branchPr(3, { checksRollup: "PENDING" });
    const { record, store } = withFeed({ ...withTask, taskPrs: async () => [row] });
    await store.refresh();
    expect(store.prs.value.map((p) => [p.number, p.source, p.headRefOid])).toEqual([[1, "poll", undefined], [3, "heavy", "03"]]);
    await store.refresh();
    expect(record).not.toHaveBeenCalled();
    row = branchPr(3, { checksRollup: "FAILURE" });
    await store.refresh();
    expect(record.mock.calls.map(([e]) => [e.kind, e.prNumber])).toEqual([["ci-failed", 3]]);
  });

  it("a merge is one \"closed\", and the merged PR is kept through a read that fails", async () => {
    let answer: () => TaskBranchPr[] = () => [branchPr(1, { url: pr(1).url })];
    const { record, store } = withFeed({ ...withTask, taskPrs: async () => answer() });
    expect(store.mergedOf("/r1")).toBe("pending");
    await store.refresh();
    expect(store.mergedOf("/r1")).toEqual([]);
    // The poll still lists it open: it answered before the merge.
    answer = () => [branchPr(1, { url: pr(1).url, state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" })];
    await store.refresh();
    await store.refresh();
    expect(store.prs.value).toEqual([]);
    expect(record.mock.calls.map(([e]) => [e.kind, e.prNumber])).toEqual([["pr-closed", 1]]);
    answer = () => { throw new Error("rate limit"); };
    await store.refresh();
    expect(store.mergedOf("/r1")).toMatchObject([{ number: 1 }]);
  });

  it("a read by branch that fails marks the repository, keeps the rest, and lists your PRs at the next one", async () => {
    let fails = true;
    const { deps, store } = setup({
      ...withTask,
      taskPrs: vi.fn(async () => {
        if (fails) throw new Error("graphql");
        return [];
      }),
    });
    await store.refresh();
    expect(store.repos.value[0]).toMatchObject({ ok: false, error: "graphql" });
    expect(store.prs.value.map((p) => p.number)).toEqual([1]);
    expect(store.mergedOf("/r1")).toBe("unread");
    expect(deps.myPrs).toHaveBeenLastCalledWith(["/r1"], []);
    fails = false;
    await store.refresh();
    expect(deps.myPrs).toHaveBeenLastCalledWith(["/r1"], ["/r1"]);
    expect(store.repos.value[0]!.ok).toBe(true);
    await store.refresh();
    expect(deps.myPrs).toHaveBeenLastCalledWith(["/r1"], []);
  });
});

describe("needsHomeRefresh", () => {
  it("is true with no read yet or one a poll old", () => {
    expect(needsHomeRefresh(null, NOW)).toBe(true);
    expect(needsHomeRefresh(NOW, NOW + 59_999)).toBe(false);
    expect(needsHomeRefresh(NOW, NOW + 60_000)).toBe(true);
  });
});

describe("readSoon", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  it("several calls make one read, counted from the last", async () => {
    const { deps, store } = setup();
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.poll).toHaveBeenCalledTimes(1);
    store.readSoon();
    await vi.advanceTimersByTimeAsync(READ_SOON_MS - 1);
    store.readSoon();
    await vi.advanceTimersByTimeAsync(READ_SOON_MS - 1);
    expect(deps.poll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.poll).toHaveBeenCalledTimes(2);
    store.stop();
  });

  it("a read already running is followed by another: it may have missed the change", async () => {
    const first = deferred<PolledRepoPrs[]>();
    const poll = vi.fn<WorkspacePrsDeps["poll"]>(async () => [polledRepo([pr(1)])]);
    poll.mockImplementationOnce(() => first.promise);
    const { store } = setup({ poll });
    store.start();
    store.readSoon();
    await vi.advanceTimersByTimeAsync(READ_SOON_MS);
    expect(poll).toHaveBeenCalledTimes(1);
    first.resolve([polledRepo([pr(1)])]);
    await vi.advanceTimersByTimeAsync(0);
    expect(poll).toHaveBeenCalledTimes(2);
    store.stop();
  });

  it("nothing after stop, nor before start", async () => {
    const { deps, store } = setup();
    store.readSoon();
    await vi.advanceTimersByTimeAsync(READ_SOON_MS);
    expect(deps.poll).not.toHaveBeenCalled();
    store.start();
    await vi.advanceTimersByTimeAsync(0);
    store.readSoon();
    store.stop();
    await vi.advanceTimersByTimeAsync(READ_SOON_MS);
    expect(deps.poll).toHaveBeenCalledTimes(1);
  });
});
