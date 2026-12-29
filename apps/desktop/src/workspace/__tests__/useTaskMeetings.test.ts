import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref, shallowRef, type EffectScope } from "vue";
import type { RefStanding } from "../../utils/backend-integration";
import type { Meeting } from "../taskMeeting";
import type { TaskStat } from "../taskStats";
import { MEETING_CACHE_MAX, MEETING_MIN_AGE_MS, MEETING_RETRY_MS, MEETING_SELECTED_MIN_AGE_MS, useTaskMeetings, type TaskMeetingsDeps } from "../useTaskMeetings";
import type { TaskGroup } from "../useTasks";

const blocked = vi.hoisted(() => new Set<string>());
vi.mock("../../composables/useRepoAdmission", () => ({ useRepoAdmission: () => ({ blockOf: (p: string) => (blocked.has(p) ? "not-opened" : null) }) }));

const stat = (over: Partial<TaskStat> = {}): TaskStat => ({
  additions: 1, deletions: 0, files: 1, truncated: false, target: { ref: "main", source: "default-branch" }, conflicts: 0, uncommitted: 0, ...over,
});
const task = (path: string, over = {}) => ({ path, branch: path.slice(1), error: null, ...over });
const group = (repoPath: string, ...tasks: ReturnType<typeof task>[]) => ({ repoPath, name: repoPath, tasks }) as unknown as TaskGroup;
const conflicts = (toDecide: number): Meeting => ({ kind: "conflicts", files: [], toDecide, autoScores: [] });

