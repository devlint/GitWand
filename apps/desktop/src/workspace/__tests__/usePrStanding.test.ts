import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { ciRollup, createPrStanding, PR_IDLE_INTERVAL_MS, standingMark, type PrStanding } from "../usePrStanding";
import type { CICheck } from "../../utils/backend-pr";

const check = (conclusion: string, state = "COMPLETED"): CICheck => ({ name: "c", state, conclusion, detailsUrl: "" });
const OK = check("SUCCESS");
const RUNNING = check("", "IN_PROGRESS");
const PR = { number: 7, url: "https://github.com/o/r/pull/7", base: "main", head_ref_oid: "abc", merged_at: null, merge_commit_oid: null, is_draft: false };
const DETAIL = { headSha: "abc", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true };
const MERGE = { headSha: "abc", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true };
const flush = () => new Promise((r) => setTimeout(r, 0));

function setup(opts: {
  github?: boolean;
  branch?: string;
  branchFn?: () => string;
  branchPr?: (state: "open" | "merged" | "closed") => Promise<unknown>;
  checks?: () => Promise<CICheck[]>;
  detail?: () => Promise<unknown>;
  localHead?: () => string | null | undefined;
  published?: () => Promise<boolean | null>;
  shown?: boolean;
} = {}) {
  const shown = ref(opts.shown ?? true);
  let hidden = false;
  let clock = 1_000_000;
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const listeners = new Map<string, Set<() => void>>();
  const branchPr = vi.fn(async (_c: string, _b: string, state: "open" | "merged" | "closed") =>
    (opts.branchPr ? opts.branchPr(state) : state === "open" ? PR : null) as never);
  const checks = vi.fn(async () => (opts.checks ? opts.checks() : [OK]) as never);
  const detail = vi.fn(async () => (opts.detail ? opts.detail() : DETAIL) as never);
  const isGithub = vi.fn(async (_r: string) => opts.github ?? true);
  const events = {
    addEventListener: vi.fn((t: string, fn: () => void) => {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t)!.add(fn);
    }),
    removeEventListener: vi.fn((t: string, fn: () => void) => void listeners.get(t)?.delete(fn)),
  };
  const p = createPrStanding({
    repoPath: () => "/r",
    branch: opts.branchFn ?? (() => opts.branch ?? "task/a"),
    shown,
    isGithub: isGithub as never,
    branchPr: branchPr as never,
    checks: checks as never,
    localHead: opts.localHead ?? (() => "abc"),
    published: opts.published ?? (async () => true),
    detail: detail as never,
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn: () => { t.live = false; fn(); }, ms, live: true };
      timers.push(t);
      return () => { t.live = false; };
    },
    hidden: () => hidden,
    events: events as never,
  });
  const live = () => timers.filter((t) => t.live);
  return {
    p, shown, branchPr, checks, detail, isGithub, timers, live, listeners,
    setHidden: (h: boolean) => { hidden = h; },
    advance: (ms: number) => { clock += ms; },
    fire: (t: string) => listeners.get(t)?.forEach((f) => f()),
  };
}

