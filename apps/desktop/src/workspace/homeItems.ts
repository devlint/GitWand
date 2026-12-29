/**
 * The home's sections, composed from the workspace's stores: what waits on you,
 * what runs, what happened since, and the rest. Pure.
 */
import { classifyInboxPr } from "../composables/useLaunchpadInbox";
import type { TerminalTab } from "../composables/useTerminalSessions";
import type { FeedEntry } from "./activityFeed";
import type { WorkspacePr } from "./prDiff";
import type { PrRepoRead } from "./prReads";
import { taskTitle } from "./taskLabel";
import { filesToDecide, type TaskMeeting } from "./taskMeeting";
import type { TaskStat } from "./taskStats";
import { summarizeSessions, type SessionSummary } from "./taskSummary";
import type { PendingRequest } from "./usePermissionRequests";
import type { Task, TaskGroup } from "./useTasks";

export type HomePrRead = "reading" | "ready" | "offline";

export interface HomeInput {
  groups: readonly TaskGroup[];
  summaries: Readonly<Record<string, SessionSummary>>;
  /** Each task's terminal tabs, by path: what `summaries` was made from. */
  tabs: Readonly<Record<string, readonly TerminalTab[]>>;
  requests: readonly PendingRequest[];
  prs: readonly WorkspacePr[];
  prRead: HomePrRead;
  /** The PR store's per-repo read. */
  prRepos: readonly PrRepoRead[];
  /** Your GitHub login, "" when unknown. */
  me: string;
  feed: readonly FeedEntry[];
  stats: ReadonlyMap<string, TaskStat>;
  /** What each task will run into against its target. */
  meetings?: ReadonlyMap<string, TaskMeeting>;
}

interface At {
  taskPath: string;
  repoPath: string;
  title: string;
  repoName: string;
}

export type TaskPrCase = "review" | "ci" | "changes" | "conflicts" | "merge";

export type TaskItem =
  | (At & { kind: "permission"; key: string; request: PendingRequest; at: number })
  | (At & { kind: "agent"; key: string; status: "blocked" | "yourTurn"; tabId: number; at: number })
  | (At & { kind: "conflicts"; key: string; count: number; at: null })
  /** Files that will need a person when `ref` is merged into the task. */
  | (At & { kind: "meeting"; key: string; count: number; ref: string; at: null })
  | (At & { kind: "pr"; key: string; case: TaskPrCase; pr: WorkspacePr; at: number });

export interface UnownedItem {
  kind: "review" | "assigned";
  key: string;
  pr: WorkspacePr;
  repoName: string;
  at: number;
}

export type HomeNotice =
  /** None of the open repositories can be used: no pull request is read. */
  | { kind: "blocked" }
  | { kind: "reading" }
  | { kind: "offline" }
  | { kind: "failed"; repoPath: string; repoName: string };

export interface HomeTaskGroup extends At {
  items: TaskItem[];
}

export interface RunningRow extends At {
  since: number;
  agents: string[];
}

export interface QuietRow extends At {
  pr: { number: number; draft: boolean; waiting: boolean } | null;
  /** Changed files; null while the stats are unknown. */
  files: number | null;
  idle: boolean;
  unreadable: boolean;
}

export interface HomeModel {
  forYou: HomeTaskGroup[];
  unowned: UnownedItem[];
  notices: HomeNotice[];
  running: RunningRow[];
  /** Unread entries, without the agents that needed an answer: those still waiting are in For you. */
  since: FeedEntry[];
  sinceMore: number;
  quiet: QuietRow[];
  /** Actionable items: every TaskItem plus every UnownedItem (the sidebar badge). */
  count: number;
}

export const HOME_SINCE_MAX = 20;

/** 0 for a date that cannot be read, so it never turns the ordering into NaN. */
const updated = (pr: WorkspacePr) => Date.parse(pr.updatedAt) || 0;

/**
 * Pure. Whether a pull request headed by the task's branch is the task's. The
 * main task only off a known default branch (a fork PR headed `main` is not the
 * main checkout's).
 */
function joinsPr(task: Task, group: TaskGroup): boolean {
  if (!task.branch) return false;
  return !task.isMain || (group.defaultBranch !== null && task.branch !== group.defaultBranch);
}

/** Pure. The branches whose pull requests are a task's, by repository; one without any is not in it. */
export function taskBranches(groups: readonly TaskGroup[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const g of groups) {
    const branches = new Set(g.tasks.filter((t) => joinsPr(t, g)).map((t) => t.branch));
    if (branches.size) out.set(g.repoPath, [...branches]);
  }
  return out;
}

/**
 * Pure. The commit (short or full spelling) is the task's HEAD: a pull request
 * at it is this task's work, whatever else had that branch name.
 */