let scope: EffectScope;
beforeEach(() => {
  vi.useFakeTimers();
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  blocked.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const flush = () => vi.advanceTimersByTimeAsync(0);

function setup(paths = ["/a", "/b"], over: Partial<TaskMeetingsDeps> = {}, selected: string | null = "/a", facts: Partial<RefStanding> = {}) {
  /** Each task's commit, and main's. No commit of its own (`ahead`): the tasks are not compared. */
  const at: Record<string, string> = { main: "m1" };
  const groups = ref<TaskGroup[]>([group("/r", ...paths.map((p) => task(p)))]);
  const stats = shallowRef<ReadonlyMap<string, TaskStat>>(new Map(paths.map((p) => [p, stat()])));
  const selectedPath = ref(selected);
  let active = 0;
  let most = 0;
  const deps = {
    standing: vi.fn(async (cwd: string): Promise<RefStanding> => ({
      oid: at.main, headOid: at[cwd] ?? `h${cwd}`, ahead: 0, behind: 1, localBranch: true, upstream: null, remote: null, ...facts,
    })),
    settled: vi.fn(async () => true),
    rc: vi.fn(async () => ""),
    read: vi.fn(async (_cwd: string, _ours: string, _theirs: string, _rc: string): Promise<Meeting> => {
      most = Math.max(most, ++active);
      await new Promise((r) => setTimeout(r, 10));
      active--;
      return conflicts(1);
    }),
    now: () => Date.now(),
    ...over,
  };
  const api = scope.run(() => useTaskMeetings({ groups, stats, selectedPath, deps }))!;
  const touch = (...which: string[]) => (stats.value = new Map([...stats.value].map(([p, s]) => [p, which.includes(p) ? { ...s } : s])));
  return { at, groups, stats, selectedPath, deps, api, touch, pairs: () => (deps.read as ReturnType<typeof vi.fn>).mock.calls.filter((c) => c[2] !== at.main).map((c) => [c[1], c[2]]), most: () => most, read: deps.read as ReturnType<typeof vi.fn> };
}
const simulated = (t: { read: ReturnType<typeof vi.fn> }) => t.read.mock.calls.map((c) => c[0]);

describe("useTaskMeetings", () => {
  it("ten tasks: one simulation at a time, the selected one first", async () => {
    const paths = Array.from({ length: 10 }, (_, i) => `/t${i}`);
    const t = setup(paths, {}, "/t7");
    await vi.advanceTimersByTimeAsync(500);
    expect(t.most()).toBe(1);
    // The first starts before anything else is known to wait.
    expect(simulated(t).slice(0, 2)).toContain("/t7");
    expect(t.api.meetings.value.size).toBe(10);
    expect(t.api.meetings.value.get("/t3")).toEqual({ ref: "main", meeting: conflicts(1) });
  });

  it("the same pair is simulated once, a moved one again, not sooner than its delay", async () => {
    const t = setup();
    await vi.advanceTimersByTimeAsync(100);
    expect(simulated(t)).toEqual(["/a", "/b"]);
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    t.touch("/a", "/b");
    await vi.advanceTimersByTimeAsync(100);
    expect(t.read).toHaveBeenCalledTimes(2);
    t.at.main = "m2"; // a fetch
    t.api.onRefs();
    await vi.advanceTimersByTimeAsync(MEETING_SELECTED_MIN_AGE_MS);
    expect(simulated(t).slice(2)).toEqual(["/a"]);
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    expect(simulated(t).slice(2)).toEqual(["/a", "/b"]);
  });

  it("the .gitwandrc is part of what is remembered", async () => {
    let rc = "";
    const t = setup(["/a"], { rc: async () => rc });
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    rc = "policy";
    t.touch("/a");
    await vi.advanceTimersByTimeAsync(100);
    expect(t.read.mock.calls.map((c) => c[3])).toEqual(["", "policy"]);
  });

  it("nothing known, nothing shown: no target, conflicts already there, an operation, detached, own target, a failure to read", async () => {
    const expectNone = async (t: ReturnType<typeof setup>) => {
      await vi.advanceTimersByTimeAsync(100);
      expect(t.api.meetings.value.size).toBe(0);
      expect(t.read).not.toHaveBeenCalled();
    };
    const withStat = async (s: TaskStat) => {
      const t = setup(["/a"]);
      t.stats.value = new Map([["/a", s]]);
      await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS + 100);
      expect(t.api.meetings.value.size).toBe(0);
    };
    await withStat(stat({ target: null }));
    await withStat(stat({ conflicts: 1 }));
    await expectNone(setup(["/a"], { settled: async () => false }));
    await expectNone(setup(["/a"], { standing: async () => Promise.reject(new Error("x")) }));
    await expectNone(setup(["/main"]));
    const detached = setup([]);
    detached.groups.value = [group("/r", task("/a", { branch: "" }))];
    detached.stats.value = new Map([["/a", stat()]]);
    await expectNone(detached);
  });

  it("up to date is clean, without a simulation", async () => {
    const t = setup(["/a"], { standing: async () => ({ oid: "m", headOid: "h", ahead: 1, behind: 0, localBranch: true, upstream: null, remote: null }) });
    await vi.advanceTimersByTimeAsync(100);
    expect(t.api.meetings.value.get("/a")?.meeting).toEqual({ kind: "clean" });
    expect(t.read).not.toHaveBeenCalled();
  });

  it("the old answer leaves as soon as the pair is known to have moved", async () => {
    const t = setup(["/a"]);
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    expect(t.api.meetings.value.has("/a")).toBe(true);
    t.at.main = "m2";
    t.touch("/a");
    await vi.advanceTimersByTimeAsync(5); // simulating
    expect(t.api.meetings.value.has("/a")).toBe(false);
    await vi.advanceTimersByTimeAsync(10);
    expect(t.api.meetings.value.has("/a")).toBe(true);
  });

  it("an answer that arrives after another change is not shown, the next one is", async () => {
    const t = setup(["/a"]);
    await vi.advanceTimersByTimeAsync(5);
    t.at.main = "m2";
    t.read.mockResolvedValueOnce(conflicts(9));
    t.touch("/a");
    await vi.advanceTimersByTimeAsync(20);
    expect(t.api.meetings.value.has("/a")).toBe(false);
    await vi.advanceTimersByTimeAsync(MEETING_SELECTED_MIN_AGE_MS);
    expect(t.api.meetings.value.get("/a")?.meeting).toEqual(conflicts(9));
  });

  it("a removed task's answer is dropped; a closed folder is not read", async () => {
    const t = setup();
    await vi.advanceTimersByTimeAsync(5); // /a is simulated
    t.groups.value = [group("/r", task("/b"))];
    await vi.advanceTimersByTimeAsync(100);
    expect([...t.api.meetings.value.keys()]).toEqual(["/b"]);
    blocked.add("/r");
    t.read.mockClear();
    t.at.main = "m2";
    t.touch("/b");
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS * 2);
    expect(t.read).not.toHaveBeenCalled();
  });

  it("hidden: nothing in the background, Integration still answers, and the rest on return", async () => {
    const listeners: Array<() => void> = [];
    const doc = { hidden: true, addEventListener: (_: string, f: () => void) => listeners.push(f), removeEventListener: () => {} };
    vi.stubGlobal("document", doc);
    const t = setup();
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    expect(t.read).not.toHaveBeenCalled();
    const asked = t.api.ask("/b", { ref: "main", ours: "h/b", theirs: "m1" });
    await vi.advanceTimersByTimeAsync(20);
    expect(await asked).toEqual(conflicts(1));
    doc.hidden = false;
    for (const f of listeners) f();
    await vi.advanceTimersByTimeAsync(100);
    expect(simulated(t)).toEqual(["/b", "/a"]); // /b's pair is already known
  });

  it("what Integration asks for is what the row shows, the same object", async () => {
    const t = setup();
    await vi.advanceTimersByTimeAsync(100);
    const m = await t.api.ask("/a", { ref: "main", ours: "h/a", theirs: "m1" });
    expect(t.api.meetings.value.get("/a")?.meeting).toBe(m);
    const moved = t.api.ask("/a", { ref: "main", ours: "h/a", theirs: "m9" });
    await vi.advanceTimersByTimeAsync(20);
    expect(t.api.meetings.value.get("/a")?.meeting).toBe(await moved);
    expect(t.read).toHaveBeenCalledTimes(3);
  });

  it("a failed pair waits a minute, an unavailable one is looked at again", async () => {
    const t = setup(["/a"]);
    t.read.mockResolvedValue({ kind: "failed", message: "x" });
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    t.touch("/a");
    await flush();
    expect(t.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MEETING_RETRY_MS);
    t.read.mockResolvedValue({ kind: "unavailable", why: "merge-driver" });
    t.touch("/a");
    await flush();
    expect(t.read).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    t.touch("/a");
    await flush();
    expect(t.read).toHaveBeenCalledTimes(3);
  });

  it("forgets the pairs used longest ago", async () => {
    const read = vi.fn(async () => conflicts(1));
    const u = setup([], { read });
    for (let i = 0; i <= MEETING_CACHE_MAX; i++) await u.api.ask("/x", { ref: "m", ours: "o", theirs: `t${i}` });
    await u.api.ask("/x", { ref: "m", ours: "o", theirs: `t${MEETING_CACHE_MAX}` });
    expect(read).toHaveBeenCalledTimes(MEETING_CACHE_MAX + 1);
    await u.api.ask("/x", { ref: "m", ours: "o", theirs: "t0" });
    expect(read).toHaveBeenCalledTimes(MEETING_CACHE_MAX + 2);
  });
});

