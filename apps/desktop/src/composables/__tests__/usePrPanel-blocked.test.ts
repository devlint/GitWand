// @vitest-environment jsdom
/**
 * The PR panel of a repository whose folder may not be used: its 5 min poll
 * and the return to the window ask nothing, and both work again once it is
 * opened.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, shallowReactive, type EffectScope } from "vue";

const h = vi.hoisted(() => ({ blocks: null as unknown as Map<string, string>, listPRs: vi.fn(), getPRCount: vi.fn(), gitRemoteInfo: vi.fn(), glListPRs: vi.fn(), glCount: vi.fn(), currentUser: vi.fn(), forkInfo: vi.fn(), getPR: vi.fn() }));
vi.mock("../useRepoAdmission", () => ({
  useRepoAdmission: () => ({ blockOf: (path: string) => h.blocks.get(path) ?? null }),
}));
vi.mock("../../utils/backend", () => ({
  gitRemoteInfo: h.gitRemoteInfo,
  gitFileCount: vi.fn(async () => 0),
  ghForkInfo: h.forkInfo,
  ghPrFreshnessSignal: vi.fn(),
  detectClaudeCli: vi.fn(async () => ({ found: false, path: "", version: "", logged_in: false, status: "not_found" })),
}));
vi.mock("../forge/useForge", () => {
  const detail = { getPR: h.getPR, listComments: async () => [], listReviews: async () => [], getCurrentUser: h.currentUser };
  const github = { name: "github", listPRs: h.listPRs, getPRCount: h.getPRCount, ...detail };
  const gitlab = { name: "gitlab", listPRs: h.glListPRs, getPRCount: h.glCount, ...detail };
  return { forgeFromRemoteInfo: (r: { provider: string }) => (r.provider === "gitlab" ? gitlab : github), githubProvider: github };
});

import { usePrPanel } from "../usePrPanel";
import type { BlockedState } from "../useRepoAdmission";
import { blockedLine } from "../../utils/repoBlock";
import { _resetPrCacheForTesting } from "../usePrCache";
import { RepoNotOpenedError } from "../../utils/repoRefusal";

const POLL_MS = 5 * 60_000;
let scope: EffectScope;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const asked = () => h.listPRs.mock.calls.length + h.getPRCount.mock.calls.length + h.gitRemoteInfo.mock.calls.length;
function setHidden(hidden: boolean) {
  Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  localStorage.clear();
  _resetPrCacheForTesting();
  vi.useFakeTimers();
  h.blocks = shallowReactive(new Map());
  h.listPRs.mockReset().mockResolvedValue([]);
  h.getPRCount.mockReset().mockResolvedValue(0);
  h.gitRemoteInfo.mockReset().mockResolvedValue({ name: "origin", url: "u", provider: "github", owner: "o", repo: "r" });
  h.glListPRs.mockReset().mockResolvedValue([]);
  h.glCount.mockReset().mockResolvedValue(0);
  h.currentUser.mockReset().mockResolvedValue("me");
  h.forkInfo.mockReset().mockResolvedValue({ isFork: false, origin: "", parent: "" });
  h.getPR.mockReset().mockResolvedValue({ number: 1 });
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  setHidden(false);
  vi.useRealTimers();
});

describe("usePrPanel in a blocked repository", () => {
  async function opened(opts = {}) {
    const panel = scope.run(() => usePrPanel(ref("/r"), opts))!;
    await panel.init();
    await pass(0);
    return panel;
  }

  it("the 5 min poll asks nothing, and catches up when the repository is opened", async () => {
    await opened();
    h.blocks.set("/r", "not-opened");
    const before = asked();
    await pass(POLL_MS * 3);
    expect(asked()).toBe(before);
    h.blocks.delete("/r");
    await pass(0);
    expect(h.listPRs).toHaveBeenCalledTimes(2);
    await pass(POLL_MS);
    expect(h.listPRs).toHaveBeenCalledTimes(3);
  });

  it("the return to the window waits for the repository too", async () => {
    const onVisibilityResume = vi.fn();
    await opened({ onVisibilityResume });
    h.blocks.set("/r", "missing");
    const before = asked();
    setHidden(true);
    await pass(POLL_MS * 2);
    setHidden(false);
    await pass(POLL_MS * 2);
    expect([asked(), onVisibilityResume.mock.calls.length]).toEqual([before, 0]);
    h.blocks.delete("/r");
    await pass(0);
    expect(asked()).toBeGreaterThan(before);
    expect(onVisibilityResume).toHaveBeenCalledTimes(1);
  });

  it("a panel nobody opened starts nothing when the repository is opened", async () => {
    h.blocks.set("/r", "not-opened");
    scope.run(() => usePrPanel(ref("/r")));
    h.blocks.delete("/r");
    await nextTick();
    await pass(POLL_MS * 2);
    expect(asked()).toBe(0);
  });

  it("the caller may say which folder counts (a task's worktree)", async () => {
    const blocked = ref<BlockedState | null>(null);
    await opened({ blocked: () => blocked.value });
    blocked.value = "missing";
    const before = asked();
    await pass(POLL_MS * 2);
    expect(asked()).toBe(before);
  });
});

const remoteOf = (provider: string) => ({ name: "origin", url: "u", provider, owner: "o", repo: "r" });
const pr = (number: number) => ({ number, title: `#${number}`, assignees: [], reviewRequested: [] });

describe("usePrPanel moving from one repository to another", () => {
  /** A on GitHub, open in the panel; B on GitLab, its remote not known yet. */
  async function onA(opts = {}) {
    h.gitRemoteInfo.mockImplementation(async (cwd: string) => {
      if (cwd !== "/b") return remoteOf("github");
      await new Promise((ok) => setTimeout(ok, 20)); // git takes a moment
      return remoteOf("gitlab");
    });
    const cwd = ref("/a");
    const panel = scope.run(() => usePrPanel(cwd, opts))!;
    await panel.init();
    await pass(0);
    h.listPRs.mockClear();
    h.getPRCount.mockClear();
    return { cwd, panel };
  }

  it("A blocked for 6 min, then B: B's forge is asked once, GitHub never", async () => {
    const { cwd, panel } = await onA();
    h.blocks.set("/a", "not-opened");
    await pass(6 * 60_000);
    cwd.value = "/b";
    await pass(20);
    expect([h.listPRs.mock.calls.length, h.getPRCount.mock.calls.length, h.glListPRs.mock.calls.length]).toEqual([0, 0, 1]);
    expect(panel.error.value).toBeNull();
    await pass(POLL_MS);
    expect(h.glListPRs).toHaveBeenCalledTimes(2);
  });

  it("a return missed in A does not read B's list again, but resumes what waited for it", async () => {
    const onVisibilityResume = vi.fn();
    const { cwd } = await onA({ onVisibilityResume });
    h.blocks.set("/a", "not-opened");
    setHidden(true);
    await pass(6 * 60_000);
    setHidden(false);
    cwd.value = "/b";
    await pass(20);
    expect([h.listPRs.mock.calls.length, h.glListPRs.mock.calls.length, onVisibilityResume.mock.calls.length]).toEqual([0, 1, 1]);
    await pass(POLL_MS);
    expect(h.glListPRs).toHaveBeenCalledTimes(2);
  });

  it("A's remote still being read when B is shown: neither its forge nor its list lands in B", async () => {
    let answerA!: (r: unknown) => void;
    let answerB!: (r: unknown) => void;
    h.gitRemoteInfo.mockImplementation((cwd: string) => new Promise((ok) => (cwd === "/b" ? (answerB = ok) : (answerA = ok))));
    const cwd = ref("/a");
    const panel = scope.run(() => usePrPanel(cwd))!;
    void panel.init();
    await pass(0);
    cwd.value = "/b";
    await pass(0);
    answerA(remoteOf("github"));
    await pass(0);
    expect([panel.remote.value, h.listPRs.mock.calls.length]).toEqual([null, 0]);
    answerB(remoteOf("gitlab"));
    await pass(0);
    expect([panel.forge.value.name, h.listPRs.mock.calls.length, h.glListPRs.mock.calls.length]).toEqual(["gitlab", 0, 1]);
  });

  it("A's slow list does not land in B, and leaves no spinner", async () => {
    const { cwd, panel } = await onA();
    let answerA!: (r: unknown) => void;
    h.listPRs.mockImplementationOnce(() => new Promise((ok) => (answerA = ok)));
    void panel.loadPrs();
    await pass(0);
    h.glListPRs.mockResolvedValue([pr(2)]);
    cwd.value = "/b";
    await pass(20);
    answerA([pr(1)]);
    await pass(0);
    expect(panel.prs.value.map((p) => p.number)).toEqual([2]);
    expect([panel.loading.value, panel.refreshing.value]).toEqual([false, false]);
  });
});