export function atHead(oid: string | undefined, task: Task): boolean {
  const a = (oid ?? "").toLowerCase();
  const b = task.head.toLowerCase();
  return a !== "" && b !== "" && (a.startsWith(b) || b.startsWith(a));
}

/**
 * Pure. The open PRs of a task's branch (its Quiet line names the first): the one at the task's HEAD, then every one
 * from the repository itself, newest first; with neither, the newest from a fork.
 */
export function prsOfTask(task: Task, group: TaskGroup, prs: readonly WorkspacePr[]): WorkspacePr[] {
  if (!joinsPr(task, group)) return [];
  const matches = prs
    .filter((p) => p.repoPath === group.repoPath && p.branch === task.branch)
    .sort((a, b) => updated(b) - updated(a));
  const own = matches.filter((p) => !p.crossRepo);
  const here = matches.filter((p) => atHead(p.headRefOid, task));
  // At the same commit too, the repository's own comes before a fork's.
  const first = here.find((p) => !p.crossRepo) ?? here[0];
  if (first) return [first, ...own.filter((p) => p !== first)];
  return own.length ? own : matches.slice(0, 1);
}

/**
 * Pure. What a task's PR asks of you. Your own follows the inbox's cases; on
 * any other, a review asked of you comes first. Else, and with `me` unknown,
 * only what the PR itself shows.
 */
export function taskPrCase(pr: WorkspacePr, me: string): TaskPrCase | null {
  if (me && pr.author === me) {
    // Without labels: on a task, a dependency bump is a PR like any other.
    const c = classifyInboxPr({ ...pr, labels: [] }, me);
    if (c?.case === "changes" || c?.case === "conflicts" || c?.case === "ci") return c.case;
    return c?.case === "merge" && c.action === "merge" && !pr.draft ? "merge" : null;
  }
  if (me && !pr.draft && pr.reviewRequested.includes(me)) return "review";
  if (pr.mergeStateStatus === "DIRTY") return "conflicts";
  return pr.checksRollup === "FAILURE" ? "ci" : null;
}

