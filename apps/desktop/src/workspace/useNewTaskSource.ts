/**
 * "Start from" in the New task dialog (v4): the default base, another branch
 * (a new `task/<name>` cut from it, or work on it), or a GitHub PR. The state
 * of the choice, its two lists (loaded when their choice is first opened,
 * never at dialog open), the filter, the selection and what to send to
 * `worktree_create`. Presentational code stays in `NewTaskDialog.vue`.
 */
import { computed, ref, shallowRef, type ComputedRef, type Ref } from "vue";
import { getGitBranches, gitRemoteInfo, type GitBranch, type TaskSourceRequest } from "../utils/backend";
import { ghListPrs, type PullRequest } from "../utils/backend-pr";

export type StartFrom = "default" | "branch" | "pr";
export type BranchMode = "new" | "work";

export interface BranchRow {
  /** What `worktree_create` takes: `feature/x`, or `origin/feature/x` for a remote-only branch. */
  ref: string;
  /** The branch without its remote: what a "work on" task is on. */
  name: string;
  /** A local branch (a remote-only one has no local branch of that name). */
  local: boolean;
  /** Last commit, ISO; "" when unknown. */
  date: string;
  /** The task that has the local branch checked out, else null. */
  openIn: string | null;
}

export interface PrRow {
  number: number;
  title: string;
  author: string;
  head: string;
  draft: boolean;
  /** Null when not known: a PR passed in without its head branch. */
  fork: boolean | null;
}

export type ListStatus = "idle" | "loading" | "ready" | "error";
export interface ListState<T> {
  status: ListStatus;
  rows: T[];
  error: string | null;
}

/** Whether pull requests can be listed: not known yet, yes, or why not. */
export type PrAvailability = "unknown" | "github" | "other" | "none";

/** How many open PRs the picker lists (`rest_list_prs` costs a request or two per PR). */
export const PR_LIST_LIMIT = 50;

const time = (iso: string): number => {
  const n = Date.parse(iso);
  return Number.isNaN(n) ? 0 : n;
};

/** The remote a remote branch name starts with (`origin/x` → `origin`), else null. */
function remoteOf(name: string, remotes: ReadonlySet<string>): string | null {
  const i = name.indexOf("/");
  if (i <= 0) return null;
  const head = name.slice(0, i);
  return remotes.has(head) ? head : null;
}

/**
 * Pure. Local branches first, then the remote-only ones (`origin/x` when no
 * local `x` exists), each most recent commit first. `remoteNames` are the
 * repository's remotes, to tell `origin/x` from a local `feature/x`; when
 * unknown, every remote branch's first segment is taken as its remote.
 */
export function branchRows(branches: readonly GitBranch[], openIn: (branch: string) => string | null): BranchRow[] {
  const locals = branches.filter((b) => !b.isRemote);
  const localNames = new Set(locals.map((b) => b.name));
  const remotes = new Set(branches.filter((b) => b.isRemote).map((b) => b.name.slice(0, Math.max(0, b.name.indexOf("/")))));
  const byDate = (a: BranchRow, b: BranchRow) => time(b.date) - time(a.date) || a.ref.localeCompare(b.ref);
  const local: BranchRow[] = locals
    .map((b) => ({ ref: b.name, name: b.name, local: true, date: b.lastCommitDate, openIn: openIn(b.name) }))
    .sort(byDate);
  const remote: BranchRow[] = [];
  for (const b of branches) {
    if (!b.isRemote) continue;
    const remoteName = remoteOf(b.name, remotes);
    if (!remoteName) continue;
    const short = b.name.slice(remoteName.length + 1);
    if (!short || short === "HEAD" || localNames.has(short)) continue;
    remote.push({ ref: b.name, name: short, local: false, date: b.lastCommitDate, openIn: null });
  }
  return [...local, ...remote.sort(byDate)];
}

/** Pure. The open PRs as rows. */
export function prRows(prs: readonly PullRequest[]): PrRow[] {
  return prs.map((p) => ({
    number: p.number,
    title: p.title,
    author: p.author,
    head: p.branch,
    draft: p.draft,
    fork: p.crossRepo === true,
  }));
}

/** Pure. A home PR as a picker row. */
export function prRowOf(pr: PullRequest): PrRow {
  return prRows([pr])[0];
}

/** Pure. Rows whose text contains every word of `query`, case-insensitive. */
export function filterBranches(rows: readonly BranchRow[], query: string): BranchRow[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [...rows];
  return rows.filter((r) => words.every((w) => r.ref.toLowerCase().includes(w)));
}