describe("usePrPanel after a refusal", () => {
  const refuse = () => Promise.reject(new RepoNotOpenedError("/r"));

  it("a refused read is made again when the repository is opened, not 5 min later", async () => {
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    h.listPRs.mockImplementationOnce(refuse);
    await pass(POLL_MS);
    expect(panel.error.value).toContain("/r");
    h.blocks.set("/r", "not-opened");
    await pass(10_000);
    expect(h.listPRs).toHaveBeenCalledTimes(2);
    h.blocks.delete("/r");
    await pass(0);
    expect(h.listPRs).toHaveBeenCalledTimes(3);
    expect(panel.error.value).toBeNull();
  });

  it("opened while the window is away: read again on return", async () => {
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    h.listPRs.mockImplementationOnce(refuse);
    await pass(POLL_MS);
    h.blocks.set("/r", "not-opened");
    await pass(0);
    setHidden(true);
    h.blocks.delete("/r");
    await pass(10_000);
    expect(h.listPRs).toHaveBeenCalledTimes(2);
    setHidden(false);
    await pass(0);
    expect(h.listPRs).toHaveBeenCalledTimes(3);
    expect(panel.error.value).toBeNull();
  });

  it("an open pull request whose read was refused is read again too", async () => {
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    await panel.selectPr(pr(1) as never);
    await pass(0);
    h.getPR.mockClear().mockImplementationOnce(refuse);
    await pass(POLL_MS);
    h.blocks.set("/r", "not-opened");
    await pass(10_000);
    h.blocks.delete("/r");
    await pass(0);
    expect(h.getPR).toHaveBeenCalledTimes(2);
  });

  it("a repository whose remote is refused is neither named nor asked as GitHub, then all of it is read once opened", async () => {
    h.gitRemoteInfo.mockImplementation(refuse);
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    await panel.refreshDockPrCount();
    await panel.ensurePrsLoaded();
    await panel.loadCurrentUser();
    await panel.selectPr(pr(1) as never);
    await pass(0);
    expect([h.listPRs, h.getPRCount, h.currentUser, h.forkInfo, h.getPR].map((f) => f.mock.calls.length)).toEqual([0, 0, 0, 0, 0]);
    expect([panel.forge.value.name, panel.forgeLabel.value, panel.dockPrCount.value]).toEqual(["unknown", "Web", null]);
    expect(panel.error.value).toContain("/r");
    h.blocks.set("/r", "not-opened");
    await pass(0);
    h.gitRemoteInfo.mockResolvedValue(remoteOf("gitlab"));
    h.blocks.delete("/r");
    await pass(0);
    expect([h.listPRs.mock.calls.length, h.glListPRs.mock.calls.length, h.currentUser.mock.calls.length]).toEqual([0, 1, 1]);
    expect(panel.error.value).toBeNull();
  });

  it("a panel opened on a blocked repository asks nothing until it is opened", async () => {
    h.blocks.set("/r", "missing");
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    await panel.refreshDockPrCount();
    await panel.ensurePrsLoaded();
    await pass(POLL_MS);
    expect(asked()).toBe(0);
    expect(panel.forge.value.name).toBe("unknown");
    h.blocks.delete("/r");
    await pass(0);
    expect(h.listPRs).toHaveBeenCalledTimes(1);
    expect(h.currentUser).toHaveBeenCalledTimes(1);
  });
});

