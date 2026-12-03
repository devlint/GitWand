/**
 * Merged-PR hint on task rows (spec "Merged PR"). A task whose branch has a
 * merged pull request shows a badge offering Archive or Dismiss.
 *
 * Candidates: tasks of the `showsArchive` group of each repository, with a
 * registry id, not the main checkout, on a branch that is not the default one,
 * in a GitHub repository. Each is checked at most every 10 minutes, at most 2
 * checks at a time, only while the window has focus. A failed check is silent:
 * the next one is an interval away. The hint shows only while the task's HEAD
 * is the merged PR's head commit (a reused branch name is new work).
 */
import { effectScope, shallowRef, watch, type Ref } from "vue";
import type { BranchPr } from "../utils/backend-pr";
import type { Task, TaskGroup } from "./useTasks";

export const CHECK_INTERVAL_MS = 10 * 60_000;
export const MAX_IN_FLIGHT = 2;
/** How often the scheduler looks for a candidate that is due. */
export const TICK_MS = 60_000;

export interface MergedPrHint {
  number: number;
  url: string;
  /** The PR's head commit: the hint is for the task only while its HEAD is that commit. */
  headOid: string;
}

export interface MergedPrDeps {
  groups: { readonly value: readonly TaskGroup[] };
  branchPr(
    cwd: string,
    branch: string,
    state: "merged",
  ): Promise<Pick<BranchPr, "number" | "url" | "head_ref_oid"> | null>;
  isGithub(repoPath: string): Promise<boolean>;
  focused: Ref<boolean>;
  now(): number;
  /** Runs `fn` after `ms`; returns what cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
}

export function createMergedPrHints(deps: MergedPrDeps) {
  const hints = shallowRef<ReadonlyMap<string, MergedPrHint>>(new Map());
  const lastChecked = new Map<string, number>();
  const github = new Map<string, { at: number; answer: Promise<boolean> }>();
  let inFlight = 0;
  let stopped = false;
  let cancel: (() => void) | null = null;

  function candidates(): Array<{ task: Task; cwd: string }> {
    const out: Array<{ task: Task; cwd: string }> = [];
    for (const g of deps.groups.value) {
      if (!g.showsArchive) continue;
      for (const task of g.tasks) {
        if (task.id === null || task.isMain || !task.branch || task.branch === g.defaultBranch) continue;
        out.push({ task, cwd: g.repoPath });
      }
    }
    return out;
  }

  function isGithub(repoPath: string): Promise<boolean> {
    // A "no" (or a failed lookup: dev:web reports a network error as an unknown
    // provider) is asked again after an interval; a "yes" stays.
    const known = github.get(repoPath);
    if (known && deps.now() - known.at < CHECK_INTERVAL_MS) return known.answer;
    const answer = deps.isGithub(repoPath).catch(() => false);
    github.set(repoPath, { at: deps.now(), answer });
    void answer.then((yes) => {
      if (yes && github.get(repoPath)?.answer === answer) github.set(repoPath, { at: Infinity, answer });
    });
    return answer;
  }

  const keyOf = (t: Task) => `${t.id}\n${t.branch}`;

  function setHint(key: string, hint: MergedPrHint | null) {
    const next = new Map(hints.value);
    if (hint) next.set(key, hint);
    else next.delete(key);
    hints.value = next;
  }

  async function check(task: Task, cwd: string) {
    const key = keyOf(task);
    try {
      if (!(await isGithub(cwd))) return;
      const pr = await deps.branchPr(cwd, task.branch, "merged");
      // Kept only while the task is still a candidate: one archived or renamed
      // meanwhile must not get a hint back that the prune just dropped.
      if (stopped || !candidates().some((c) => keyOf(c.task) === key)) return;
      setHint(key, pr ? { number: pr.number, url: pr.url, headOid: pr.head_ref_oid } : null);
    } catch {
      /* silent until the next interval */
    }
  }

  /**
   * The PR is this task's work: its head is the task's HEAD. A branch name
   * reused after an archive (`task/<slug>` again) has an old merged PR whose
   * head is not the new work's.
   */
  const sameHead = (hint: MergedPrHint, task: Task) => {
    const a = hint.headOid.toLowerCase();
    const b = task.head.toLowerCase();
    return a !== "" && b !== "" && (a.startsWith(b) || b.startsWith(a));
  };

  /** Forgets what was kept for a task or branch that is no longer a candidate. */
  function prune(live: Set<string>) {
    for (const k of lastChecked.keys()) if (!live.has(k)) lastChecked.delete(k);
    if ([...hints.value.keys()].some((k) => !live.has(k))) {
      hints.value = new Map([...hints.value].filter(([k]) => live.has(k)));
    }
  }

  /** Starts the checks that are due, up to the in-flight limit. */
  async function tick(): Promise<void> {
    if (stopped || !deps.focused.value) return;
    const now = deps.now();
    const list = candidates();
    prune(new Set(list.map((c) => keyOf(c.task))));
    for (const { task, cwd } of list) {
      if (inFlight >= MAX_IN_FLIGHT) break;
      const last = lastChecked.get(keyOf(task));
      if (last !== undefined && now - last < CHECK_INTERVAL_MS) continue;
      lastChecked.set(keyOf(task), now);
      inFlight++;
      void check(task, cwd).finally(() => {
        inFlight--;
        void tick(); // a queued candidate takes the freed slot
      });
    }
  }

  function schedule() {
    if (stopped) return;
    cancel = deps.setTimer(() => {
      void tick();
      schedule();
    }, TICK_MS);
  }

  const scope = effectScope(true);
  scope.run(() => {
    // New candidates and a regained focus are looked at at once.
    watch(
      [() => candidates().map((c) => `${c.cwd}\n${c.task.id}\n${c.task.branch}`).join("\0"), deps.focused],
      () => void tick(),
      { flush: "post" },
    );
  });
  queueMicrotask(() => void tick());
  schedule();

  return {
    hintFor(task: Task): MergedPrHint | null {
      if (task.id === null) return null;
      const h = hints.value.get(keyOf(task));
      return h && task.dismissedPr !== h.number && sameHead(h, task) ? h : null;
    },
    tick,
    stop() {
      stopped = true;
      cancel?.();
      scope.stop();
    },
  };
}
