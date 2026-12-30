/**
 * useTaskMeetings — what each task will run into when its target is merged into it, for the
 * sidebar, the home and Integration mode, which therefore cannot disagree.
 *
 *   - a task is read again when its stats are (`taskStats`: listing, terminal output, window
 *     focus) and when refs move in its repository;
 *   - one read at a time in the whole workspace, Integration's first, then the selected task's;
 *     none in the background while the window is hidden or the folder may not be used;
 *   - a pair of commits is simulated once: the result is kept under both ids, the repository
 *     and the text of `.gitwandrc`, which changes what the engine settles.
 *
 * Once the reads against the targets are done, the tasks of a repository are compared two by two
 * (`taskPairs.ts`), the same way: `encounters`. A pair without an answer yet is absent from them.
 *
 * A task with no entry is one nothing is known about: that is never shown as "no conflict".
 */
import { shallowRef, watch, type Ref, type ShallowRef } from "vue";
import { useRepoAdmission } from "../composables/useRepoAdmission";
import { gitRepoState, readGitwandrc } from "../utils/backend";
import { gitAheadBehind, type RefStanding } from "../utils/backend-integration";
import { readTargetFacts } from "./integrationTarget";
import { readMeeting, type AskMeeting, type Meeting, type TaskMeeting } from "./taskMeeting";
import { taskTitle } from "./taskLabel";
import { encountersOf, pairsOf, type PairTask, type TaskEncounters, type TaskPair } from "./taskPairs";
import type { TaskStat } from "./taskStats";
import type { TaskGroup } from "./useTasks";

/** Between two reads of a task: the selected one, the others. */
export const MEETING_SELECTED_MIN_AGE_MS = 5_000;
export const MEETING_MIN_AGE_MS = 15_000;
/** A failed pair is tried again after this. */
export const MEETING_RETRY_MS = 60_000;
export const MEETING_CACHE_MAX = 200;
/** Pairs of tasks remembered beyond those in use. */
export const PAIR_CACHE_MAX = 1000;

export interface TaskMeetingsDeps {
  standing(cwd: string, ref: string): Promise<RefStanding>;
  /** No merge, rebase… under way in the task. */
  settled(cwd: string): Promise<boolean>;
  rc(cwd: string): Promise<string>;
  read(cwd: string, ours: string, theirs: string, rc: string): Promise<Meeting>;
  now(): number;
}

const DEFAULT_DEPS: TaskMeetingsDeps = {
  standing: gitAheadBehind,
  settled: async (cwd) => (await gitRepoState(cwd)).state === "clean",
  rc: readGitwandrc,
  read: readMeeting,
  now: () => Date.now(),
};

const CLEAN: Meeting = { kind: "clean" };

interface Place {
  repoPath: string;
  /** The same for every worktree of a repository. */
  repo: string;
  branch: string;
  title: string;
}

/** What a task's last read said of its commits. */
type Facts = Pick<PairTask, "head" | "ahead" | "rc">;

const sameEncounters = (x: TaskEncounters, y: TaskEncounters) =>
  x.left === y.left &&
  x.tasks.length === y.tasks.length &&
  x.tasks.every((t, i) => {
    const o = y.tasks[i]!;
    return t.path === o.path && t.title === o.title && t.files.length === o.files.length && t.files.every((f, j) => f === o.files[j]);
  });