describe("ciRollup", () => {
  it("[] is none", () => expect(ciRollup([])).toEqual({ kind: "none" }));
  it("one failure among seven successes is failing", () => {
    expect(ciRollup([check("FAILURE"), ...Array(7).fill(OK)])).toEqual({ kind: "failing", failing: 1, passing: 7, failed: [{ name: "c", conclusion: "FAILURE", url: "" }] });
  });
  it("a running check among passing ones is running", () => {
    expect(ciRollup([RUNNING, OK, OK])).toEqual({ kind: "running", running: 1, passing: 2 });
  });
  it("failing wins over running", () => {
    expect(ciRollup([RUNNING, check("FAILURE")]).kind).toBe("failing");
  });
  it("neutral and skipped checks only roll up to none", () => {
    expect(ciRollup([check("NEUTRAL"), check("SKIPPED")])).toEqual({ kind: "none" });
  });
  it("failing carries the failed checks sorted by name", () => {
    const lint: CICheck = { name: "lint", state: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://x/1" };
    const build: CICheck = { name: "build", state: "COMPLETED", conclusion: "TIMED_OUT", detailsUrl: "" };
    expect(ciRollup([lint, OK, build])).toEqual({
      kind: "failing",
      failing: 2,
      passing: 1,
      failed: [
        { name: "build", conclusion: "TIMED_OUT", url: "" },
        { name: "lint", conclusion: "FAILURE", url: "https://x/1" },
      ],
    });
  });
  it("all successes is passing", () => expect(ciRollup([OK, OK])).toEqual({ kind: "passing", passing: 2 }));
});

describe("usePrStanding", () => {
  it("shown with the head already known: one lookup, one open-PR call", async () => {
    const s = setup({ shown: false });
    s.shown.value = true; // the show-time read; the caller's localHead watch does not add one
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    expect(s.branchPr.mock.calls[0][2]).toBe("open");
  });

  it("not github: unavailable, no gh call", async () => {
    const s = setup({ github: false });
    await flush();
    expect(s.p.standing.value).toEqual({ kind: "unavailable" });
    expect(s.branchPr).not.toHaveBeenCalled();
  });

  it("open PR wins over merged", async () => {
    const s = setup();
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", number: 7, state: "open" });
    expect(s.branchPr).toHaveBeenCalledTimes(1);
  });

  it("merged when no open", async () => {
    const s = setup({ branchPr: async (st) => (st === "merged" ? { ...PR, merged_at: "x" } : null) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", state: "merged", url: PR.url });
    expect(s.branchPr.mock.calls.map((c) => c[2])).toEqual(["open", "merged"]);
    expect(s.detail).not.toHaveBeenCalled();
  });

  it("draft PR is \"draft\"", async () => {
    const s = setup({ branchPr: async (st) => (st === "open" ? { ...PR, is_draft: true } : null) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", state: "draft", base: "main", headOid: "abc" });
  });

  it("closed PR at local head is \"closed\"", async () => {
    const s = setup({ branchPr: async (st) => (st === "closed" ? PR : null) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", state: "closed", number: 7 });
    expect(s.branchPr.mock.calls.map((c) => c[2])).toEqual(["open", "merged", "closed"]);
    expect(s.detail).not.toHaveBeenCalled();
    expect(s.live().map((t) => t.ms)).toEqual([PR_IDLE_INTERVAL_MS]);
  });

  it("merged PR with newer local commits is none with previous", async () => {
    const s = setup({ localHead: () => "def", branchPr: async (st) => (st === "merged" ? PR : null) });
    await flush();
    expect(s.p.standing.value).toEqual({ kind: "none", previous: { number: 7, url: PR.url, state: "merged" } });
  });

  it("closed PR with newer local commits is none with previous", async () => {
    const s = setup({ localHead: () => "def", branchPr: async (st) => (st === "closed" ? PR : null) });
    await flush();
    expect(s.p.standing.value).toEqual({ kind: "none", previous: { number: 7, url: PR.url, state: "closed" } });
  });

  it("unknown local head takes a merged PR as the task's", async () => {
    const s = setup({ localHead: () => null, branchPr: async (st) => (st === "merged" ? PR : null) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", state: "merged" });
  });

  it("closed PR with an unknown local head is the task's (R1)", async () => {
    const s = setup({ localHead: () => null, branchPr: async (st) => (st === "closed" ? PR : null) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", state: "closed", number: 7 });
  });

  it("local head not read yet: stays loading and asks the forge nothing; read, it looks up", async () => {
    let head: string | null | undefined = undefined;
    const s = setup({ localHead: () => head, branchPr: async (st) => (st === "merged" ? { ...PR, head_ref_oid: "old" } : null) });
    await flush();
    expect(s.p.standing.value).toEqual({ kind: "loading" });
    expect(s.branchPr).not.toHaveBeenCalled();
    expect(s.isGithub).not.toHaveBeenCalled();
    // An old merged PR on a reused branch never shows as the task's while the head is unknown.
    head = "abc";
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ kind: "none", previous: { number: 7, state: "merged" } });
  });

  it("asks whether the repo is on GitHub once per repository", async () => {
    const s = setup();
    await flush();
    await s.p.refresh();
    await s.p.refresh();
    expect(s.isGithub).toHaveBeenCalledTimes(1);
  });

  it("a \"not GitHub\" answer is asked again (a transient remote-info failure reads as unknown)", async () => {
    const s = setup({ github: false });
    await flush();
    expect(s.p.standing.value).toEqual({ kind: "unavailable" });
    s.isGithub.mockResolvedValue(true);
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", number: 7 });
    await s.p.refresh();
    expect(s.isGithub).toHaveBeenCalledTimes(2);
  });

  it("a branch never pushed is not looked up among closed PRs", async () => {
    const s = setup({ published: async () => false, branchPr: async () => null });
    await flush();
    expect(s.branchPr.mock.calls.map((c) => c[2])).toEqual(["open", "merged"]);
    expect(s.p.standing.value).toEqual({ kind: "none", previous: null });
    const unknown = setup({ published: async () => null, branchPr: async () => null });
    await flush();
    expect(unknown.branchPr.mock.calls.map((c) => c[2])).toEqual(["open", "merged", "closed"]);
  });

  it("a new PR head drops the CI and merge facts read for the earlier one", async () => {
    let pr = PR;
    let fail = false;
    const s = setup({
      branchPr: async (st) => (st === "open" ? pr : null),
      checks: async () => { if (fail) throw new Error("x"); return [OK]; },
      detail: async () => { if (fail) throw new Error("x"); return DETAIL; },
    });
    await flush();
    expect(s.p.standing.value).toMatchObject({ headOid: "abc", ci: { kind: "passing" }, merge: MERGE });
    pr = { ...PR, head_ref_oid: "def" };
    fail = true;
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", headOid: "def", ci: null, merge: null });
  });

  it("a refresh overtaken by a newer read settles only once that read has answered", async () => {
    let pr = PR;
    const gates: Array<() => void> = [];
    const s = setup({
      branchPr: async (st) => {
        if (st !== "open") return null;
        const mine = pr;
        await new Promise<void>((r) => gates.push(r));
        return mine;
      },
    });
    await flush();
    gates.shift()!();
    await flush();
    pr = { ...PR, head_ref_oid: "def" };
    let settled = false;
    const first = s.p.refresh().then(() => (settled = true));
    await flush();
    s.fire("focus"); // a poll overtakes the action's refresh
    await flush();
    gates.shift()!(); // the first read answers: overtaken, it lands nothing
    await flush();
    expect(settled).toBe(false);
    gates.shift()!();
    await first;
    expect(s.p.standing.value).toMatchObject({ kind: "pr", headOid: "def" });
  });

  it("open PR reads merge facts", async () => {
    const s = setup();
    await flush();
    expect(s.detail).toHaveBeenCalledWith("/r", 7);
    expect(s.p.standing.value).toMatchObject({ kind: "pr", state: "open", merge: MERGE });
  });

  it("detail failure keeps last facts", async () => {
    let fail = false;
    const s = setup({ detail: async () => { if (fail) throw new Error("x"); return DETAIL; } });
    await flush();
    fail = true;
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", merge: MERGE });
  });

  it("detail failure on first read leaves merge null", async () => {
    const s = setup({ detail: async () => { throw new Error("x"); } });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", merge: null });
  });

  it("new local head re-looks up", async () => {
    let head = "abc";
    const s = setup({ localHead: () => head, branchPr: async (st) => (st === "merged" ? PR : null) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", state: "merged" });
    head = "def";
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ kind: "none", previous: { state: "merged" } });
  });

  it("none when neither", async () => {
    const s = setup({ branchPr: async () => null });
    await flush();
    expect(s.p.standing.value).toEqual({ kind: "none", previous: null });
    expect(s.checks).not.toHaveBeenCalled();
  });

  it("detached: none, no gh call", async () => {
    const s = setup({ branch: "" });
    await flush();
    expect(s.p.standing.value).toEqual({ kind: "none", previous: null });
    expect(s.branchPr).not.toHaveBeenCalled();
  });

  it("checks follow the PR: ci null until they answer", async () => {
    let release!: (c: CICheck[]) => void;
    const s = setup({ checks: () => new Promise<CICheck[]>((r) => (release = r)) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", ci: null });
    release([OK]);
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", ci: { kind: "passing", passing: 1 } });
  });

  it("gh error: unavailable; after an answer: kept", async () => {
    let fail = true;
    const s = setup({ branchPr: async (st) => { if (fail) throw new Error("gh"); return st === "open" ? PR : null; } });
    await flush();
    expect(s.p.standing.value).toEqual({ kind: "unavailable" });
    fail = false;
    await s.p.refresh();
    expect(s.p.standing.value.kind).toBe("pr");
    fail = true;
    await s.p.refresh();
    expect(s.p.standing.value.kind).toBe("pr");
  });

  it("a checks error with no answer before keeps the PR with ci null, marked unreadable (D2)", async () => {
    const s = setup({ checks: async () => { throw new Error("x"); } });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", ci: null, ciUnreadable: true });
  });

  it("not read yet is not unreadable: ci null without the mark while the checks read runs", async () => {
    let answer!: (c: CICheck[]) => void;
    const s = setup({ checks: () => new Promise<CICheck[]>((r) => (answer = r)) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ kind: "pr", ci: null });
    expect(s.p.standing.value).not.toHaveProperty("ciUnreadable");
    answer([OK]);
    await flush();
    expect(s.p.standing.value).toMatchObject({ ci: { kind: "passing" } });
  });

  it("a checks error after an answer for the same head keeps that answer, not unreadable", async () => {
    let fail = false;
    const s = setup({ checks: async () => { if (fail) throw new Error("x"); return [OK]; } });
    await flush();
    fail = true;
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ ci: { kind: "passing", passing: 1 } });
    expect(s.p.standing.value).not.toHaveProperty("ciUnreadable");
  });

  it("unreadable stays through the next failed read and goes with the first answer", async () => {
    let fail = true;
    const s = setup({ checks: async () => { if (fail) throw new Error("x"); return [RUNNING]; } });
    await flush();
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ ci: null, ciUnreadable: true });
    fail = false;
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ ci: { kind: "running" } });
    expect(s.p.standing.value).not.toHaveProperty("ciUnreadable");
  });

  it("a new head whose checks read fails is unreadable (the old head's answer is not kept)", async () => {
    let head = "abc";
    let fail = false;
    const s = setup({
      branchPr: async (st) => (st === "open" ? { ...PR, head_ref_oid: head } : null),
      localHead: () => head,
      checks: async () => { if (fail) throw new Error("x"); return [OK]; },
      detail: async () => ({ ...DETAIL, headSha: head }),
    });
    await flush();
    head = "def";
    fail = true;
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ headOid: "def", ci: null, ciUnreadable: true });
  });

  it("polls every 15 s while a check runs, 60 s after 10 min, 60 s when idle", async () => {
    const s = setup({ checks: async () => [RUNNING] });
    await flush();
    expect(s.live().map((t) => t.ms)).toEqual([15_000]);
    s.advance(10 * 60_000);
    await s.p.refresh();
    expect(s.live().map((t) => t.ms)).toEqual([60_000]);

    const idle = setup();
    await flush();
    expect(idle.live().map((t) => t.ms)).toEqual([PR_IDLE_INTERVAL_MS]);
  });

  it("expectChecks: checks read at the live interval for 2 minutes even with none, then idle again (D1)", async () => {
    const s = setup({ checks: async () => [] });
    await flush();
    expect(s.live().map((t) => t.ms)).toEqual([PR_IDLE_INTERVAL_MS]);
    s.p.expectChecks();
    // The pending idle timer is replaced at once.
    expect(s.live().map((t) => t.ms)).toEqual([15_000]);
    await s.p.refresh();
    expect(s.live().map((t) => t.ms)).toEqual([15_000]);
    s.advance(2 * 60_000);
    await s.p.refresh();
    expect(s.live().map((t) => t.ms)).toEqual([PR_IDLE_INTERVAL_MS]);
  });

  it("checks starting (m6): a none read within 20 s of expectChecks is marked, the window's end is read on time, then none is plain", async () => {
    const s = setup({ checks: async () => [] });
    await flush();
    expect(s.p.standing.value).not.toHaveProperty("checksStarting");
    s.p.expectChecks();
    expect(s.p.checksStarting()).toBe(true);
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ ci: { kind: "none" }, checksStarting: true });
    expect(s.live().map((t) => t.ms)).toEqual([15_000]);
    s.advance(15_000);
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ checksStarting: true });
    // The next read lands when the 20 s are over, not 15 s later.
    expect(s.live().map((t) => t.ms)).toEqual([5_000]);
    s.advance(5_000);
    expect(s.p.checksStarting()).toBe(false);
    s.live()[0].fn();
    await flush();
    expect(s.p.standing.value).not.toHaveProperty("checksStarting");
    expect(s.live().map((t) => t.ms)).toEqual([15_000]);
  });

  it("checks that answer within the window are not starting", async () => {
    const s = setup();
    await flush();
    s.p.expectChecks();
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ ci: { kind: "passing" } });
    expect(s.p.standing.value).not.toHaveProperty("checksStarting");
  });

  it("GitHub's UNKNOWN merge state is read again at the live pace (m1)", async () => {
    const s = setup({ detail: async () => ({ ...DETAIL, mergeStateStatus: "UNKNOWN" }) });
    await flush();
    expect(s.live().map((t) => t.ms)).toEqual([15_000]);
    const lower = setup({ detail: async () => ({ ...DETAIL, mergeable: "unknown" }) });
    await flush();
    expect(lower.live().map((t) => t.ms)).toEqual([15_000]);
  });

  it("another branch resets the fast windows (m7)", async () => {
    let branch = "task/a";
    const s = setup({ checks: async () => [], branchFn: () => branch });
    await flush();
    s.p.expectChecks();
    await s.p.refresh();
    expect(s.p.standing.value).toMatchObject({ checksStarting: true });
    branch = "task/b";
    await s.p.refresh();
    expect(s.p.checksStarting()).toBe(false);
    expect(s.p.standing.value).not.toHaveProperty("checksStarting");
    expect(s.live().map((t) => t.ms)).toEqual([PR_IDLE_INTERVAL_MS]);
  });

  it("expectChecks while hidden or not shown sets no timer; shown within the window, it reads at the live interval", async () => {
    const s = setup({ checks: async () => [], shown: false });
    await flush();
    s.p.expectChecks();
    expect(s.live()).toHaveLength(0);
    s.shown.value = true;
    await flush();
    expect(s.live().map((t) => t.ms)).toEqual([15_000]);
    s.setHidden(true);
    s.p.expectChecks();
    expect(s.live()).toHaveLength(1);
  });

  it("expectChecks after stop does nothing", async () => {
    const s = setup({ checks: async () => [] });
    await flush();
    s.p.stop();
    s.p.expectChecks();
    expect(s.live()).toHaveLength(0);
  });

  it("the running clock restarts once checks stop running", async () => {
    let c: CICheck[] = [RUNNING];
    const s = setup({ checks: async () => c });
    await flush();
    s.advance(11 * 60_000);
    c = [OK];
    await s.p.refresh();
    c = [RUNNING];
    await s.p.refresh();
    expect(s.live().map((t) => t.ms)).toEqual([15_000]);
  });

  it("a tick refreshes and schedules the next", async () => {
    const s = setup();
    await flush();
    s.live()[0].fn();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(2);
    expect(s.live()).toHaveLength(1);
  });

  it("no tick while not shown or while the document is hidden; shown again refreshes once", async () => {
    const s = setup({ shown: false });
    await flush();
    expect(s.branchPr).not.toHaveBeenCalled();
    expect(s.live()).toHaveLength(0);
    s.shown.value = true;
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    s.shown.value = false;
    await flush();
    expect(s.live()).toHaveLength(0);
    s.setHidden(true);
    s.shown.value = true;
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    s.setHidden(false);
    s.fire("visibilitychange");
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(2);
  });

  it("focus refreshes only when shown", async () => {
    const s = setup({ shown: false });
    s.fire("focus");
    await flush();
    expect(s.branchPr).not.toHaveBeenCalled();
    s.shown.value = true;
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    s.fire("focus");
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(2);
  });

  it("shown and visible at creation: refreshes by itself, once", async () => {
    const s = setup();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    expect(s.p.standing.value.kind).toBe("pr");
  });

  it("a timer firing while the document is hidden makes no call; visible again, one refresh", async () => {
    const s = setup();
    await flush();
    s.setHidden(true);
    s.live()[0].fn();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    s.setHidden(false);
    s.fire("visibilitychange");
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(2);
  });

  it("a merged PR is final: no further poll, but focus still refreshes", async () => {
    const s = setup({ branchPr: async (st) => (st === "merged" ? { ...PR, merged_at: "x" } : null) });
    await flush();
    expect(s.p.standing.value).toMatchObject({ state: "merged" });
    expect(s.live()).toHaveLength(0);
    s.fire("focus");
    await flush();
    expect(s.branchPr.mock.calls.length).toBe(4);
    expect(s.live()).toHaveLength(0);
  });

  it("stop cancels the timer and listeners", async () => {
    const s = setup();
    await flush();
    s.p.stop();
    expect(s.live()).toHaveLength(0);
    expect(s.listeners.get("focus")?.size).toBe(0);
    expect(s.listeners.get("visibilitychange")?.size).toBe(0);
    s.shown.value = false;
    s.shown.value = true;
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
  });
});

describe("standingMark", () => {
  const open = (over: object = {}): PrStanding =>
    ({ kind: "pr", number: 7, url: "u", base: "main", headOid: "abc", state: "open", ci: { kind: "running", running: 2, passing: 0 }, merge: null, ...over }) as PrStanding;

  it("moves with the PR, its state and the kind of its checks, not with their count", () => {
    expect(standingMark(open({ ci: { kind: "running", running: 1, passing: 1 } }))).toBe(standingMark(open()));
    const marks = [standingMark({ kind: "none", previous: null }), ...[{}, { number: 8 }, { state: "draft" }, { state: "merged" }, { ci: { kind: "passing", passing: 2 } }].map((o) => standingMark(open(o)))];
    expect(new Set(marks).size).toBe(marks.length);
  });

  it("unknown says nothing; a merged PR needs no checks", () => {
    expect(standingMark({ kind: "loading" })).toBeNull();
    expect(standingMark({ kind: "unavailable" })).toBeNull();
    expect(standingMark(open({ ci: null }))).toBeNull();
    expect(standingMark(open({ state: "merged", ci: null }))).toBe("7 merged");
  });
});
