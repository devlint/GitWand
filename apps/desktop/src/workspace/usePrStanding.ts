/**
 * usePrStanding.ts: the task branch's PR and its CI rollup, read-only (the
 * Integration mode's steps 2 and 3). GitHub only, polled only while the mode is
 * shown and the document visible. Not shared with the merged-PR hint, which
 * polls `merged` every 10 minutes for every task; this one serves the shown
 * task alone. Created shown and visible, it refreshes by itself at once: callers
 * must NOT call `refresh()` at mount. After that it refreshes on show, on
 * visibility and focus, and on its own timer (none once the PR is merged).
 * `expectChecks()` after an action that starts CI: GitHub registers the checks
 * a few seconds later, so the live interval holds for a while with none read.
 */
import { shallowRef, watch, type Ref, type ShallowRef } from "vue";
import type { ghBranchPr, ghPrChecks, ghPrDetail, CICheck } from "../utils/backend-pr";
import { isCheckFailing, isCheckPending } from "../utils/ciChecks";

// Re-declared from composables/usePrPanel.ts (CHECKS_LIVE_*): that module drags
// the whole PR panel into the workspace chunk. Keep them in step with it.
const CHECKS_LIVE_INTERVAL_MS = 15_000;
const CHECKS_LIVE_SLOW_AFTER_MS = 10 * 60_000;
const CHECKS_LIVE_SLOW_INTERVAL_MS = 60_000;

export const PR_IDLE_INTERVAL_MS = 60_000;
/** After an action that starts CI (open, ready, push): how long the checks are read at the live interval, none showing. */
export const EXPECT_CHECKS_MS = 2 * 60_000;
/** After such an action: how long a read of no checks holds Merge (`checksStarting`), GitHub not having registered them yet. */
export const CHECKS_STARTING_MS = 20_000;

export interface FailedCheck {
  name: string;
  conclusion: string;
  url: string;
}

export type CiRollup =
  | { kind: "none" }
  | { kind: "failing"; failing: number; passing: number; failed: readonly FailedCheck[] }
  | { kind: "running"; running: number; passing: number }
  | { kind: "passing"; passing: number };

/** Failing first, then pending, then passing. Neutral or skipped checks count for
 *  nothing: when none fails, runs or passes, the rollup is `none`. */
export function ciRollup(checks: readonly CICheck[]): CiRollup {
  if (checks.length === 0) return { kind: "none" };
  let failing = 0;
  let running = 0;
  let passing = 0;
  const failed: FailedCheck[] = [];
  for (const c of checks) {
    if (isCheckFailing(c)) {
      failing++;
      failed.push({ name: c.name, conclusion: c.conclusion || c.state, url: c.detailsUrl });
    } else if (isCheckPending(c)) running++;
    else if ((c.conclusion || c.state || "").toUpperCase() === "SUCCESS") passing++;
  }
  if (failing + running + passing === 0) return { kind: "none" };
  if (failing > 0) {
    failed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { kind: "failing", failing, passing, failed };
  }
  if (running > 0) return { kind: "running", running, passing };
  return { kind: "passing", passing };
}

export interface MergeFacts {
  headSha: string;
  mergeable: string;
  mergeStateStatus: string;
  canMerge: boolean | null;
}

export type PrStanding =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "none"; previous: { number: number; url: string; state: "merged" | "closed" } | null }
  | {
      kind: "pr";
      number: number;
      url: string;
      base: string;
      headOid: string;
      state: "open" | "draft" | "closed" | "merged";
      ci: CiRollup | null;
      /** Set (with `ci` null) when the latest checks read failed and no answer for this head was kept. */
      ciUnreadable?: true;
      /** Set (with `ci` none) when read within `CHECKS_STARTING_MS` of `expectChecks()`. */
      checksStarting?: true;
      merge: MergeFacts | null;
    };

/**
 * What a sidebar row would say differently: the PR, where it is, how its checks
 * stand. Null while unknown (being read, or checks not read yet).
 */
export function standingMark(s: PrStanding): string | null {
  if (s.kind === "none") return "none";
  if (s.kind !== "pr") return null;
  if (s.state === "merged" || s.state === "closed") return `${s.number} ${s.state}`;
  return s.ci && `${s.number} ${s.state} ${s.ci.kind}`;
}