export function filterPrs(rows: readonly PrRow[], query: string): PrRow[] {
  const words = query.toLowerCase().replace(/(^|\s)#(?=\d)/g, "$1").split(/\s+/).filter(Boolean);
  if (!words.length) return [...rows];
  return rows.filter((r) => {
    const text = `${r.number} ${r.title} ${r.author} ${r.head}`.toLowerCase();
    return words.every((w) => text.includes(w));
  });
}

export interface NewTaskSourceDeps {
  /** The repository the dialog is open for; null when closed. */
  repoPath: Readonly<Ref<string | null>>;
  /** The task with a local branch checked out (the main checkout included, by its branch), else null. */
  openIn(repoPath: string, branch: string): string | null;
  /** The repository's default branch, when known: "work on" it is not the default mode. */
  defaultBranch(repoPath: string): string | null;
  // Readers, replaceable in tests.
  loadBranches?(repoPath: string): Promise<GitBranch[]>;
  loadPrs?(repoPath: string): Promise<PullRequest[]>;
  remoteProvider?(repoPath: string): Promise<{ provider: string; url: string }>;
}

const message = (err: unknown) => (err as { message?: string })?.message ?? String(err);

export interface NewTaskPicker {
  from: Ref<StartFrom>;
  filter: Ref<string>;
  branches: Readonly<Ref<ListState<BranchRow>>>;
  prs: Readonly<Ref<ListState<PrRow>>>;
  prAvailability: Readonly<Ref<PrAvailability>>;
  visibleBranches: ComputedRef<BranchRow[]>;
  visiblePrs: ComputedRef<PrRow[]>;
  selectedBranch: ComputedRef<BranchRow | null>;
  selectedPr: ComputedRef<PrRow | null>;
  branchMode: Ref<BranchMode>;
  /** What the choice sends to `worktree_create`; undefined for the default base or no selection yet. */
  source: ComputedRef<TaskSourceRequest | undefined>;
  /** The name the choice suggests for the task ("" for none). */
  suggestedName: ComputedRef<string>;
  /** Whether Create may go ahead as far as the choice is concerned. */
  complete: ComputedRef<boolean>;
  setFrom(next: StartFrom): void;
  chooseBranch(row: BranchRow): void;
  choosePr(row: PrRow): void;
  /** Starts on "From a pull request" with `row` chosen, then loads the list; a row the list lacks stays chosen. */
  presetPr(row: PrRow): void;
  setBranchMode(mode: BranchMode): void;
  /** Enter in the filter: selects the first match. */
  chooseFirst(): void;
  /** Loads the list of the current choice again (Retry). */
  retry(): void;
  /** Back to the default base, nothing loaded or selected. */
  reset(): void;
}

export function useNewTaskSource(deps: NewTaskSourceDeps): NewTaskPicker {
  const loadBranches = deps.loadBranches ?? ((repo) => getGitBranches(repo));
  const loadPrs = deps.loadPrs ?? ((repo) => ghListPrs(repo, "open", PR_LIST_LIMIT, 0));
  const remoteProvider = deps.remoteProvider ?? ((repo) => gitRemoteInfo(repo));

  const from = ref<StartFrom>("default");
  const filter = ref("");
  const branches = shallowRef<ListState<BranchRow>>({ status: "idle", rows: [], error: null });
  const prs = shallowRef<ListState<PrRow>>({ status: "idle", rows: [], error: null });
  const prAvailability = ref<PrAvailability>("unknown");
  const branchRef = ref<string | null>(null);
  const prNumber = ref<number | null>(null);
  /** The PR the dialog was opened on: listed until it closes, to come back to. */
  const preset = shallowRef<PrRow | null>(null);
  const branchMode = ref<BranchMode>("work");
  /** One per list, bumped by `reset` and by each load of it: an answer for an earlier one is dropped. */
  let branchGeneration = 0;
  let prGeneration = 0;

  async function loadBranchList() {
    const repo = deps.repoPath.value;
    if (repo === null) return;
    const n = ++branchGeneration;
    branches.value = { status: "loading", rows: [], error: null };
    try {
      const raw = await loadBranches(repo);
      if (n !== branchGeneration) return;
      branches.value = { status: "ready", rows: branchRows(raw, (b) => deps.openIn(repo, b)), error: null };
    } catch (err) {
      if (n === branchGeneration) branches.value = { status: "error", rows: [], error: message(err) };
    }
  }

  async function loadPrList() {
    const repo = deps.repoPath.value;
    if (repo === null) return;
    const n = ++prGeneration;
    prs.value = { status: "loading", rows: [], error: null };
    try {
      if (prAvailability.value === "unknown") {
        const info = await remoteProvider(repo);
        if (n !== prGeneration) return;
        prAvailability.value = info.provider === "github" ? "github" : info.url ? "other" : "none";
      }
      if (prAvailability.value !== "github") {
        prs.value = { status: "idle", rows: [], error: null };
        return;
      }
      const raw = await loadPrs(repo);
      if (n !== prGeneration) return;
      prs.value = { status: "ready", rows: prRows(raw), error: null };
    } catch (err) {
      if (n === prGeneration) prs.value = { status: "error", rows: [], error: message(err) };
    }
  }

  function setFrom(next: StartFrom) {
    if (next === from.value) return;
    from.value = next;
    filter.value = "";
    if (next === "branch" && branches.value.status === "idle") void loadBranchList();
    if (next === "pr" && prs.value.status === "idle" && prAvailability.value !== "other" && prAvailability.value !== "none") {
      void loadPrList();
    }
  }

  const selectedBranch = computed(() => branches.value.rows.find((r) => r.ref === branchRef.value) ?? null);
  /** The loaded PRs, plus the preset one while the list lacks it (loading, failed, or past its limit). */
  const prChoices = computed<PrRow[]>(() => {
    const row = preset.value;
    const rows = prs.value.rows;
    // Where there are no PRs to list, the preset is not shown, so not chosen either.
    const unavailable = prAvailability.value === "other" || prAvailability.value === "none";
    if (!row || unavailable || rows.some((r) => r.number === row.number)) return rows;
    return [row, ...rows];
  });
  const selectedPr = computed(() => prChoices.value.find((r) => r.number === prNumber.value) ?? null);

  function chooseBranch(row: BranchRow) {
    branchRef.value = row.ref;
    const repo = deps.repoPath.value;
    const isDefault = repo !== null && deps.defaultBranch(repo) === row.name;
    // "Work on" is the default, except on the default base itself, and on a
    // branch another task has: that one can only be a start point.
    branchMode.value = row.openIn !== null || isDefault ? "new" : "work";
  }

  function setBranchMode(mode: BranchMode) {
    const row = selectedBranch.value;
    if (mode === "work" && row?.openIn) return;
    branchMode.value = mode;
  }

  function choosePr(row: PrRow) {
    prNumber.value = row.number;
  }

  function presetPr(row: PrRow) {
    // Without a head (a search result), whether it is a fork is not known either.
    preset.value = row.head ? row : { ...row, fork: null };
    prNumber.value = row.number;
    setFrom("pr");
  }

  const visibleBranches = computed(() => filterBranches(branches.value.rows, filter.value));
  const visiblePrs = computed(() => filterPrs(prChoices.value, filter.value));

  function chooseFirst() {
    if (from.value === "branch") {
      const first = visibleBranches.value[0];
      if (first) chooseBranch(first);
    } else if (from.value === "pr") {
      const first = visiblePrs.value[0];
      if (first) choosePr(first);
    }
  }

  function retry() {
    if (from.value === "branch") void loadBranchList();
    else if (from.value === "pr") {
      // A failed provider lookup is read again too.
      if (prAvailability.value !== "github") prAvailability.value = "unknown";
      void loadPrList();
    }
  }

  const source = computed<TaskSourceRequest | undefined>(() => {
    if (from.value === "branch") {
      const row = selectedBranch.value;
      return row ? { kind: "branch", ref: row.ref, mode: branchMode.value } : undefined;
    }
    if (from.value === "pr") {
      const row = selectedPr.value;
      return row ? { kind: "pr", number: row.number } : undefined;
    }
    return undefined;
  });

  const suggestedName = computed(() => {
    if (from.value === "pr") return (selectedPr.value?.title ?? "").slice(0, 64);
    if (from.value === "branch" && branchMode.value === "work") return (selectedBranch.value?.name ?? "").slice(0, 64);
    return "";
  });

  const complete = computed(() => from.value === "default" || source.value !== undefined);

  function reset() {
    branchGeneration++;
    prGeneration++;
    from.value = "default";
    filter.value = "";
    branches.value = { status: "idle", rows: [], error: null };
    prs.value = { status: "idle", rows: [], error: null };
    prAvailability.value = "unknown";
    branchRef.value = null;
    prNumber.value = null;
    preset.value = null;
    branchMode.value = "work";
  }

  return {
    from,
    filter,
    branches,
    prs,
    prAvailability,
    visibleBranches,
    visiblePrs,
    selectedBranch,
    selectedPr,
    branchMode,
    source,
    suggestedName,
    complete,
    setFrom,
    chooseBranch,
    choosePr,
    presetPr,
    setBranchMode,
    chooseFirst,
    retry,
    reset,
  };
}