describe("what a blocked repository shows, and what waits for it", () => {
  const refuse = () => Promise.reject(new RepoNotOpenedError("/r"));

  it("opened for the first time on a blocked repository: the reason, over the cached list", async () => {
    h.gitRemoteInfo.mockResolvedValue(remoteOf("gitlab"));
    h.glListPRs.mockResolvedValue([pr(4)]);
    const before = effectScope();
    await before.run(() => usePrPanel(ref("/r")))!.init();
    before.stop();
    h.glListPRs.mockClear();
    h.gitRemoteInfo.mockClear();
    h.blocks.set("/r", "missing");
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    expect(panel.error.value).toBe(blockedLine("missing"));
    expect(panel.prs.value.map((p) => p.number)).toEqual([4]);
    expect([panel.remote.value?.provider, panel.loading.value, panel.hasMore.value]).toEqual(["gitlab", false, false]);
    // Another reason, then a filter with nothing cached: still nothing is asked.
    h.blocks.set("/r", "not-opened");
    await pass(0);
    expect(panel.error.value).toBe(blockedLine("not-opened"));
    panel.filterState.value = "closed";
    await panel.loadPrs();
    expect([panel.error.value, panel.prs.value.length]).toEqual([blockedLine("not-opened"), 0]);
    expect(asked() + h.glListPRs.mock.calls.length).toBe(0);
    h.blocks.delete("/r");
    await pass(0);
    expect(h.glListPRs).toHaveBeenCalledTimes(1);
    expect(panel.error.value).toBeNull();
  });

  it("a caller whose folder is a worktree gives the reason, not only that there is one", async () => {
    const panel = scope.run(() => usePrPanel(ref("/tree"), { blocked: () => "missing" }))!;
    await expect(panel.forge.value.getPR("/tree", 1)).rejects.toThrow(blockedLine("missing"));
  });

  it("a remote still refused is asked once by a tick, and once by the first reading", async () => {
    h.gitRemoteInfo.mockImplementation(refuse);
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    expect(h.gitRemoteInfo).toHaveBeenCalledTimes(1);
    await pass(POLL_MS);
    expect(h.gitRemoteInfo).toHaveBeenCalledTimes(2);
    // Asked by hand, it is read again.
    await panel.loadPrs();
    expect(h.gitRemoteInfo).toHaveBeenCalledTimes(3);
  });

  it("the dock's count skipped while blocked is asked once opened, in a panel nobody opened", async () => {
    h.blocks.set("/r", "not-opened");
    h.getPRCount.mockResolvedValue(3);
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.refreshDockPrCountThrottled();
    expect(asked()).toBe(0);
    h.blocks.delete("/r");
    await pass(0);
    expect([h.getPRCount.mock.calls.length, h.listPRs.mock.calls.length, panel.dockPrCount.value]).toEqual([1, 0, 3]);
    h.blocks.set("/r", "missing");
    await pass(0);
    h.blocks.delete("/r");
    await pass(POLL_MS);
    expect(h.getPRCount).toHaveBeenCalledTimes(1);
  });

  it("the badges' list skipped while blocked is read once opened, the remote asked once for both", async () => {
    h.blocks.set("/r", "not-opened");
    h.listPRs.mockResolvedValue([pr(1)]);
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.refreshDockPrCountThrottled();
    await panel.ensurePrsLoaded();
    h.blocks.delete("/r");
    await pass(0);
    expect(panel.prs.value.map((p) => p.number)).toEqual([1]);
    expect([h.getPRCount.mock.calls.length, h.gitRemoteInfo.mock.calls.length]).toEqual([1, 1]);
  });

  it("what one repository skipped is not asked in the next one", async () => {
    h.blocks.set("/r", "not-opened");
    const cwd = ref("/r");
    const panel = scope.run(() => usePrPanel(cwd))!;
    await panel.ensurePrsLoaded();
    cwd.value = "/b";
    await pass(0);
    h.blocks.set("/b", "missing");
    await pass(0);
    h.blocks.delete("/b");
    await pass(0);
    expect(h.listPRs).toHaveBeenCalledTimes(0);
  });
});

