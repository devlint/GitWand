import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref, type EffectScope } from "vue";
import type { TaskChanges, TaskTarget } from "../../utils/backend-task-changes";
import type { RefStanding } from "../../utils/backend-integration";
import type { TaskGroup } from "../useTasks";
import { useTaskStats } from "../useTaskStats";
import { TREE_OUTPUT_DEBOUNCE_MS } from "../treePaneRefresh";

const target: TaskTarget = { ref: "main", source: "default-branch" };

function changes(additions = 1): TaskChanges {
  return {
    target, mergeBase: "abc", diffBase: "abc", truncated: false, uncommittedOnly: false, reason: null,
    files: [{ path: "f", oldPath: null, status: "M", additions, deletions: 0, binary: false, uncommitted: false, conflicted: false }],
  };
}

function task(path: string, error: string | null = null) {
  return { path, branch: "b", head: "h", isMain: false, isLocked: false, error, id: null, name: null, owned: true, dismissedPr: null };
}

function group(...tasks: ReturnType<typeof task>[]): TaskGroup {
  return { repoPath: "/r", name: "r", tasks, archived: [], defaultBranch: "main", registryError: null, owner: true } as unknown as TaskGroup;
}

function standingOf(ahead: number): RefStanding {
  return { oid: "o", headOid: "h", ahead, behind: 0, localBranch: false, upstream: null, remote: null };
}

let scope: EffectScope;
beforeEach(() => {
  vi.useFakeTimers();
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});

function setup(opts: { groups?: TaskGroup[]; selected?: string | null; load?: (p: string) => Promise<TaskChanges>; standing?: (c: string, r: string) => Promise<RefStanding> } = {}) {
  const groups = ref<TaskGroup[]>(opts.groups ?? [group(task("/a"), task("/b"))]);
  const selectedPath = ref<string | null>(opts.selected === undefined ? "/a" : opts.selected);
  const load = vi.fn(opts.load ?? (async () => changes()));
  const standing = vi.fn(opts.standing ?? (async () => standingOf(3)));
  const api = scope.run(() => useTaskStats({ groups, selectedPath, load, standing }))!;
  return { groups, selectedPath, load, standing, api };
}

