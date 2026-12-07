/**
 * usePrStanding.ts: the task branch's PR and its CI rollup, read-only (the
 * Integration mode's steps 2 and 3). GitHub only, polled only while the mode is
 * shown and the document visible. Not shared with the merged-PR hint, which
 * polls `merged` every 10 minutes for every task; this one serves the shown
 * task alone. Created shown and visible, it refreshes by itself at once: callers
 * must NOT call `refresh()` at mount. After that it refreshes on show, on
 * visibility and focus, and on its own timer (none once the PR is merged).
 */
import { shallowRef, watch, type Ref, type ShallowRef } from "vue";
import type { ghBranchPr, ghPrChecks, CICheck } from "../utils/backend-pr";
import { isCheckFailing, isCheckPending } from "../utils/ciChecks";

// Re-declared from composables/usePrPanel.ts (CHECKS_LIVE_*): that module drags
// the whole PR panel into the workspace chunk. Keep them in step with it.
const CHECKS_LIVE_INTERVAL_MS = 15_000;
const CHECKS_LIVE_SLOW_AFTER_MS = 10 * 60_000;
const CHECKS_LIVE_SLOW_INTERVAL_MS = 60_000;

export const PR_IDLE_INTERVAL_MS = 60_000;

export type CiRollup =
  | { kind: "none" }
  | { kind: "failing"; failing: number; passing: number }
  | { kind: "running"; running: number; passing: number }
  | { kind: "passing"; passing: number };

/** Failing first, then pending, then passing. Neutral or skipped checks count for
 *  nothing: when none fails, runs or passes, the rollup is `none`. */
export function ciRollup(checks: readonly CICheck[]): CiRollup {
  if (checks.length === 0) return { kind: "none" };
  let failing = 0;
  let running = 0;
  let passing = 0;
  for (const c of checks) {
    if (isCheckFailing(c)) failing++;
    else if (isCheckPending(c)) running++;
    else if ((c.conclusion || c.state || "").toUpperCase() === "SUCCESS") passing++;
  }
  if (failing + running + passing === 0) return { kind: "none" };
  if (failing > 0) return { kind: "failing", failing, passing };
  if (running > 0) return { kind: "running", running, passing };
  return { kind: "passing", passing };
}

export type PrStanding =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "none" }
  | { kind: "pr"; number: number; url: string; state: "open" | "merged"; ci: CiRollup | null };

export function createPrStanding(deps: {
  repoPath(): string;
  branch(): string;
  shown: Readonly<Ref<boolean>>;
  isGithub(repoPath: string): Promise<boolean>;
  branchPr: typeof ghBranchPr;
  checks: typeof ghPrChecks;
  now(): number;
  setTimer(fn: () => void, ms: number): () => void;
  hidden(): boolean;
  events: Pick<Window, "addEventListener" | "removeEventListener">;
}): { standing: ShallowRef<PrStanding>; refresh(): Promise<void>; stop(): void } {
  const standing = shallowRef<PrStanding>({ kind: "loading" });
  let answered = false;
  let cancelTimer: (() => void) | null = null;
  let runningSince: number | null = null;
  let generation = 0;
  let stopped = false;
  let key = "";

  const active = () => !stopped && deps.shown.value && !deps.hidden();

  function clearTimer() {
    cancelTimer?.();
    cancelTimer = null;
  }

  function schedule(ci: CiRollup | null) {
    clearTimer();
    if (!active()) return;
    if (standing.value.kind === "pr" && standing.value.state === "merged") return; // final
    let ms = PR_IDLE_INTERVAL_MS;
    if (ci?.kind === "running") {
      runningSince ??= deps.now();
      ms = deps.now() - runningSince >= CHECKS_LIVE_SLOW_AFTER_MS ? CHECKS_LIVE_SLOW_INTERVAL_MS : CHECKS_LIVE_INTERVAL_MS;
    } else {
      runningSince = null;
    }
    cancelTimer = deps.setTimer(() => {
      cancelTimer = null;
      if (active()) void refresh();
    }, ms);
  }

  async function lookup(repoPath: string, branch: string): Promise<PrStanding> {
    if (!(await deps.isGithub(repoPath))) return { kind: "unavailable" };
    if (!branch) return { kind: "none" };
    const open = await deps.branchPr(repoPath, branch, "open");
    const pr = open ?? (await deps.branchPr(repoPath, branch, "merged"));
    if (!pr) return { kind: "none" };
    return { kind: "pr", number: pr.number, url: pr.url, state: open ? "open" : "merged", ci: null };
  }

  async function refresh(): Promise<void> {
    if (stopped) return;
    const mine = ++generation;
    const repoPath = deps.repoPath();
    const branch = deps.branch();
    if (`${repoPath}\n${branch}` !== key) {
      key = `${repoPath}\n${branch}`;
      answered = false;
      runningSince = null;
      standing.value = { kind: "loading" };
    }
    let next: PrStanding;
    try {
      next = await lookup(repoPath, branch);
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
    const kept = before.kind === "pr" && before.number === next.number ? before.ci : null;
    standing.value = { ...next, ci: kept };
    let ci: CiRollup | null = kept;
    try {
      ci = ciRollup(await deps.checks(repoPath, next.number));
    } catch {
      // The PR stays; its CI keeps the last answer, if any.
    }
    if (mine !== generation || stopped) return;
    standing.value = { ...next, ci };
    schedule(ci);
  }

  function onVisible() {
    if (active()) void refresh();
  }

  deps.events.addEventListener("focus", onVisible);
  deps.events.addEventListener("visibilitychange", onVisible);
  const unwatch = watch(
    deps.shown,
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

  function stop() {
    stopped = true;
    generation++;
    clearTimer();
    unwatch();
    deps.events.removeEventListener("focus", onVisible);
    deps.events.removeEventListener("visibilitychange", onVisible);
  }

  return { standing, refresh, stop };
}
