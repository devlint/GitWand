import { describe, it, expect } from "vitest";
import { computed } from "vue";
import { BOT_STORE_KEY, createBotStore, localDay } from "../botStore";

function memStore(init?: string) {
  const m = new Map<string, string>();
  if (init !== undefined) m.set(BOT_STORE_KEY, init);
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}
const E = { level: "write" as const, botHash: "a".repeat(64), actionId: "fix-ci", trigger: "ci-failed" as const, name: "Fix CI" };
const PR = "https://github.com/o/r/pull/7";
const clock = (t: number) => { const c = { t, now: () => c.t }; return c; };

describe("botStore", () => {
  it("is off by default", () => {
    const s = createBotStore({ store: memStore(), now: () => 1 });
    expect(s.enabled("/r", "a.md")).toBeNull();
    expect(s.anyEnabled()).toBe(false);
    expect(s.enabledIn("/r").size).toBe(0);
  });

  it("enable round-trips without `at`, then disable", () => {
    const s = createBotStore({ store: memStore(), now: () => 5 });
    s.enable("/r", "a.md", E);
    expect(s.enabled("/r", "a.md")).toEqual({ ...E, at: 5 });
    expect(s.anyEnabled()).toBe(true);
    expect([...s.enabledIn("/r").keys()]).toEqual(["a.md"]);
    s.disable("/r", "a.md");
    expect(s.enabled("/r", "a.md")).toBeNull();
    expect(s.anyEnabled()).toBe(false);
  });

  it("persists enabled Bots, counts and handled heads across stores", () => {
    const st = memStore();
    const a = createBotStore({ store: st, now: () => 10 });
    a.enable("/r", "a.md", E);
    a.countRun("/r", "a.md");
    a.noteLimit("/r", "a.md");
    a.markHandled("/r", "a.md", PR, "abc", "started");
    const b = createBotStore({ store: st, now: () => 10 });
    expect(b.enabled("/r", "a.md")?.actionId).toBe("fix-ci");
    expect(b.runsToday("/r", "a.md")).toBe(1);
    expect(b.limitNoticedToday("/r", "a.md")).toBe(true);
    expect(b.handledHead("/r", "a.md", PR)).toBe("abc");
    expect(b.handledHead("/r", "a.md", "other")).toBeNull();
  });

  it("counts by local calendar day", () => {
    const c = clock(new Date(2026, 11, 21, 23, 59).getTime());
    const s = createBotStore({ store: memStore(), now: c.now });
    for (let i = 0; i < 3; i++) s.countRun("/r", "a.md");
    s.noteLimit("/r", "a.md");
    expect(s.runsToday("/r", "a.md")).toBe(3);
    expect(s.limitNoticedToday("/r", "a.md")).toBe(true);
    c.t = new Date(2026, 11, 22, 0, 1).getTime();
    expect(s.runsToday("/r", "a.md")).toBe(0);
    expect(s.limitNoticedToday("/r", "a.md")).toBe(false);
    s.countRun("/r", "a.md");
    expect(s.runsToday("/r", "a.md")).toBe(1);
  });

  it("localDay formats the local day", () => {
    expect(localDay(new Date(2026, 11, 21, 23, 59).getTime())).toBe("2026-12-21");
    expect(localDay(new Date(2026, 0, 5, 0, 0).getTime())).toBe("2026-01-05");
  });

  it("turning a Bot on again forgets the heads it skipped or waits on, never the ones it started", () => {
    const st = memStore();
    const s = createBotStore({ store: st, now: () => 1 });
    s.enable("/r", "a.md", E);
    s.markHandled("/r", "a.md", "pr-started", "h1", "started");
    s.markHandled("/r", "a.md", "pr-skipped", "h2", "skipped");
    s.markWaiting("/r", "a.md", "pr-waiting", "h3");
    s.markHandled("/r", "b.md", "pr-skipped", "h2", "skipped");
    expect(s.handledHead("/r", "a.md", "pr-skipped")).toBe("h2");
    // A head waiting on the worktree is not decided: not handled, only noticed.
    expect(s.handledHead("/r", "a.md", "pr-waiting")).toBeNull();
    expect(s.waitingHead("/r", "a.md", "pr-waiting")).toBe("h3");
    expect(s.waitingHead("/r", "a.md", "pr-skipped")).toBeNull();
    s.disable("/r", "a.md");
    // Off: nothing forgotten yet.
    expect(s.handledHead("/r", "a.md", "pr-skipped")).toBe("h2");
    s.enable("/r", "a.md", E);
    expect(s.handledHead("/r", "a.md", "pr-started")).toBe("h1");
    expect(s.handledHead("/r", "a.md", "pr-skipped")).toBeNull();
    expect(s.waitingHead("/r", "a.md", "pr-waiting")).toBeNull();
    // Another Bot's skips stay.
    expect(s.handledHead("/r", "b.md", "pr-skipped")).toBe("h2");
    // And so after a reload.
    const t = createBotStore({ store: st, now: () => 2 });
    expect(t.handledHead("/r", "a.md", "pr-started")).toBe("h1");
    expect(t.handledHead("/r", "a.md", "pr-skipped")).toBeNull();
  });

  it("loads the outcome of a handled head; an entry with no or an unknown outcome reads as started", () => {
    const raw = JSON.stringify({ v: 1, repos: { "/r": { at: 1, bots: { "a.md": { enabled: null, day: null, count: 0, limitDay: null, handled: {
      old: { head: "h0", at: 1 },
      odd: { head: "h1", at: 1, outcome: "maybe" },
      skip: { head: "h2", at: 1, outcome: "skip" },
    }, waiting: {
      wait: { head: "h3", at: 1 },
      bad: { head: 3, at: 1 },
    } } } } } });
    const s = createBotStore({ store: memStore(raw), now: () => 5 });
    expect(s.handledHead("/r", "a.md", "old")).toBe("h0");
    expect(s.handledHead("/r", "a.md", "odd")).toBe("h1");
    expect(s.handledHead("/r", "a.md", "skip")).toBe("h2");
    expect(s.waitingHead("/r", "a.md", "wait")).toBe("h3");
    expect(s.waitingHead("/r", "a.md", "bad")).toBeNull();
    s.enable("/r", "a.md", E);
    expect(s.handledHead("/r", "a.md", "old")).toBe("h0");
    expect(s.handledHead("/r", "a.md", "odd")).toBe("h1");
    expect(s.handledHead("/r", "a.md", "skip")).toBeNull();
    expect(s.waitingHead("/r", "a.md", "wait")).toBeNull();
  });

  it("a waiting head has its own slot: the started head of the same PR stays handled", () => {
    const s = createBotStore({ store: memStore(), now: () => 1 });
    s.markHandled("/r", "a.md", PR, "A", "started");
    s.markWaiting("/r", "a.md", PR, "B");
    expect(s.handledHead("/r", "a.md", PR)).toBe("A");
    expect(s.waitingHead("/r", "a.md", PR)).toBe("B");
    // Decided: the wait for that PR is over.
    s.markHandled("/r", "a.md", PR, "B", "skipped");
    expect(s.waitingHead("/r", "a.md", PR)).toBeNull();
    expect(s.handledHead("/r", "a.md", PR)).toBe("B");
  });

  it("keeps the newest 100 waiting PRs per Bot", () => {
    const c = clock(0);
    const s = createBotStore({ store: memStore(), now: c.now });
    for (let i = 0; i < 101; i++) { c.t = i + 1; s.markWaiting("/r", "a.md", `pr${i}`, `h${i}`); }
    expect(s.waitingHead("/r", "a.md", "pr0")).toBeNull();
    expect(s.waitingHead("/r", "a.md", "pr100")).toBe("h100");
  });

  it("keeps the newest 100 handled PRs per Bot", () => {
    const c = clock(1);
    const s = createBotStore({ store: memStore(), now: c.now });
    for (let i = 0; i < 101; i++) { c.t = i + 1; s.markHandled("/r", "a.md", `pr${i}`, `h${i}`, "started"); }
    expect(s.handledHead("/r", "a.md", "pr0")).toBeNull();
    expect(s.handledHead("/r", "a.md", "pr1")).toBe("h1");
    expect(s.handledHead("/r", "a.md", "pr100")).toBe("h100");
  });

  it("re-marking a PR refreshes it", () => {
    const c = clock(1);
    const s = createBotStore({ store: memStore(), now: c.now });
    for (let i = 0; i < 100; i++) { c.t = i + 1; s.markHandled("/r", "a.md", `pr${i}`, "x", "started"); }
    c.t = 500; s.markHandled("/r", "a.md", "pr0", "y", "started");
    c.t = 501; s.markHandled("/r", "a.md", "new", "z", "started");
    expect(s.handledHead("/r", "a.md", "pr0")).toBe("y");
    expect(s.handledHead("/r", "a.md", "pr1")).toBeNull();
  });

  it("drops the oldest of 201 repositories", () => {
    const c = clock(1);
    const s = createBotStore({ store: memStore(), now: c.now });
    for (let i = 0; i < 201; i++) { c.t = i + 1; s.enable(`/r${i}`, "a.md", E); }
    expect(s.enabled("/r0", "a.md")).toBeNull();
    expect(s.enabled("/r1", "a.md")).not.toBeNull();
    expect(s.enabled("/r200", "a.md")).not.toBeNull();
  });

  it("reads corrupt or foreign values as empty", () => {
    for (const raw of ["{nope", JSON.stringify({ v: 2, repos: {} })]) {
      const s = createBotStore({ store: memStore(raw), now: () => 1 });
      expect(s.anyEnabled()).toBe(false);
      expect(s.runsToday("/r", "a.md")).toBe(0);
    }
  });

  it("keeps state in memory when the store throws", () => {
    const bad = { getItem: () => { throw new Error("x"); }, setItem: () => { throw new Error("x"); } };
    const s = createBotStore({ store: bad, now: () => 1 });
    s.enable("/r", "a.md", E);
    s.countRun("/r", "a.md");
    expect(s.enabled("/r", "a.md")?.name).toBe("Fix CI");
    expect(s.runsToday("/r", "a.md")).toBe(1);
  });

  it("bumps version on each write", () => {
    const s = createBotStore({ store: memStore(), now: () => 1 });
    const v0 = s.version.value;
    s.enable("/r", "a.md", E);
    const v1 = s.version.value;
    s.countRun("/r", "a.md");
    s.disable("/r", "a.md");
    expect(v1).toBeGreaterThan(v0);
    expect(s.version.value).toBeGreaterThan(v1 + 1);
  });

  it("loads a wrong-shaped enabled entry as not enabled", () => {
    const good = { ...E, at: 1 };
    const bads: Record<string, unknown>[] = [
      { ...good, level: "admin" },
      { ...good, trigger: "review-comment" },
      { ...good, botHash: "" },
      { ...good, botHash: "XYZ" },
      { ...good, botHash: undefined },
      { ...good, actionId: "" },
      { ...good, actionId: undefined },
      { ...good, name: "" },
      { ...good, name: 5 },
      { ...good, at: "x" },
    ];
    for (const bad of bads) {
      const raw = JSON.stringify({ v: 1, repos: { "/r": { at: 1, bots: { "a.md": { enabled: bad, day: null, count: 0, limitDay: null, handled: {} } } } } });
      const s = createBotStore({ store: memStore(raw), now: () => 1 });
      expect(s.enabled("/r", "a.md"), JSON.stringify(bad)).toBeNull();
      expect(s.anyEnabled()).toBe(false);
    }
    const ok = JSON.stringify({ v: 1, repos: { "/r": { at: 1, bots: { "a.md": { enabled: good, day: null, count: 0, limitDay: null, handled: {} } } } } });
    expect(createBotStore({ store: memStore(ok), now: () => 1 }).enabled("/r", "a.md")).toEqual(good);
  });

  it("applies the caps to loaded values", () => {
    const handled: Record<string, { head: string; at: number }> = {};
    for (let i = 0; i < 150; i++) handled[`pr${i}`] = { head: "h", at: i };
    const bots: Record<string, unknown> = {};
    for (let i = 0; i < 250; i++) bots[`b${i}.md`] = { enabled: null, day: null, count: 0, limitDay: null, handled: i === 0 ? handled : {} };
    const repos: Record<string, unknown> = {};
    for (let i = 0; i < 250; i++) repos[`/r${i}`] = { at: i, bots: i === 249 ? bots : {} };
    const en = { ...E, at: 1 };
    (repos["/r0"] as { bots: Record<string, unknown> }).bots["a.md"] = { enabled: en, day: null, count: 0, limitDay: null, handled: {} };
    bots["b1.md"] = { enabled: en, day: null, count: 0, limitDay: null, handled: {} };
    const s = createBotStore({ store: memStore(JSON.stringify({ v: 1, repos })), now: () => 1 });
    expect(s.handledHead("/r249", "b0.md", "pr49")).toBeNull();
    expect(s.handledHead("/r249", "b0.md", "pr50")).toBe("h");
    expect(s.handledHead("/r249", "b200.md", "x")).toBeNull();
    expect(s.enabled("/r0", "a.md")).toBeNull();
    expect(s.enabled("/r249", "b1.md")).not.toBeNull();
  });

  it("never evicts the handled key just written, even with equal times", () => {
    const s = createBotStore({ store: memStore(), now: () => 7 });
    for (let i = 0; i < 100; i++) s.markHandled("/r", "a.md", `pr${i}`, "x", "started");
    s.markHandled("/r", "a.md", "fresh", "y", "started");
    expect(s.handledHead("/r", "a.md", "fresh")).toBe("y");
  });

  it("makes every reader reactive to writes", () => {
    const s = createBotStore({ store: memStore(), now: () => 1 });
    const view = computed(() => [
      s.enabled("/r", "a.md")?.name ?? null,
      s.anyEnabled(),
      s.runsToday("/r", "a.md"),
      s.limitNoticedToday("/r", "a.md"),
      s.handledHead("/r", "a.md", PR),
    ]);
    expect(view.value).toEqual([null, false, 0, false, null]);
    s.enable("/r", "a.md", E);
    s.countRun("/r", "a.md");
    s.noteLimit("/r", "a.md");
    s.markHandled("/r", "a.md", PR, "abc", "started");
    expect(view.value).toEqual(["Fix CI", true, 1, true, "abc"]);
  });

  it("keeps the count when the stored day is later than today", () => {
    const c = clock(new Date(2026, 11, 22, 12, 0).getTime());
    const s = createBotStore({ store: memStore(), now: c.now });
    s.countRun("/r", "a.md");
    s.noteLimit("/r", "a.md");
    c.t = new Date(2026, 11, 21, 12, 0).getTime();
    expect(s.runsToday("/r", "a.md")).toBe(1);
    expect(s.limitNoticedToday("/r", "a.md")).toBe(true);
    s.countRun("/r", "a.md");
    expect(s.runsToday("/r", "a.md")).toBe(2);
  });

  it("returns copies, not the stored objects", () => {
    const s = createBotStore({ store: memStore(), now: () => 1 });
    s.enable("/r", "a.md", E);
    const e = s.enabled("/r", "a.md")!;
    e.level = "read";
    s.enabledIn("/r").get("a.md")!.name = "hacked";
    expect(s.enabled("/r", "a.md")).toMatchObject({ level: "write", name: "Fix CI" });
  });

  it("treats a corrupt or impossible stored day as absent", () => {
    for (const day of ["zzz", "9999-99-99", "2026-02-30", "2026-1-1", 5]) {
      const raw = JSON.stringify({ v: 1, repos: { "/r": { at: 1, bots: { "a.md": { enabled: null, day, count: 3, limitDay: day, handled: {} } } } } });
      const s = createBotStore({ store: memStore(raw), now: () => new Date(2026, 11, 21, 12).getTime() });
      expect(s.runsToday("/r", "a.md"), String(day)).toBe(0);
      expect(s.limitNoticedToday("/r", "a.md")).toBe(false);
    }
  });

  it("allows a stored day one day ahead, not thirty", () => {
    const mk = (day: string) => JSON.stringify({ v: 1, repos: { "/r": { at: 1, bots: { "a.md": { enabled: null, day, count: 3, limitDay: day, handled: {} } } } } });
    const now = () => new Date(2026, 11, 21, 12).getTime();
    const near = createBotStore({ store: memStore(mk("2026-12-22")), now });
    expect(near.runsToday("/r", "a.md")).toBe(3);
    expect(near.limitNoticedToday("/r", "a.md")).toBe(true);
    const far = createBotStore({ store: memStore(mk("2027-01-20")), now });
    expect(far.runsToday("/r", "a.md")).toBe(0);
    expect(far.limitNoticedToday("/r", "a.md")).toBe(false);
    far.countRun("/r", "a.md");
    expect(far.runsToday("/r", "a.md")).toBe(1);
  });
});
