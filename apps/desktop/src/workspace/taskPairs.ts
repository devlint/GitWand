/**
 * What two tasks will run into, against each other. Pure: which tasks are compared, in which
 * pairs, and what of a pair's conflicts is about the pair.
 *
 * Merging one task into another also reports the conflicts either has with the target, when only
 * one of them is up to date with it. Those are not the other task's doing: a file a task already
 * meets its own target on is left out, and announced against the target only.
 */
import type { Meeting, MeetingFile, TaskMeeting } from "./taskMeeting";

/** A task whose committed work can be compared. */
export interface PairTask {
  path: string;
  title: string;
  /** The same for every worktree of a repository. */
  repo: string;
  branch: string;
  head: string;
  /** Commits its target does not have. */
  ahead: number;
  targetRef: string;
  /** Against its target. */
  meeting: Meeting;
  /** The text of its `.gitwandrc`. */
  rc: string;
}

/** In the order of their commits, so that a pair is the same whichever task asks. */
export interface TaskPair {
  key: string;
  a: PairTask;
  b: PairTask;
}

/** A task another one will conflict with. */
export interface TaskEncounter {
  path: string;
  title: string;
  files: MeetingFile[];
  /** Files left to a person. */
  toDecide: number;
}

export interface TaskEncounters {
  tasks: TaskEncounter[];
  /** Tasks of the repository that are not compared (`MAX_COMPARED`). */
  left: number;
}

/** Tasks compared in one repository: 300 pairs. */
export const MAX_COMPARED = 25;

/** Without an answer about its target, nothing can be said of a task's pairs. */
function comparable(t: PairTask): boolean {
  return t.ahead > 0 && t.branch !== "" && (t.meeting.kind === "clean" || t.meeting.kind === "conflicts");
}

function pairOf(x: PairTask, y: PairTask): TaskPair | null {
  // A stack: what a task meets in its parent is what it meets in its target.
  if (x.head === y.head || x.targetRef === y.branch || y.targetRef === x.branch) return null;
  const [a, b] = x.head < y.head ? [x, y] : [y, x];
  return { key: [a.repo, a.head, b.head, a.rc].join("\n"), a, b };
}

/** The pairs to compare, those of `selected` first, and how many tasks each repository leaves out. */
export function pairsOf(tasks: readonly PairTask[], selected: string | null): { pairs: TaskPair[]; left: Map<string, number> } {
  const repos = new Map<string, PairTask[]>();
  for (const t of tasks) {
    if (!comparable(t)) continue;
    const list = repos.get(t.repo) ?? [];
    if (t.path === selected) list.unshift(t);
    else list.push(t);
    repos.set(t.repo, list);
  }
  const pairs: TaskPair[] = [];
  const left = new Map<string, number>();
  for (const [repo, all] of repos) {
    const compared = all.slice(0, MAX_COMPARED);
    if (all.length > compared.length) left.set(repo, all.length - compared.length);
    compared.forEach((x, i) => {
      for (const y of compared.slice(i + 1)) {
        const pair = pairOf(x, y);
        if (pair) pairs.push(pair);
      }
    });
  }
  const mine = (p: TaskPair) => p.a.path === selected || p.b.path === selected;
  return { pairs: [...pairs.filter(mine), ...pairs.filter((p) => !mine(p))], left };
}

const filesOf = (m: Meeting): MeetingFile[] => (m.kind === "conflicts" ? m.files : []);

/** What a pair's conflicts owe to the pair. */
export function ownFiles(pair: TaskPair, meeting: Meeting): MeetingFile[] {
  const announced = new Set([...filesOf(pair.a.meeting), ...filesOf(pair.b.meeting)].map((f) => f.path));
  return filesOf(meeting).filter((f) => !announced.has(f.path));
}

/** Each task's encounters, from the pairs that have an answer. A task with nothing to say has no entry. */
export function encountersOf(
  tasks: readonly PairTask[],
  { pairs, left }: ReturnType<typeof pairsOf>,
  answer: (key: string) => Meeting | undefined,
): Map<string, TaskEncounters> {
  const found = new Map<string, TaskEncounter[]>();
  const add = (at: PairTask, other: PairTask, files: MeetingFile[]) => {
    const { path, title } = other;
    const list = found.get(at.path) ?? [];
    list.push({ path, title, files, toDecide: files.filter((f) => f.toDecide > 0).length });
    found.set(at.path, list);
  };
  for (const pair of pairs) {
    const meeting = answer(pair.key);
    const files = meeting ? ownFiles(pair, meeting) : [];
    if (files.length === 0) continue;
    add(pair.a, pair.b, files);
    add(pair.b, pair.a, files);
  }
  const all = new Map<string, TaskEncounters>();
  for (const t of tasks) {
    const list = found.get(t.path) ?? [];
    const out = left.get(t.repo) ?? 0;
    if (list.length === 0 && out === 0) continue;
    list.sort((x, y) => y.toDecide - x.toDecide || x.title.localeCompare(y.title));
    all.set(t.path, { tasks: list, left: out });
  }
  return all;
}

/** Files a row counts: those left to a person, against the target and other tasks, each once. */
export function rowFilesToDecide(meeting: TaskMeeting | null | undefined, encounters: TaskEncounters | null | undefined): number {
  const paths = new Set<string>();
  const files = [...(meeting ? filesOf(meeting.meeting) : []), ...(encounters?.tasks ?? []).flatMap((t) => t.files)];
  for (const f of files) if (f.toDecide > 0) paths.add(f.path);
  return paths.size;
}