export function createPrStanding(deps: {
  repoPath(): string;
  branch(): string;
  shown: Readonly<Ref<boolean>>;
  /** The repository's folder may not be used: nothing is read, the standing stays, and it is read again at once when this ends. Reactive. */
  blocked?(): boolean;
  isGithub(repoPath: string): Promise<boolean>;
  branchPr: typeof ghBranchPr;
  checks: typeof ghPrChecks;
  /**
   * The task's HEAD oid; null when unknown (unborn, detached: a merged / closed PR is then
   * taken as the task's); undefined while not read yet (nothing is looked up: an old merged
   * PR on a reused branch must not show as the task's meanwhile). The caller refreshes once
   * it is read.
   */
  localHead(): string | null | undefined;
  /** The branch has ever been pushed (`branchPublished`); null when unknown. Asked only before the closed lookup. */
  published(): Promise<boolean | null>;
  detail: typeof ghPrDetail;
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
  hidden(): boolean;
  events: Pick<Window, "addEventListener" | "removeEventListener">;
}): {
  standing: ShallowRef<PrStanding>;
  refresh(): Promise<void>;
  expectChecks(): void;
  /** Within `CHECKS_STARTING_MS` of the last `expectChecks()`. */
  checksStarting(): boolean;
  stop(): void;
} {
  const standing = shallowRef<PrStanding>({ kind: "loading" });
  let answered = false;
  let cancelTimer: (() => void) | null = null;
  let runningSince: number | null = null;
  /** Until when checks are expected (`expectChecks`): the live interval even with none read. */
  let expectUntil = 0;
  /** Until when a read of no checks is marked `checksStarting`. */
  let startingUntil = 0;
  let generation = 0;
  let stopped = false;
  let key = "";
  /** The latest read: a refresh it overtook settles with it. */
  let inflight: Promise<void> = Promise.resolve();
  /**
   * Repositories known to be on GitHub, for the standing's life. Only a "yes" is kept: a
   * "no" may be a transient failure (the dev-server reads a failed remote read as provider
   * "unknown"), so it is asked again on the next read.
   */
  const github = new Set<string>();

  const blocked = () => deps.blocked?.() ?? false;
  const active = () => !stopped && deps.shown.value && !blocked() && !deps.hidden();

  function clearTimer() {
    cancelTimer?.();
    cancelTimer = null;
  }

  function schedule(ci: CiRollup | null) {
    clearTimer();
    if (!active()) return;
    if (standing.value.kind === "pr" && standing.value.state === "merged") return; // final
    let ms = PR_IDLE_INTERVAL_MS;
    const s = standing.value;
    // GitHub's UNKNOWN (mergeability being computed) is transient: read it again at the live pace.
    const mergeUnknown =
      s.kind === "pr" &&
      s.merge !== null &&
      (!s.merge.headSha || s.merge.headSha === s.headOid) &&
      (s.merge.mergeStateStatus.toUpperCase() === "UNKNOWN" || s.merge.mergeable.toUpperCase() === "UNKNOWN");
    if (ci?.kind === "running" || mergeUnknown) {
      runningSince ??= deps.now();
      ms = deps.now() - runningSince >= CHECKS_LIVE_SLOW_AFTER_MS ? CHECKS_LIVE_SLOW_INTERVAL_MS : CHECKS_LIVE_INTERVAL_MS;
    } else {
      runningSince = null;
      if (deps.now() < expectUntil) ms = CHECKS_LIVE_INTERVAL_MS;
    }
    // The checks-starting window's end is read on time: the display moves on by itself.
    const left = startingUntil - deps.now();
    if (left > 0) ms = Math.min(ms, left);
    cancelTimer = deps.setTimer(() => {
      cancelTimer = null;
      if (active()) void refresh();
    }, ms);
  }

  async function isGithub(repoPath: string): Promise<boolean> {
    if (github.has(repoPath)) return true;
    const on = await deps.isGithub(repoPath);
    if (on) github.add(repoPath);
    return on;
  }

  async function lookup(repoPath: string, branch: string, head: string | null): Promise<PrStanding> {
    if (!(await isGithub(repoPath))) return { kind: "unavailable" };
    if (!branch) return { kind: "none", previous: null };
    const open = await deps.branchPr(repoPath, branch, "open");
    let pr = open;
    let state: "open" | "draft" | "closed" | "merged" = open?.is_draft ? "draft" : "open";
    if (!pr) {
      pr = await deps.branchPr(repoPath, branch, "merged");
      state = "merged";
    }
    // A branch never pushed has no closed PR to find (an unpublished branch cannot head one).
    if (!pr && (await deps.published()) !== false) {
      pr = await deps.branchPr(repoPath, branch, "closed");
      state = "closed";
    }
    if (!pr) return { kind: "none", previous: null };
    if (state === "merged" || state === "closed") {
      // An old PR on a branch the task has since moved past is not the task's.
      if (head !== null && pr.head_ref_oid !== head) {
        return { kind: "none", previous: { number: pr.number, url: pr.url, state } };
      }
    }
    return { kind: "pr", number: pr.number, url: pr.url, base: pr.base, headOid: pr.head_ref_oid, state, ci: null, merge: null };
  }

  /**
   * Read again. Resolves once the standing holds a read started after the call: when a newer
   * read overtakes this one (a poll, a focus), it waits for that one too, so a caller keying a
   * sentence to the standing after it never keys it to a state about to be replaced.
   */
  async function refresh(): Promise<void> {
    let p = read();
    inflight = p;
    await p;
    while (inflight !== p) {
      p = inflight;
      await p;
    }
  }

  async function read(): Promise<void> {
    if (stopped || blocked()) return;
    const head = deps.localHead();
    const mine = ++generation;
    const repoPath = deps.repoPath();
    const branch = deps.branch();
    // Every refresh looks up afresh (so a new local head is read); only another repo or branch resets to loading.
    if (`${repoPath}\n${branch}` !== key) {
      // Another task's branch: the fast windows were about the earlier one (not the first read's).
      if (key !== "") {
        expectUntil = 0;
        startingUntil = 0;
      }
      key = `${repoPath}\n${branch}`;
      answered = false;
      runningSince = null;
      standing.value = { kind: "loading" };
    }
    // The local head not read yet: nothing to decide a merged / closed PR with.
    if (head === undefined) {
      clearTimer();
      return;
    }
    let next: PrStanding;
    try {
      next = await lookup(repoPath, branch, head);
    } catch {
      if (mine !== generation || stopped) return;
      if (!answered) standing.value = { kind: "unavailable" };
      schedule(standing.value.kind === "pr" ? standing.value.ci : null);
      return;
    }
    if (mine !== generation || stopped) return;
    answered = next.kind !== "unavailable";
    if (next.kind !== "pr") {
      standing.value = next;
      schedule(null);
      return;
    }
    const before = standing.value;
    // CI and merge facts are about one head: a new head starts from nothing.
    const same = before.kind === "pr" && before.number === next.number && before.headOid === next.headOid ? before : null;
    const keptCi = same ? same.ci : null;
    // Still unreadable while this read runs (an answer clears it, a failure keeps it).
    const keptUnreadable = keptCi === null && same?.ciUnreadable ? ({ ciUnreadable: true } as const) : {};
    let merge: MergeFacts | null = same ? same.merge : null;
    standing.value = { ...next, ci: keptCi, ...keptUnreadable, ...starting(keptCi), merge };
    let ci: CiRollup | null = keptCi;
    const wantsMerge = next.state === "open" || next.state === "draft";
    const [checksRes, detailRes] = await Promise.allSettled([
      deps.checks(repoPath, next.number),
      wantsMerge ? deps.detail(repoPath, next.number) : Promise.resolve(null),
    ]);
    if (mine !== generation || stopped) return;
    // A failure keeps the last answer, if any.
    if (checksRes.status === "fulfilled") ci = ciRollup(checksRes.value);
    if (!wantsMerge) merge = null;
    else if (detailRes.status === "fulfilled" && detailRes.value) {
      const d = detailRes.value;
      merge = { headSha: d.headSha, mergeable: d.mergeable, mergeStateStatus: d.mergeStateStatus, canMerge: d.canMerge };
    }
    // No answer for this head and the read failed: unreadable, not "not read yet".
    const unreadable = ci === null && checksRes.status === "rejected" ? ({ ciUnreadable: true } as const) : {};
    standing.value = { ...next, ci, ...unreadable, ...starting(ci), merge };
    schedule(ci);
  }

  function checksStarting(): boolean {
    return deps.now() < startingUntil;
  }

  /** No checks read within the starting window: GitHub may not have registered them yet. */
  function starting(ci: CiRollup | null): { checksStarting?: true } {
    return ci?.kind === "none" && checksStarting() ? { checksStarting: true } : {};
  }

  function onVisible() {
    if (active()) void refresh();
  }

  deps.events.addEventListener("focus", onVisible);
  deps.events.addEventListener("visibilitychange", onVisible);
  const unwatch = watch(
    () => deps.shown.value && !blocked(),
    (on) => {
      if (on) onVisible();
      else {
        generation++;
        clearTimer();
        runningSince = null;
      }
    },
    { flush: "sync" },
  );

  if (active()) void refresh();

  /**
   * An action that starts CI just ran: read the checks at the live interval for
   * `EXPECT_CHECKS_MS`, none showing. A pending idle timer is replaced at once; the
   * usual gating holds (nothing while hidden, not shown or stopped).
   */
  function expectChecks() {
    if (stopped) return;
    expectUntil = deps.now() + EXPECT_CHECKS_MS;
    startingUntil = deps.now() + CHECKS_STARTING_MS;
    if (cancelTimer && active()) schedule(standing.value.kind === "pr" ? standing.value.ci : null);
  }

  function stop() {
    stopped = true;
    generation++;
    clearTimer();
    unwatch();
    deps.events.removeEventListener("focus", onVisible);
    deps.events.removeEventListener("visibilitychange", onVisible);
  }

  return { standing, refresh, expectChecks, checksStarting, stop };
}
