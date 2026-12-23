// @vitest-environment jsdom
/**
 * The PR panel of a repository whose folder may not be used: its 5 min poll
 * and the return to the window ask nothing, and both work again once it is
 * opened.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, shallowReactive, type EffectScope } from "vue";

const h = vi.hoisted(() => ({ blocks: null as unknown as Map<string, string>, listPRs: vi.fn(), getPRCount: vi.fn(), gitRemoteInfo: vi.fn() }));
vi.mock("../useRepoAdmission", () => ({
  useRepoAdmission: () => ({ blockOf: (path: string) => h.blocks.get(path) ?? null }),
}));
vi.mock("../../utils/backend", () => ({
  gitRemoteInfo: h.gitRemoteInfo,
  gitFileCount: vi.fn(async () => 0),
  ghForkInfo: vi.fn(async () => ({ isFork: false, origin: "", parent: "" })),
  ghPrFreshnessSignal: vi.fn(),
  detectClaudeCli: vi.fn(async () => ({ found: false, path: "", version: "", logged_in: false, status: "not_found" })),
}));
vi.mock("../forge/useForge", () => {
  const forge = { name: "github", listPRs: h.listPRs, getPRCount: h.getPRCount, currentUser: vi.fn(async () => "me") };
  return { forgeFromRemoteInfo: vi.fn(() => forge), githubProvider: forge };
});

import { usePrPanel } from "../usePrPanel";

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
  vi.useFakeTimers();
  h.blocks = shallowReactive(new Map());
  h.listPRs.mockReset().mockResolvedValue([]);
  h.getPRCount.mockReset().mockResolvedValue(0);
  h.gitRemoteInfo.mockReset().mockResolvedValue({ name: "origin", url: "u", provider: "github", owner: "o", repo: "r" });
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
    const blocked = ref(false);
    await opened({ blocked: () => blocked.value });
    blocked.value = true;
    const before = asked();
    await pass(POLL_MS * 2);
    expect(asked()).toBe(before);
  });
});