function unownedKind(pr: WorkspacePr, me: string): UnownedItem["kind"] | null {
  // `me` is the GitHub login: the same name on another forge is somebody else.
  if (!me || pr.forge !== "github") return null;
  // gh names a bot `app/dependabot`, which the inbox's bump pattern misses.
  const c = classifyInboxPr({ ...pr, author: pr.author.replace(/^app\//, "") }, me);
  if (c?.kind === "dep") return null;
  if (c?.case === "review") return "review";
  // Assigned to you counts even on your own PR, which the inbox files elsewhere.
  return pr.assignees.includes(me) ? "assigned" : null;
}

/** Permissions and blocked agents, then the rest with a start time, then conflicts, then those to come. */
function tier(item: TaskItem): number {
  if (item.kind === "permission" || (item.kind === "agent" && item.status === "blocked")) return 0;
  if (item.kind === "meeting") return 3;
  return item.kind === "conflicts" ? 2 : 1;
}

/** Oldest first in the urgent tier, newest first in the rest. */
function compareItems(a: TaskItem, b: TaskItem): number {
  const t = tier(a);
  const byTier = t - tier(b);
  if (byTier) return byTier;
  const byAge = (a.at ?? 0) - (b.at ?? 0);
  return t === 0 ? byAge : -byAge;
}

function groupByTask(items: TaskItem[]): HomeTaskGroup[] {
  const groups = new Map<string, HomeTaskGroup>();
  for (const item of [...items].sort(compareItems)) {
    let g = groups.get(item.taskPath);
    if (!g) {
      const { taskPath, repoPath, title, repoName } = item;
      g = { taskPath, repoPath, title, repoName, items: [] };
      groups.set(taskPath, g);
    }
    // The agent line leads its task's cards.
    if (item.kind === "agent") g.items.unshift(item);
    else g.items.push(item);
  }
  return [...groups.values()];
}

/**
 * What the task's agent line is about: its summary. When that tab waits on a
 * permission whose card is shown (`carded`), the card says it: the most urgent
 * of the task's other tabs then, so none of them is hidden.
 */
function agentLine(s: SessionSummary | undefined, tabs: readonly TerminalTab[], carded: ReadonlySet<number>): SessionSummary | undefined {
  if (s?.status !== "blocked" || s.tabId === null || !carded.has(s.tabId)) return s;
  return summarizeSessions(tabs.filter((t) => t.status !== "blocked" || !carded.has(t.id)));
}

export function homeModel(input: HomeInput): HomeModel {
  const { groups, summaries, me, stats } = input;
  const ready = input.prRead === "ready";
  const open = new Set(groups.map((g) => g.repoPath));
  // The store can still hold rows of a repository just closed.
  const prs = input.prs.filter((p) => open.has(p.repoPath));

  // A worktree listed under two repositories is taken once, in its first group;
  // its PRs come from the first of them that holds any.
  const tasks = new Map<string, { at: At; task: Task; prs: WorkspacePr[] }>();
  for (const g of groups) {
    for (const task of g.tasks) {
      const seen = tasks.get(task.path);
      if (seen) {
        if (!seen.prs.length) seen.prs = prsOfTask(task, g, prs);
        continue;
      }
      const at = { taskPath: task.path, repoPath: g.repoPath, title: taskTitle(task), repoName: g.name };
      tasks.set(task.path, { at, task, prs: prsOfTask(task, g, prs) });
    }
  }

  const items: TaskItem[] = [];
  /** The tabs with a permission card, by task. */
  const carded = new Map<string, Set<number>>();
  for (const request of input.requests) {
    const found = request.scope === null ? undefined : tasks.get(request.scope);
    if (!found) continue;
    items.push({ ...found.at, kind: "permission", key: `perm:${request.requestId}`, request, at: request.receivedAt });
    if (request.tabId === null) continue;
    const { taskPath } = found.at;
    carded.set(taskPath, (carded.get(taskPath) ?? new Set()).add(request.tabId));
  }

  const running: RunningRow[] = [];
  for (const [path, { at, prs: joined }] of tasks) {
    const s = summaries[path];
    if (s?.status === "working") {
      running.push({ ...at, since: s.since ?? 0, agents: s.agents });
    }
    const line = agentLine(s, input.tabs[path] ?? [], carded.get(path) ?? new Set());
    if ((line?.status === "blocked" || line?.status === "yourTurn") && line.tabId !== null) {
      items.push({ ...at, kind: "agent", key: `agent:${path}`, status: line.status, tabId: line.tabId, at: line.since ?? 0 });
    }
    const count = stats.get(path)?.conflicts ?? 0;
    if (count > 0) items.push({ ...at, kind: "conflicts", key: `conflicts:${path}`, count, at: null });
    const meeting = input.meetings?.get(path);
    const toDecide = count > 0 ? 0 : filesToDecide(meeting);
    if (meeting && toDecide > 0) items.push({ ...at, kind: "meeting", key: `meeting:${path}`, count: toDecide, ref: meeting.ref, at: null });
    for (const pr of ready ? joined : []) {
      // Your login is GitHub's: on another forge, only what the PR itself shows.
      const prCase = taskPrCase(pr, pr.forge === "github" ? me : "");
      // The forge only says that it conflicts: the meeting says the same, with the files.
      if (prCase === "conflicts" && toDecide > 0) continue;
      if (prCase) items.push({ ...at, kind: "pr", key: `pr:${pr.repoPath}:${pr.number}`, case: prCase, pr, at: updated(pr) });
    }
  }
  running.sort((a, b) => a.since - b.since);

  // By url: two tabs of one repository each hold a row for the same PR.
  const taken = new Set<string>();
  for (const { prs: joined } of tasks.values()) for (const pr of joined) taken.add(pr.url);
  const unowned: UnownedItem[] = [];
  if (ready) {
    for (const g of groups) {
      for (const pr of prs) {
        if (pr.repoPath !== g.repoPath || taken.has(pr.url)) continue;
        const kind = unownedKind(pr, me);
        if (!kind) continue;
        taken.add(pr.url);
        unowned.push({ kind, key: `${kind}:${pr.repoPath}:${pr.number}`, pr, repoName: pr.repoName, at: updated(pr) });
      }
    }
    unowned.sort((a, b) => b.at - a.at);
  }

  const allBlocked = input.groups.length > 0 && input.groups.every((g) => g.blocked);
  const notices: HomeNotice[] = input.prRead === "ready" ? [] : [{ kind: allBlocked ? "blocked" : input.prRead }];
  for (const { repoPath, repoName, ok } of input.prRepos) {
    if (!ok && open.has(repoPath)) notices.push({ kind: "failed", repoPath, repoName });
  }

  const forYou = groupByTask(items);
  const busy = new Set([...forYou, ...running].map((r) => r.taskPath));
  const quiet: QuietRow[] = [];
  for (const [path, { at, task, prs: joined }] of tasks) {
    if (busy.has(path)) continue;
    const pr = joined[0];
    quiet.push({
      ...at,
      pr: pr ? { number: pr.number, draft: pr.draft, waiting: pr.reviewDecision === "REVIEW_REQUIRED" } : null,
      files: stats.get(path)?.files ?? null,
      idle: summaries[path]?.status === "idle",
      unreadable: !!task.error,
    });
  }

  const unread = input.feed.filter((e) => !e.read && e.kind !== "blocked" && tasks.has(e.taskPath)).sort((a, b) => b.at - a.at);

  return {
    forYou,
    unowned,
    notices,
    running,
    since: unread.slice(0, HOME_SINCE_MAX),
    sinceMore: Math.max(0, unread.length - HOME_SINCE_MAX),
    quiet,
    count: items.length + unowned.length,
  };
}
