import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskChanges, TaskChangedFile, TaskTarget } from "../../utils/backend-task-changes";
import type { TaskGroup } from "../useTasks";
import {
  STATS_CONCURRENCY,
  STATS_SWEEP_MIN_AGE_MS,
  STATS_TASK_MIN_AGE_MS,
  createTaskStats,
  formatStatCount,
  showsStat,
  statOf,
  statTargets,
} from "../taskStats";

const target: TaskTarget = { ref: "main", source: "default-branch" };

function row(additions: number, deletions: number, binary = false): TaskChangedFile {
  return { path: `f${additions}-${deletions}`, oldPath: null, status: "M", additions, deletions, binary, uncommitted: false, conflicted: false };
}

function changes(files: TaskChangedFile[], extra: Partial<TaskChanges> = {}): TaskChanges {
  return { target, mergeBase: "abc", diffBase: "abc", files, truncated: false, uncommittedOnly: false, reason: null, ...extra };
}

describe("statOf", () => {
  it("sums lines and counts files", () => {
    expect(statOf(changes([row(2, 1), row(5, 0), row(0, 0, true)]))).toEqual({
      additions: 7, deletions: 1, files: 3, truncated: false, target, conflicts: 0, uncommitted: 0,
    });
  });
  it("statOf counts conflicted files", () => {
    const conflicted = { ...row(1, 0), conflicted: true };
    expect(statOf(changes([conflicted, row(2, 0), conflicted])).conflicts).toBe(2);
  });
  it("keeps truncated and target", () => {
    expect(statOf(changes([row(1, 1)], { truncated: true, target: null }))).toEqual({
      additions: 1, deletions: 1, files: 1, truncated: true, target: null, conflicts: 0, uncommitted: 0,
    });
  });
});

describe("showsStat", () => {
  const s = (additions: number, deletions: number, truncated = false) => ({ additions, deletions, files: 1, truncated, target: null, conflicts: 0, uncommitted: 0 });
  it("hides unknown, truncated and empty counts", () => {
    expect(showsStat(undefined)).toBe(false);
    expect(showsStat(null)).toBe(false);
    expect(showsStat(s(3, 0, true))).toBe(false);
    expect(showsStat(s(0, 0))).toBe(false);
    expect(showsStat(s(3, 0))).toBe(true);
  });
});

describe("formatStatCount", () => {
  it("uses compact notation", () => {
    expect(formatStatCount(999, "en")).toBe("999");
    expect(formatStatCount(1234, "en")).toBe("1.2K");
    expect(formatStatCount(12_345, "en")).toBe("12K");
    const fr = new Intl.NumberFormat("fr", { notation: "compact" });
    expect(formatStatCount(1234, "fr")).toBe(fr.format(1234));
    expect(formatStatCount(12_345, "fr")).toBe(fr.format(12_345));
  });
});

describe("statTargets", () => {
  it("leaves out tasks with an error and repeats no path", () => {
    const t = (path: string, error: string | null = null) => ({ path, error }) as TaskGroup["tasks"][number];
    const groups = [
      { tasks: [t("/a"), t("/b", "boom")] },
      { tasks: [t("/a"), t("/c")] },
    ] as unknown as TaskGroup[];
    expect(statTargets(groups)).toEqual(["/a", "/c"]);
  });
});