describe("useTaskStats", () => {
  it("groups change sweeps listed tasks, errored ones left out", async () => {
    const { load, groups, api } = setup({ groups: [group(task("/a"), task("/bad", "boom"))] });
    await vi.advanceTimersByTimeAsync(0);
    expect(load.mock.calls.map((c) => c[0])).toEqual(["/a"]);
    expect([...api.stats.value.keys()]).toEqual(["/a"]);
    groups.value = [group(task("/a"), task("/c"))];
    await vi.advanceTimersByTimeAsync(0);
    expect(load.mock.calls.map((c) => c[0])).toEqual(["/a", "/c"]); // /a is younger than 15 s
  });

  it("output bursts in one task coalesce into one read after 1500 ms", async () => {
    const { load, api } = setup();
    await vi.advanceTimersByTimeAsync(6000); // initial reads, older than 5 s
    load.mockClear();
    for (let i = 0; i < 10; i++) {
      api.onOutput("/a");
      await vi.advanceTimersByTimeAsync(100);
    }
    await vi.advanceTimersByTimeAsync(TREE_OUTPUT_DEBOUNCE_MS - 100 - 1);
    expect(load).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(load.mock.calls.map((c) => c[0])).toEqual(["/a"]); // /b untouched
  });

  it("another task's ahead is never shown under the selected one", async () => {
    let resolveSecondA!: (s: RefStanding) => void;
    let calls = 0;
    const standing = vi.fn((cwd: string) => {
      if (cwd === "/a" && ++calls === 2) return new Promise<RefStanding>((r) => (resolveSecondA = r));
      return Promise.resolve(standingOf(cwd === "/a" ? 3 : 7));
    });
    const { selectedPath, api } = setup({ standing });
    await vi.advanceTimersByTimeAsync(0);
    expect(api.ahead.value).toBe(3);
    api.onRefs(); // second /a read, left pending
    await vi.advanceTimersByTimeAsync(0);
    selectedPath.value = "/b";
    expect(api.ahead.value).toBeNull();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.ahead.value).toBe(7);
    resolveSecondA(standingOf(99));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.ahead.value).toBe(7);
  });

  it("ahead is read again on refs and on focus", async () => {
    const { standing, api } = setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(standing).toHaveBeenCalledTimes(1);
    api.onRefs();
    await vi.advanceTimersByTimeAsync(0);
    expect(standing).toHaveBeenCalledTimes(2);
    api.onFocus();
    await vi.advanceTimersByTimeAsync(0);
    expect(standing).toHaveBeenCalledTimes(3);
  });

  it("no target: ahead null and standing not called", async () => {
    const { standing, api } = setup({ selected: null });
    await vi.advanceTimersByTimeAsync(0);
    api.onRefs();
    api.onFocus();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.ahead.value).toBeNull();
    expect(standing).not.toHaveBeenCalled();
  });

  it("stop clears the debounce timers and drops late answers", async () => {
    let resolveStanding!: (s: RefStanding) => void;
    const { load, api } = setup({ standing: () => new Promise<RefStanding>((r) => (resolveStanding = r)) });
    await vi.advanceTimersByTimeAsync(6000);
    load.mockClear();
    api.onOutput("/a");
    api.stop();
    expect(vi.getTimerCount()).toBe(0);
    resolveStanding(standingOf(5));
    await vi.advanceTimersByTimeAsync(TREE_OUTPUT_DEBOUNCE_MS * 2);
    expect(load).not.toHaveBeenCalled();
    expect(api.ahead.value).toBeNull();
  });

  it("output in the selected task reads its ahead again, in another task it does not", async () => {
    let n = 2;
    const { standing, api } = setup({ standing: async () => standingOf(n) });
    await vi.advanceTimersByTimeAsync(6000);
    expect(api.ahead.value).toBe(2);
    n = 3;
    standing.mockClear();
    api.onOutput("/b");
    await vi.advanceTimersByTimeAsync(TREE_OUTPUT_DEBOUNCE_MS);
    expect(standing).not.toHaveBeenCalled();
    expect(api.ahead.value).toBe(2);
    api.onOutput("/a");
    await vi.advanceTimersByTimeAsync(TREE_OUTPUT_DEBOUNCE_MS);
    expect(api.ahead.value).toBe(3);
  });

  it("output for a scope that is not listed requests nothing", async () => {
    const { load, standing, api } = setup({ selected: "/x" });
    await vi.advanceTimersByTimeAsync(6000);
    load.mockClear();
    standing.mockClear();
    api.onOutput("/x");
    api.onOutput("/bad");
    await vi.advanceTimersByTimeAsync(TREE_OUTPUT_DEBOUNCE_MS * 2);
    expect(load).not.toHaveBeenCalled();
    expect(standing).not.toHaveBeenCalled();
  });

  it("interleaved output in two tasks gives two independent reads", async () => {
    const { load, api } = setup();
    await vi.advanceTimersByTimeAsync(6000);
    load.mockClear();
    api.onOutput("/a");
    await vi.advanceTimersByTimeAsync(700);
    api.onOutput("/b");
    await vi.advanceTimersByTimeAsync(TREE_OUTPUT_DEBOUNCE_MS - 700);
    expect(load.mock.calls.map((c) => c[0])).toEqual(["/a"]); // at +1500
    await vi.advanceTimersByTimeAsync(699);
    expect(load.mock.calls.map((c) => c[0])).toEqual(["/a"]);
    await vi.advanceTimersByTimeAsync(1); // /b: 700 + 1500
    expect(load.mock.calls.map((c) => c[0])).toEqual(["/a", "/b"]);
  });

  it("a task removed from the listing loses its stat", async () => {
    const { groups, api } = setup();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.stats.value.has("/b")).toBe(true);
    groups.value = [group(task("/a"))];
    expect(api.stats.value.has("/b")).toBe(false);
  });
});