describe("usePrPanel list reads that overlap", () => {
  it.each([["lands", true], ["fails", false]])("an older read that %s last changes nothing", async (_, lands) => {
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    let ok!: (r: unknown) => void;
    let ko!: (e: unknown) => void;
    h.listPRs.mockImplementationOnce(() => new Promise((a, b) => { ok = a; ko = b; }));
    void panel.loadPrs();
    await pass(0);
    h.listPRs.mockResolvedValueOnce([pr(2)]);
    await panel.loadPrs();
    if (lands) ok([pr(1)]);
    else ko(new Error("late"));
    await pass(0);
    expect(panel.prs.value.map((p) => p.number)).toEqual([2]);
    expect(panel.error.value).toBeNull();
  });

  it("the spinner lasts until the newest read ends", async () => {
    const panel = scope.run(() => usePrPanel(ref("/r")))!;
    await panel.init();
    const ends: ((r: unknown) => void)[] = [];
    h.listPRs.mockImplementation(() => new Promise((ok) => ends.push(ok)));
    void panel.loadPrs();
    await pass(0);
    void panel.loadPrs();
    await pass(0);
    ends[0]([]);
    await pass(0);
    expect(panel.loading.value || panel.refreshing.value).toBe(true);
    ends[1]([]);
    await pass(0);
    expect(panel.loading.value || panel.refreshing.value).toBe(false);
  });
});