describe("useTaskMeetings, the tasks against each other", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => `/t${i}`);
  /** Up to date with their target, each with a commit of its own; they all conflict in `x.ts`. */
  const own = (paths: string[], over: Partial<TaskMeetingsDeps> = {}, selected: string | null = null) => setup(paths, over, selected, { ahead: 1, behind: 0 });
  const met = (path = "x.ts"): Meeting => ({ kind: "conflicts", files: [{ path, kind: "text", passages: 1, toDecide: 1 }], toDecide: 1, autoScores: [] });

  it("ten tasks cost 45 simulations, one at a time; one commit costs nine more; a moved target none", async () => {
    const t = own(many(10));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.pairs()).toHaveLength(45);
    expect(t.most()).toBe(1);
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    t.at["/t3"] = "h2";
    t.touch("/t3");
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.pairs()).toHaveLength(54);
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    t.at.main = "m2";
    t.touch(...many(10));
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.pairs()).toHaveLength(54);
  });

  it("the targets first, then the selected task's pairs", async () => {
    const t = setup(["/a", "/b", "/c", "/d"], {}, "/d", { ahead: 1 });
    t.read.mockResolvedValue({ kind: "clean" });
    await vi.advanceTimersByTimeAsync(100);
    const order = t.read.mock.calls.map((c) => (c[2] === "m1" ? "target" : `${c[1]}${c[2]}`.includes("h/d") ? "selected" : "other"));
    expect(order).toEqual([...Array(4).fill("target"), ...Array(3).fill("selected"), ...Array(3).fill("other")]);
  });

  it("both tasks say it, with the same files, and lose it as soon as one has moved", async () => {
    const t = own(["/a", "/b"]);
    t.read.mockResolvedValue(met());
    await vi.advanceTimersByTimeAsync(100);
    const [a, b] = ["/a", "/b"].map((p) => t.api.encounters.value.get(p)!.tasks[0]!);
    expect([a!.path, a!.title, b!.path]).toEqual(["/b", "b", "/a"]);
    expect(a!.files).toBe(b!.files);
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    t.read.mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return { kind: "clean" };
    });
    t.at["/a"] = "h2";
    t.touch("/a");
    await vi.advanceTimersByTimeAsync(5);
    expect(t.api.encounters.value.size).toBe(0);
    await vi.advanceTimersByTimeAsync(100);
    expect(t.api.encounters.value.size).toBe(0);
  });

  it("an answer that arrives after a commit is not shown", async () => {
    const t = own(["/a", "/b"]);
    let answer = (_: Meeting) => {};
    t.read.mockImplementationOnce(() => new Promise<Meeting>((r) => (answer = r)));
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    t.at["/a"] = "h2";
    t.touch("/a");
    t.read.mockResolvedValue({ kind: "clean" });
    answer(met());
    await vi.advanceTimersByTimeAsync(100);
    expect(t.api.encounters.value.size).toBe(0);
  });

  it("a task whose target is not known is not compared; nor one removed", async () => {
    const t = own(["/a", "/b", "/c"]);
    t.read.mockResolvedValue(met());
    t.stats.value = new Map([...t.stats.value].map(([p, s]) => [p, p === "/c" ? stat({ target: null }) : s]));
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS + 100);
    expect([...t.api.encounters.value.keys()].sort()).toEqual(["/a", "/b"]);
    t.groups.value = [group("/r", task("/a"), task("/c"))];
    await flush();
    expect(t.api.encounters.value.size).toBe(0);
  });

  it("a failed pair is absent, and tried again after a minute", async () => {
    const t = own(["/a", "/b"]);
    t.read.mockResolvedValue({ kind: "failed", message: "x" });
    await vi.advanceTimersByTimeAsync(MEETING_MIN_AGE_MS);
    t.touch("/a");
    await vi.advanceTimersByTimeAsync(100);
    expect(t.pairs()).toHaveLength(1);
    expect(t.api.encounters.value.size).toBe(0);
    await vi.advanceTimersByTimeAsync(MEETING_RETRY_MS);
    t.read.mockResolvedValue(met());
    t.touch("/a");
    await vi.advanceTimersByTimeAsync(100);
    expect(t.api.encounters.value.size).toBe(2);
  });

  it("hidden, no pair is simulated", async () => {
    const doc = { hidden: true, addEventListener: () => {}, removeEventListener: () => {} };
    vi.stubGlobal("document", doc);
    const t = own(["/a", "/b"]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.read).not.toHaveBeenCalled();
    doc.hidden = false;
    t.touch("/a");
    await vi.advanceTimersByTimeAsync(5); // the targets are read, the pair is on its way
    doc.hidden = true;
    await vi.advanceTimersByTimeAsync(1000);
    expect(t.pairs().length).toBeLessThanOrEqual(1);
  });
});