export function useTaskMeetings(opts: {
  groups: Readonly<Ref<readonly TaskGroup[]>>;
  stats: Readonly<Ref<ReadonlyMap<string, TaskStat>>>;
  selectedPath: Readonly<Ref<string | null>>;
  deps?: Partial<TaskMeetingsDeps>;
}): {
  meetings: Readonly<ShallowRef<ReadonlyMap<string, TaskMeeting>>>;
  /** The other tasks each one will conflict with, by path. */
  encounters: Readonly<ShallowRef<ReadonlyMap<string, TaskEncounters>>>;
  /** Refs moved in the selected task's repository. */
  onRefs(): void;
  ask: AskMeeting;
  stop(): void;
} {
  const deps = { ...DEFAULT_DEPS, ...opts.deps };
  const { blockOf } = useRepoAdmission();
  const meetings = shallowRef<ReadonlyMap<string, TaskMeeting>>(new Map());
  /** The pair each shown meeting is about. */
  const keys = new Map<string, string>();
  const cache = new Map<string, Meeting>();
  const failures = new Map<string, { meeting: Meeting; at: number }>();
  const pending = new Set<string>();
  const encounters = shallowRef<ReadonlyMap<string, TaskEncounters>>(new Map());
  const facts = new Map<string, Facts>();
  const pairCache = new Map<string, Meeting>();
  const pairFailures = new Map<string, number>();
  let pairs: TaskPair[] = [];
  const lastStart = new Map<string, number>();
  const asks: Array<() => Promise<void>> = [];
  let running = false;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  /** Each task that may be read, in its first usable repository. */
  function places(): Map<string, Place> {
    const found = new Map<string, Place>();
    for (const g of opts.groups.value) {
      if (blockOf(g.repoPath)) continue;
      for (const t of g.tasks) {
        if (!t.error && !found.has(t.path)) {
          found.set(t.path, { repoPath: g.repoPath, repo: g.commonDir ?? g.repoPath, branch: t.branch, title: taskTitle(t) });
        }
      }
    }
    return found;
  }
  const isHidden = () => typeof document !== "undefined" && document.hidden;

  /** Compares again what is known of the tasks: which pairs there are, and what they say. */
  function syncPairs(): void {
    if (stopped) return;
    const tasks: PairTask[] = [];
    for (const [path, { repo, branch, title }] of places()) {
      const known = facts.get(path);
      const meeting = meetings.value.get(path)?.meeting;
      const targetRef = opts.stats.value.get(path)?.target?.ref;
      if (known && meeting && targetRef !== undefined) tasks.push({ path, title, repo, branch, targetRef, meeting, ...known });
    }
    const compared = pairsOf(tasks, opts.selectedPath.value);
    pairs = compared.pairs;
    const next = encountersOf(tasks, compared, (key) => pairCache.get(key));
    const before = encounters.value;
    let changed = next.size !== before.size;
    for (const [path, now] of next) {
      const was = before.get(path);
      if (was && sameEncounters(was, now)) next.set(path, was);
      else changed = true;
    }
    if (changed) encounters.value = next;
  }

  async function readPair({ key, a, b }: TaskPair): Promise<void> {
    const meeting = await deps.read(a.path, a.head, b.head, a.rc);
    if (meeting.kind === "clean" || meeting.kind === "conflicts") {
      pairFailures.delete(key);
      pairCache.set(key, meeting);
      if (pairCache.size > PAIR_CACHE_MAX) {
        // Never one in use: it would be simulated again at once.
        const used = new Set(pairs.map((p) => p.key));
        for (const old of pairCache.keys()) {
          if (pairCache.size <= PAIR_CACHE_MAX) break;
          if (!used.has(old)) pairCache.delete(old);
        }
      }
    } else {
      if (pairFailures.size >= PAIR_CACHE_MAX) pairFailures.clear();
      pairFailures.set(key, deps.now());
    }
    syncPairs();
  }

  function show(path: string, key: string | null, value: TaskMeeting | null): void {
    if (key === null) keys.delete(path);
    else keys.set(path, key);
    const before = meetings.value.get(path);
    if (!value && !before) return;
    // The meeting may be the same for another commit, which its pairs are about.
    if (value && before && value.meeting === before.meeting && value.ref === before.ref) return syncPairs();
    const next = new Map(meetings.value);
    if (value) next.set(path, value);
    else next.delete(path);
    meetings.value = next;
    syncPairs();
  }

  async function meetingOf(key: string, path: string, ours: string, theirs: string, rc: string): Promise<Meeting> {
    const known = cache.get(key);
    if (known) {
      cache.delete(key);
      cache.set(key, known); // the last used is the last dropped
      return known;
    }
    const failure = failures.get(key);
    if (failure && deps.now() - failure.at < MEETING_RETRY_MS) return failure.meeting;
    const meeting = await deps.read(path, ours, theirs, rc);
    failures.delete(key);
    if (meeting.kind === "failed") {
      if (failures.size >= MEETING_CACHE_MAX) failures.clear();
      failures.set(key, { meeting, at: deps.now() });
    } else if (meeting.kind !== "unavailable") {
      // A git to update or a driver to remove is looked for again: that costs no simulation.
      cache.set(key, meeting);
      if (cache.size > MEETING_CACHE_MAX) cache.delete(cache.keys().next().value!);
    }
    return meeting;
  }

  /** Simulates the pair and shows it. What the task showed for another pair goes first. */
  async function meet(path: string, pair: { ref: string; ours: string; theirs: string }, asked: boolean): Promise<Meeting> {
    const repoPath = places().get(path)?.repoPath ?? path;
    const rc = await deps.rc(path).catch(() => "");
    // Asked about another commit than the last read's: the pairs wait for the next one.
    if (facts.get(path)?.head !== pair.ours) facts.delete(path);
    const key = [repoPath, pair.ours, pair.theirs, rc].join("\n");
    if (keys.get(path) !== key) show(path, key, null);
    const meeting = await meetingOf(key, path, pair.ours, pair.theirs, rc);
    // Asked again meanwhile (a commit, a fetch): this may be about yesterday's pair.
    if (!stopped && (asked || !pending.has(path)) && places().has(path)) show(path, key, { ref: pair.ref, meeting });
    return meeting;
  }

  async function readTask(path: string): Promise<void> {
    const place = places().get(path);
    const stat = opts.stats.value.get(path);
    // Conflicts already there are shown as such; a detached HEAD has nothing to bring home.
    if (!place || !place.branch || !stat?.target || stat.conflicts > 0) return show(path, null, null);
    try {
      const { plan, standing, ownTarget } = await readTargetFacts(path, stat.target, place.branch, deps.standing);
      if (ownTarget || !standing.headOid) return show(path, null, null);
      if (standing.behind > 0 && !(await deps.settled(path))) return show(path, null, null);
      const rc = await deps.rc(path).catch(() => "");
      if (stopped) return;
      if (facts.get(path)?.head !== standing.headOid) show(path, null, null);
      facts.set(path, { head: standing.headOid, ahead: standing.ahead, rc });
      if (standing.behind <= 0) return show(path, null, { ref: plan.ref, meeting: CLEAN });
      await meet(path, { ref: plan.ref, ours: standing.headOid, theirs: standing.oid }, false);
    } catch {
      show(path, null, null);
    }
  }

  const dueAt = (path: string) =>
    (lastStart.get(path) ?? -Infinity) +
    (path === opts.selectedPath.value ? MEETING_SELECTED_MIN_AGE_MS : MEETING_MIN_AGE_MS);

  function nextPair(now: number): (() => Promise<void>) | null {
    const pair = pairs.find((p) => !pairCache.has(p.key) && now - (pairFailures.get(p.key) ?? -Infinity) >= MEETING_RETRY_MS);
    return pair ? () => readPair(pair) : null;
  }

  function next(): (() => Promise<void>) | null {
    const ask = asks.shift();
    if (ask) return ask;
    if (isHidden()) return null;
    const now = deps.now();
    const due = [...pending].filter((p) => dueAt(p) <= now);
    const path = due.find((p) => p === opts.selectedPath.value) ?? due[0];
    if (path === undefined) return nextPair(now);
    return () => {
      pending.delete(path);
      lastStart.set(path, deps.now());
      return readTask(path);
    };
  }

  function pump(): void {
    if (timer !== null) clearTimeout(timer);
    timer = null;
    if (running || stopped) return;
    const job = next();
    if (job) {
      running = true;
      void job().finally(() => {
        running = false;
        pump();
      });
    } else if (pending.size > 0 && !isHidden()) {
      timer = setTimeout(pump, Math.max(0, Math.min(...[...pending].map(dueAt)) - deps.now()));
    }
  }

  function request(paths: Iterable<string>): void {
    if (stopped) return;
    for (const p of paths) pending.add(p);
    pump();
  }

  let seen: ReadonlyMap<string, TaskStat> = new Map();
  const stopStats = watch(
    opts.stats,
    (now) => {
      const changed = [...now].filter(([path, stat]) => seen.get(path) !== stat).map(([path]) => path);
      const gone = [...seen.keys()].filter((path) => !now.has(path));
      seen = now;
      for (const path of gone) show(path, null, null);
      request(changed);
    },
    { immediate: true, flush: "sync" },
  );
  const stopGroups = watch(
    places,
    (now) => {
      for (const path of [...meetings.value.keys()]) if (!now.has(path)) show(path, null, null);
      for (const path of [...pending, ...lastStart.keys()]) {
        if (now.has(path)) continue;
        pending.delete(path);
        lastStart.delete(path);
      }
      for (const path of facts.keys()) if (!now.has(path)) facts.delete(path);
      // A task gone, renamed or on another branch.
      syncPairs();
      pump();
    },
    { flush: "sync" },
  );
  // The selected task may be read sooner than the others.
  const stopSelection = watch(
    opts.selectedPath,
    () => {
      syncPairs();
      pump();
    },
    { flush: "sync" },
  );
  const onVisible = () => pump();
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);

  return {
    meetings,
    encounters,
    onRefs() {
      const all = places();
      const repoPath = all.get(opts.selectedPath.value ?? "")?.repoPath;
      if (repoPath === undefined) return;
      // Only tasks whose stats are known: the others are read when they are.
      request([...all].filter(([path, p]) => p.repoPath === repoPath && opts.stats.value.has(path)).map(([path]) => path));
    },
    ask: (path, pair) =>
      new Promise((resolve) => {
        asks.push(async () => {
          resolve(await meet(path, pair, true));
        });
        pump();
      }),
    stop() {
      stopped = true;
      stopStats();
      stopGroups();
      stopSelection();
      if (timer !== null) clearTimeout(timer);
      if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
    },
  };
}
