// @vitest-environment jsdom
/**
 * The workspace's background reads in a repository whose folder may not be
 * used: none, whatever asks for one, and they start again once it is opened.
 * Only the folders' states are played.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, shallowReactive, type EffectScope } from "vue";
import type { TaskGroup } from "../useTasks";

const blocks = vi.hoisted(() => ({ map: null as unknown as Map<string, string> }));
vi.mock("../../composables/useRepoAdmission", () => ({
  useRepoAdmission: () => ({ blockOf: (path: string) => blocks.map.get(path) ?? null }),
}));

import { createPrStanding, PR_IDLE_INTERVAL_MS } from "../usePrStanding";
import { FETCH_INTERVAL_MS, _resetRepoFetch, useRepoFetchPoller } from "../useRepoFetchPoller";
import { useTaskStats } from "../useTaskStats";

let scope: EffectScope;
beforeEach(() => {
  blocks.map = shallowReactive(new Map());
  vi.useFakeTimers();
  _resetRepoFetch();
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

describe("useRepoFetchPoller", () => {
  function poller() {
    const fetch = vi.fn(async (_repo: string) => ({ success: true, message: "" }));
    const readRemotes = vi.fn(async () => "origin");
    const p = scope.run(() => useRepoFetchPoller({ repo: ref("/r"), visible: ref(true), fetch, readRemotes }))!;
    return { fetch, readRemotes, p };
  }

  it("blocked from the start: nothing, then the usual pace once opened", async () => {
    blocks.map.set("/r", "not-opened");
    const { fetch, readRemotes, p } = poller();
    await p.fetchNow();
    await pass(FETCH_INTERVAL_MS * 3);
    expect([fetch.mock.calls.length, readRemotes.mock.calls.length]).toEqual([0, 0]);
    blocks.map.delete("/r");
    await pass(0);
    expect(fetch).toHaveBeenCalledTimes(1);
    await pass(FETCH_INTERVAL_MS);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("blocked while it runs: no tick more", async () => {
    const { fetch } = poller();
    await pass(0);
    blocks.map.set("/r", "missing");
    await pass(FETCH_INTERVAL_MS * 3);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("useTaskStats", () => {
  const task = (path: string) => ({ path, branch: "b", error: null });
  const group = (repoPath: string, ...paths: string[]) => ({ repoPath, tasks: paths.map(task) }) as unknown as TaskGroup;
  const target = { ref: "main", source: "default-branch" };

  function stats() {
    // As the listing left them: the states change before the tasks are listed again.
    const groups = ref([group("/r", "/r", "/r-wt"), group("/s", "/s")]);
    const load = vi.fn(async (_path: string) => ({ target, files: [], truncated: false }) as never);
    const standing = vi.fn(async (_path: string) => ({ ahead: 1, headOid: "h" }) as never);
    const api = scope.run(() => useTaskStats({ groups, selectedPath: ref("/r-wt"), load, standing }))!;
    return { load, standing, api };
  }
  const asked = (fn: { mock: { calls: unknown[][] } }) => fn.mock.calls.map((c) => c[0]);

  it("reads the other repository's tasks only, whatever happens in the blocked one", async () => {
    const { load, standing, api } = stats();
    await pass(0);
    expect(asked(load)).toEqual(["/r", "/r-wt", "/s"]);
    load.mockClear();
    standing.mockClear();
    // One read left waiting when the refusal comes.
    api.onRefs();
    blocks.map.set("/r", "not-opened");
    await pass(20_000);
    api.onRefs();
    api.onOutput("/r-wt");
    api.onFocus();
    await pass(20_000);
    expect(asked(load)).toEqual(["/s"]);
    expect(api.ahead.value).toBeNull();
    standing.mockClear();
    api.onRefs();
    await pass(20_000);
    expect(standing).not.toHaveBeenCalled();

    load.mockClear();
    blocks.map.delete("/r");
    await pass(0);
    expect(asked(load)).toEqual(["/r", "/r-wt"]);
    expect(api.ahead.value).toBe(1);
  });
});

describe("createPrStanding", () => {
  function standing() {
    const listeners = new Map<string, () => void>();
    const isGithub = vi.fn(async () => true);
    const branchPr = vi.fn(async () => null);
    const p = scope.run(() => createPrStanding({
      repoPath: () => "/r",
      branch: () => "task",
      shown: ref(true),
      blocked: () => blocks.map.has("/r"),
      isGithub,
      branchPr,
      checks: vi.fn(),
      localHead: () => "abc",
      published: async () => false,
      detail: vi.fn(),
      now: () => Date.now(),
      setTimer: (fn, ms) => {
        const id = setTimeout(fn, ms);
        return () => clearTimeout(id);
      },
      hidden: () => false,
      events: { addEventListener: (t: string, fn: () => void) => void listeners.set(t, fn), removeEventListener() {} } as never,
    }))!;
    return { p, isGithub, branchPr, focus: () => listeners.get("focus")!() };
  }

  it("no timer, focus or refresh reads a blocked repository; it is read at once when opened", async () => {
    const { p, branchPr, isGithub, focus } = standing();
    await pass(0);
    const before = branchPr.mock.calls.length;
    expect(before).toBeGreaterThan(0);
    blocks.map.set("/r", "not-opened");
    await pass(PR_IDLE_INTERVAL_MS * 3);
    focus();
    await p.refresh();
    p.expectChecks();
    await pass(PR_IDLE_INTERVAL_MS * 3);
    expect([branchPr.mock.calls.length, isGithub.mock.calls.length]).toEqual([before, 1]);
    // What was read stays on screen.
    expect(p.standing.value.kind).toBe("none");
    blocks.map.delete("/r");
    await nextTick();
    await pass(0);
    expect(branchPr.mock.calls.length).toBeGreaterThan(before);
    const reopened = branchPr.mock.calls.length;
    await pass(PR_IDLE_INTERVAL_MS);
    expect(branchPr.mock.calls.length).toBeGreaterThan(reopened);
    p.stop();
  });

  it("blocked when created: nothing until it is opened", async () => {
    blocks.map.set("/r", "missing");
    const { p, isGithub } = standing();
    await pass(PR_IDLE_INTERVAL_MS * 2);
    expect(isGithub).not.toHaveBeenCalled();
    blocks.map.delete("/r");
    await pass(0);
    expect(isGithub).toHaveBeenCalledTimes(1);
    p.stop();
  });
});