describe("createTaskStats", () => {
  interface Call { path: string; resolve(c: TaskChanges): void; reject(e: unknown): void }
  let calls: Call[];
  let inFlight: number;
  let maxInFlight: number;

  function make() {
    const q = createTaskStats({
      load: (path) =>
        new Promise<TaskChanges>((resolve, reject) => {
          inFlight++;
          maxInFlight = Math.max(maxInFlight, inFlight);
          calls.push({
            path,
            resolve: (c) => { inFlight--; resolve(c); },
            reject: (e) => { inFlight--; reject(e); },
          });
        }),
    });
    return q;
  }
  const sweep = { minAgeMs: STATS_SWEEP_MIN_AGE_MS, trailing: false };
  const targeted = { minAgeMs: STATS_TASK_MIN_AGE_MS, trailing: true };
  const flush = () => vi.advanceTimersByTimeAsync(0);
  async function settleAll(q: ReturnType<typeof make>, c: TaskChanges = changes([row(1, 1)])) {
    let guard = 0;
    while (guard++ < 1000) {
      await flush();
      const pending = calls.filter((x) => !(x as Call & { done?: boolean }).done);
      if (!pending.length) break;
      const next = pending[0] as Call & { done?: boolean };
      next.done = true;
      next.resolve(c);
    }
    await q.idle();
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    calls = [];
    inFlight = 0;
    maxInFlight = 0;
  });
  afterEach(() => vi.useRealTimers());

  it("never more than 2 loads in flight", async () => {
    const q = make();
    const paths = Array.from({ length: 40 }, (_, i) => `/p${i}`);
    q.request(paths, sweep);
    await flush();
    expect(calls.length).toBe(STATS_CONCURRENCY);
    await settleAll(q);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(calls.length).toBe(40);
    expect(q.stats.value.size).toBe(40);
    q.stop();
  });

  it("a second sweep within 15 s reads nothing", async () => {
    const q = make();
    const paths = Array.from({ length: 40 }, (_, i) => `/p${i}`);
    q.request(paths, sweep);
    await settleAll(q);
    expect(calls.length).toBe(40);
    await vi.advanceTimersByTimeAsync(14_999);
    q.request(paths, sweep);
    await settleAll(q);
    expect(calls.length).toBe(40);
    await vi.advanceTimersByTimeAsync(1);
    q.request(paths, sweep);
    await settleAll(q);
    expect(calls.length).toBe(80);
    q.stop();
  });

  it("a targeted request within 5 s runs once at the 5 s mark", async () => {
    const q = make();
    q.request(["/a"], targeted);
    await flush();
    calls[0].resolve(changes([row(1, 0)]));
    await q.idle();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(1000);
      q.request(["/a"], targeted);
    }
    expect(calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(calls.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(calls.length).toBe(2);
    calls[1].resolve(changes([row(2, 0)]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(calls.length).toBe(2);
    q.stop();
  });

  it("a targeted request while its read is in flight reads once more after it", async () => {
    const q = make();
    q.request(["/a"], targeted);
    await flush();
    q.request(["/a"], targeted);
    q.request(["/a"], targeted);
    expect(calls.length).toBe(1);
    calls[0].resolve(changes([row(1, 0)]));
    await flush();
    expect(calls.length).toBe(2);
    calls[1].resolve(changes([row(2, 0)]));
    await q.idle();
    expect(calls.length).toBe(2);
    expect(q.stats.value.get("/a")?.additions).toBe(2);
    q.stop();
  });

  it("a failed read leaves the value out and is not retried before its min age", async () => {
    const q = make();
    q.request(["/a"], sweep);
    await flush();
    calls[0].resolve(changes([row(1, 0)]));
    await q.idle();
    expect(q.stats.value.has("/a")).toBe(true);
    await vi.advanceTimersByTimeAsync(STATS_SWEEP_MIN_AGE_MS);
    q.request(["/a"], sweep);
    await flush();
    calls[1].reject(new Error("boom"));
    await q.idle();
    expect(q.stats.value.has("/a")).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    q.request(["/a"], sweep);
    await q.idle();
    expect(calls.length).toBe(2);
    q.stop();
  });

  it("an error on one path does not stall the others", async () => {
    const q = make();
    q.request(["/a", "/b", "/c"], sweep);
    await flush();
    calls[0].reject(new Error("boom"));
    await flush();
    expect(calls.map((c) => c.path)).toEqual(["/a", "/b", "/c"]);
    calls[1].resolve(changes([row(1, 0)]));
    calls[2].resolve(changes([row(1, 0)]));
    await q.idle();
    expect([...q.stats.value.keys()].sort()).toEqual(["/b", "/c"]);
    q.stop();
  });

  it("accept stores the value without a load and counts as a read", async () => {
    const q = make();
    q.request(["/a"], sweep);
    await flush();
    calls[0].resolve(changes([row(1, 0)]));
    await q.idle();
    q.accept("/a", changes([row(4, 2)]));
    expect(q.stats.value.get("/a")?.additions).toBe(4);
    q.request(["/a"], sweep);
    await q.idle();
    expect(calls.length).toBe(1);
    q.stop();
  });

  it("accept ignores a path that was never requested or was dropped by retain", async () => {
    const q = make();
    q.accept("/z", changes([row(4, 2)]));
    expect(q.stats.value.has("/z")).toBe(false);
    q.request(["/a"], sweep);
    await flush();
    calls[0].resolve(changes([row(1, 0)]));
    await q.idle();
    q.retain(["/b"]);
    q.accept("/a", changes([row(4, 2)]));
    expect(q.stats.value.has("/a")).toBe(false);
    q.stop();
  });

  it("accept cancels an armed trailing timer", async () => {
    const q = make();
    q.request(["/a"], targeted);
    await flush();
    calls[0].resolve(changes([row(1, 0)]));
    await q.idle();
    q.request(["/a"], targeted); // arms the 5 s timer
    q.accept("/a", changes([row(7, 0)]));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls.length).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    q.stop();
  });

  it("accept removes a queued path from the queue", async () => {
    const q = make();
    q.request(["/a", "/b", "/c"], sweep);
    await flush();
    q.accept("/c", changes([row(7, 0)]));
    calls[0].resolve(changes([row(1, 0)]));
    calls[1].resolve(changes([row(1, 0)]));
    await q.idle();
    expect(calls.map((c) => c.path)).toEqual(["/a", "/b"]);
    expect(q.stats.value.get("/c")?.additions).toBe(7);
    q.stop();
  });

  it("the min age follows the injected clock", async () => {
    let t = 0;
    const local: Call[] = [];
    const q = createTaskStats({
      now: () => t,
      load: (path) => new Promise<TaskChanges>((resolve, reject) => local.push({ path, resolve, reject })),
    });
    q.request(["/a"], targeted);
    await flush();
    local[0].resolve(changes([row(1, 0)]));
    await q.idle();
    t = 1_000;
    q.request(["/a"], targeted); // age 1 000 -> timer in 4 000 ms
    await vi.advanceTimersByTimeAsync(3_999);
    expect(local.length).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(local.length).toBe(2);
    t = 5_999; // age 4 999 on the injected clock: a sweep-style request is still skipped
    local[1].resolve(changes([row(1, 0)]));
    await q.idle();
    q.request(["/a"], { minAgeMs: 5_000, trailing: false });
    expect(local.length).toBe(2);
    t = 6_000;
    q.request(["/a"], { minAgeMs: 5_000, trailing: false });
    expect(local.length).toBe(3);
    q.stop();
  });

  it("an older result does not overwrite a newer accept", async () => {
    const q = make();
    q.request(["/a"], sweep);
    await flush();
    q.accept("/a", changes([row(9, 9)]));
    calls[0].resolve(changes([row(1, 1)]));
    await q.idle();
    expect(q.stats.value.get("/a")?.additions).toBe(9);
    q.stop();
  });

  it("retain drops values, queued reads and timers of tasks no longer listed; a late result is dropped", async () => {
    const q = make();
    q.request(["/a", "/b", "/c"], sweep);
    await flush();
    calls[0].resolve(changes([row(1, 0)]));
    await flush();
    // /a done, /b and /c in flight; request targeted on /a to arm a timer
    q.request(["/a"], targeted);
    q.request(["/d"], sweep); // queued behind the two in flight
    q.retain(["/b"]);
    expect(q.stats.value.has("/a")).toBe(false);
    calls[2].resolve(changes([row(5, 0)])); // late result for /c
    calls[1].resolve(changes([row(2, 0)]));
    await vi.advanceTimersByTimeAsync(10_000);
    await q.idle();
    expect([...q.stats.value.keys()]).toEqual(["/b"]);
    expect(calls.map((c) => c.path)).toEqual(["/a", "/b", "/c"]);
    q.stop();
  });

  it("stop drops late results and pending timers", async () => {
    const q = make();
    q.request(["/a"], targeted);
    await flush();
    calls[0].resolve(changes([row(1, 0)]));
    await q.idle();
    q.request(["/a"], targeted); // arms a timer
    q.request(["/b"], sweep);
    await flush();
    q.stop();
    calls[1].resolve(changes([row(3, 0)]));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vi.getTimerCount()).toBe(0);
    expect(calls.length).toBe(2);
    expect(q.stats.value.has("/b")).toBe(false);
    q.request(["/c"], sweep);
    await flush();
    expect(calls.length).toBe(2);
  });
});
