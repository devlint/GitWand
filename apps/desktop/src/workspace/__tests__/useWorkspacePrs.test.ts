// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetPinsForTesting, LAUNCHPAD_PINS_STORAGE_KEY, useLaunchpadPins } from "../../composables/useLaunchpadPins";
import type { MyPrsRepo } from "../../utils/backend-my-prs";
import type { PullRequest } from "../../utils/backend-pr";
import type { PolledRepoPrs } from "../prReads";
import { createPrFeedSink } from "../prFeedSink";
import type { TaskGroup } from "../useTasks";
import { createWorkspacePrs, needsHomeRefresh, WORKSPACE_PR_POLL_MS, type WorkspacePrsDeps } from "../useWorkspacePrs";

const NOW = 1_000_000;

const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest =>
  ({
    number,
    title: `PR ${number}`,
    url: `https://x/pr/${number}`,
    author: "bob",
    branch: `b${number}`,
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

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function setup(over: Partial<WorkspacePrsDeps> = {}) {
  const deps = {
    repos: vi.fn(() => [{ path: "/r1", name: "r1" }]),
    taskRepos: vi.fn((): ReadonlySet<string> => new Set<string>()),
    online: vi.fn(() => true),
    poll: vi.fn(async (): Promise<PolledRepoPrs[]> => [polledRepo([pr(1)])]),
    myPrs: vi.fn(async (): Promise<MyPrsRepo[]> => [mine()]),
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

  it("only GitHub repos go to myPrs, with the task repos", async () => {
    const { deps, store } = setup({
      taskRepos: () => new Set(["/r1", "/gl"]),
      poll: async () => [
        polledRepo([]),
        polledRepo([], { repoPath: "/r2", repoName: "r2" }),
        polledRepo([], { repoPath: "/gl", repoName: "gl", forge: "gitlab" }),
      ],
    });
    await store.refresh();
    expect(deps.myPrs).toHaveBeenCalledWith(["/r1", "/r2"], ["/r1"]);
  });

  it("asks myPrs nothing without a GitHub repo", async () => {
    const { deps, store } = setup({ poll: async () => [polledRepo([pr(1)], { forge: "gitlab" })] });
    await store.refresh();
    expect(deps.myPrs).not.toHaveBeenCalled();
    expect(store.state.value).toBe("ready");
  });

  it("takes the task repos as they are once the poll is back", async () => {
    const gate = deferred<PolledRepoPrs[]>();
    let tasks = new Set<string>();
    const { deps, store } = setup({ poll: () => gate.promise, taskRepos: () => tasks });
    const reading = store.refresh();
    await settle();
    tasks = new Set(["/r1"]);
    gate.resolve([polledRepo([])]);
    await reading;
    expect(deps.myPrs).toHaveBeenCalledWith(["/r1"], ["/r1"]);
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
      taskRepos: () => tasks,
      myPrs: async (_repos, taskRepos) => [
        mine(taskRepos.length ? { authored: [pr(99, { author: "me", reviewRequested: reviewers })], detailed: true } : {}),
      ],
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

describe("needsHomeRefresh", () => {
  it("is true with no read yet or one a poll old", () => {
    expect(needsHomeRefresh(null, NOW)).toBe(true);
    expect(needsHomeRefresh(NOW, NOW + 59_999)).toBe(false);
    expect(needsHomeRefresh(NOW, NOW + 60_000)).toBe(true);
  });
});
