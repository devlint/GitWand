/**
 * The workspace's open PRs: its own 60 s clock over the reads (the poll of
 * each repository's latest PRs, the targeted read of yours, and the one of the
 * tasks' branches), merged, diffed and handed on. It reads at launch and whatever the notification
 * settings are; the classic interface's poller is separate. Between two ticks it
 * reads again when what it covers grows (a repository opened, a repository's
 * first task, a task made from a PR) and when the network is back: never because
 * of what a read brought.
 */
import { readonly, ref, shallowRef, watch, type Ref, type ShallowRef } from "vue";
import type { WorkspaceRepo } from "../utils/backend";
import type { MyPrsRepo, TaskBranchPr } from "../utils/backend-my-prs";
import { createPrDiff, type WorkspacePr, type WorkspacePrEvent } from "./prDiff";
import type { WorkspacePolledRepo } from "./prFeedSink";
import { mergePrReads, type BranchRead, type PolledRepoPrs, type PrRepoRead } from "./prReads";

export const WORKSPACE_PR_POLL_MS = 60_000; // mirrors useLaunchpadPoller's POLL_INTERVAL

/** GitHub registers a push's checks a few seconds after it. */
export const READ_SOON_MS = 10_000;

export type PrReadState = "reading" | "ready";

export interface WorkspacePrsDeps {
  repos(): WorkspaceRepo[];
  /** The task branches a pull request can be joined to, by repository; one without any is not in it. */
  taskBranches(): ReadonlyMap<string, readonly string[]>;
  online(): boolean;
  poll(repos: WorkspaceRepo[]): Promise<PolledRepoPrs[]>;
  myPrs(repos: string[], taskRepos: string[]): Promise<MyPrsRepo[]>;
  /** The open and merged PRs headed by these branches of one GitHub repository. */
  taskPrs(repo: string, branches: string[]): Promise<TaskBranchPr[]>;
  currentUser(): Promise<string>;
  /** Every read: the diff's events (unfiltered), the merged PRs, the per-repo read. */
  onRead(events: WorkspacePrEvent[], prs: readonly WorkspacePr[], polled: readonly WorkspacePolledRepo[]): void;
  now(): number;
}

/**
 * What the reads by branch say of a repository's merged PRs: `pending` until
 * one read of it ended, `unread` when its branches never were (another forge,
 * no `gh`), else the PRs of its last read that worked.
 */
export type MergedRead = "pending" | "unread" | readonly TaskBranchPr[];

export interface WorkspacePrs {
  prs: Readonly<ShallowRef<readonly WorkspacePr[]>>;
  repos: Readonly<ShallowRef<readonly PrRepoRead[]>>;
  me: Readonly<Ref<string>>;
  state: Readonly<Ref<PrReadState>>;
  lastReadAt: Readonly<Ref<number | null>>;
  mergedOf(repoPath: string): MergedRead;
  /**
   * Reads now; joins a read in flight; resolves at once offline or with no
   * repository. With none open, what was read is forgotten.
   */
  refresh(): Promise<void>;
  /** A task was made from a PR: a read that takes the task list from now on (one already running may). */
  taskCreated(): void;
  /** A pull request just changed: one read in READ_SOON_MS, counted from the last call. */
  readSoon(): void;
  /**
   * Reads once at once, then every WORKSPACE_PR_POLL_MS, and whenever a
   * repository is opened or gets its first task, or the network is back.
   */
  start(): void;
  stop(): void;
}

/** Pure. P17: whether showing the home forces a read. */
export function needsHomeRefresh(lastReadAt: number | null, now: number): boolean {
  return lastReadAt === null || now - lastReadAt >= WORKSPACE_PR_POLL_MS;
}

/** A targeted read that failed as a whole, as one failed entry per repository. */
function failedRead(repos: string[], e: unknown): MyPrsRepo[] {
  const error = errorOf(e);
  return repos.map((repoPath) => ({ repoPath, authored: [], reviewRequested: [], assigned: [], detailed: false, error }));
}

const errorOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createWorkspacePrs(deps: WorkspacePrsDeps): WorkspacePrs {
  const prs = shallowRef<readonly WorkspacePr[]>([]);
  const repos = shallowRef<readonly PrRepoRead[]>([]);
  const me = ref("");
  const state = ref<PrReadState>("reading");
  const lastReadAt = ref<number | null>(null);
  // Replaced, with the sink's memory, when the last repository closes.
  let diff = createPrDiff();
  let diffSeeded = false;
  let unwatch: (() => void)[] = [];
  // Something the running read may miss (a repository opened): one more read follows it.
  let again = false;
  // The repositories the last completed read asked about, whatever they answered.
  const readRepos = shallowRef<ReadonlySet<string>>(new Set());
  // Kept when a later read fails: a merged PR stays merged.
  const mergedPrs = shallowRef<ReadonlyMap<string, readonly TaskBranchPr[]>>(new Map());
  // The repositories whose last read by branch failed: your PRs there are listed instead.
  let branchesFailed: ReadonlySet<string> = new Set();
  // The task repositories the last read asked with; null while a read runs that has not taken them yet.
  let askedTasks: ReadonlySet<string> | null = new Set();
  let timer: ReturnType<typeof setInterval> | null = null;
  let soon: ReturnType<typeof setTimeout> | null = null;
  let inFlight: Promise<void> | null = null;
  // Bumped by stop(): a read started before it writes nothing.
  let generation = 0;

  function forget(): void {
    prs.value = [];
    repos.value = [];
    lastReadAt.value = null;
    state.value = "reading";
    readRepos.value = new Set();
    mergedPrs.value = new Map();
    branchesFailed = new Set();
    if (!diffSeeded) return;
    diffSeeded = false;
    diff = createPrDiff();
    // The sink forgets too: what moved while nothing was open is not news.
    deps.onRead([], [], []);
  }

  /** Drops the rows of repositories that are not in `open`. */
  function keep(open: ReadonlySet<string>): void {
    prs.value = prs.value.filter((p) => open.has(p.repoPath));
    repos.value = repos.value.filter((r) => open.has(r.repoPath));
    mergedPrs.value = new Map([...mergedPrs.value].filter(([path]) => open.has(path)));
  }

  const openPaths = () => new Set(deps.repos().map((r) => r.path));

  async function read(open: WorkspaceRepo[], started: number): Promise<void> {
    // Side by side: a slow `gh` does not hold the poll back.
    const [login, polledAll] = await Promise.all([
      me.value || deps.currentUser().catch(() => ""),
      deps.poll(open),
    ]);
    if (started !== generation) return;
    // Taken once, after the poll (at launch the worktrees are listed by then).
    const branches = deps.taskBranches();
    askedTasks = new Set(branches.keys());
    const github = polledAll.filter((r) => r.forge === "github").map((r) => r.repoPath);
    const authored = github.filter((p) => branches.has(p) && branchesFailed.has(p));
    const byBranch = new Map<string, BranchRead>();
    const readBranches = async (path: string) => {
      const prs = await deps.taskPrs(path, [...branches.get(path)!]).catch(errorOf);
      byBranch.set(path, typeof prs === "string" ? { error: prs } : { prs });
    };
    const [mine] = await Promise.all([
      github.length ? deps.myPrs(github, authored).catch((e: unknown) => failedRead(github, e)) : null,
      ...github.filter((p) => branches.has(p)).map(readBranches),
    ]);
    if (started !== generation) return;
    // A repository closed while this read ran takes its rows with it.
    const stillOpen = openPaths();
    if (stillOpen.size === 0) return forget();
    const readPaths = new Set(open.map((r) => r.path));
    // Every repository swapped: nothing here is about what is open.
    if (![...stillOpen].some((p) => readPaths.has(p))) return;
    const poll = polledAll.filter((r) => stillOpen.has(r.repoPath));
    const merged = mergePrReads(poll, mine, login, new Set(authored), byBranch);
    const events = diff(merged.prs, login);
    diffSeeded = true;
    me.value = login;
    prs.value = merged.prs;
    repos.value = merged.repos;
    readRepos.value = readPaths;
    branchesFailed = new Set([...byBranch].filter(([, r]) => "error" in r).map(([path]) => path));
    mergedPrs.value = new Map([...mergedPrs.value, ...merged.mergedPrs].filter(([path]) => stillOpen.has(path)));
    // Not a read of what is open if a repository was opened meanwhile.
    if ([...stillOpen].every((p) => readPaths.has(p))) {
      state.value = "ready";
      lastReadAt.value = deps.now();
    }
    deps.onRead(events, merged.prs, merged.polled);
  }

  function refresh(): Promise<void> {
    const open = deps.repos();
    if (open.length === 0) {
      try {
        forget();
      } catch {
        // As a failed read: refresh() never rejects.
      }
      return Promise.resolve();
    }
    // Offline before joining: a read in flight may be waiting on the network.
    if (!deps.online()) return Promise.resolve();
    if (inFlight) return inFlight;
    again = false;
    askedTasks = null;
    const run: Promise<void> = read(open, generation)
      // A background read: a failure keeps the last one, the next tick retries.
      .catch(() => {})
      .finally(() => {
        if (inFlight !== run) return;
        inFlight = null;
        if (again) void refresh();
      });
    inFlight = run;
    return run;
  }

  /** A read that starts from now on: at once, or after the one that runs (one, however often it is asked). */
  function readAgain(): void {
    if (inFlight) again = true;
    else void refresh();
  }

  /** A read that takes the task repositories as they are now: a running one that has not taken them yet will. */
  function readForTasks(): void {
    if (timer === null || (inFlight && askedTasks === null)) return;
    readAgain();
  }

  function readSoon(): void {
    if (timer === null) return;
    if (soon !== null) clearTimeout(soon);
    soon = setTimeout(() => {
      soon = null;
      readAgain();
    }, READ_SOON_MS);
  }

  /** The open repositories changed (`before`, `now`: their paths). */
  function onOpenChanged(now: string[], before: string[]): void {
    const open = new Set(now);
    if (open.size === 0) {
      again = false;
      void refresh();
      return;
    }
    keep(open);
    if (now.every((p) => before.includes(p))) return;
    // What was read stays; it is no longer a read of everything open.
    lastReadAt.value = null;
    if (!now.some((p) => readRepos.value.has(p))) state.value = "reading";
    readAgain();
  }

  function start(): void {
    if (timer !== null) return;
    void refresh();
    timer = setInterval(() => void refresh(), WORKSPACE_PR_POLL_MS);
    // By path, sorted: a new array or a reordered one is the same set. Changes
    // made in one go (a restored session) arrive as one.
    unwatch = [
      watch(
        () => JSON.stringify([...openPaths()].sort()),
        (now, before) => onOpenChanged(JSON.parse(now), JSON.parse(before)),
      ),
      // Only a repository with a task has its branches read. Against the last
      // read's set, not the previous one: a listing that fails and comes back reads nothing.
      watch(
        () => JSON.stringify([...deps.taskBranches().keys()].sort()),
        (now) => {
          if ((JSON.parse(now) as string[]).some((p) => !askedTasks?.has(p))) readForTasks();
        },
      ),
      // A read that was running when the network went may never answer: one from now.
      watch(
        () => deps.online(),
        (online) => {
          if (online) readAgain();
        },
      ),
    ];
  }

  function stop(): void {
    if (timer !== null) clearInterval(timer);
    timer = null;
    if (soon !== null) clearTimeout(soon);
    soon = null;
    for (const off of unwatch) off();
    unwatch = [];
    again = false;
    generation += 1;
    inFlight = null;
  }

  const mergedOf = (path: string): MergedRead => mergedPrs.value.get(path) ?? (readRepos.value.has(path) ? "unread" : "pending");

  return { prs, repos, mergedOf, me: readonly(me), state: readonly(state), lastReadAt: readonly(lastReadAt), refresh, taskCreated: readForTasks, readSoon, start, stop };
}
