/**
 * Creating a task ("+" on a repository in the sidebar): a worktree made by
 * the worktree service (trust prompt first, then the creation), then what
 * `afterCreation` does: listed, selected, its `setup` run in a read-only tab
 * of the new task's own surface.
 */
import { computed, ref, watch } from "vue";
import { useWorktreeCreation } from "../composables/useWorktreeCreation";
import { worktreeResolveBase, type WorktreeBaseInfo } from "../utils/backend";
import { worktreeBaseLine } from "../utils/worktreeBaseLine";
import { tw } from "../utils/workspaceStrings";
import { createAfterCreation } from "./afterCreation";
import { taskTitle } from "./taskLabel";
import { useNewTaskSource, type PrRow } from "./useNewTaskSource";
import type { TaskGroup } from "./useTasks";

const message = (err: unknown) => (err as { message?: string })?.message ?? String(err);

export function useNewTask(deps: {
  groups: { readonly value: readonly TaskGroup[] };
  /** Whether a repository is still open in the sidebar. */
  isOpen(repoPath: string): boolean;
  refresh(repoPath: string): Promise<void>;
  select(path: string, opts?: { refresh?: boolean; repoPath?: string }): void;
  /** Adds a message to the shell's error lines. */
  report(text: string): void;
  /** A task was made from a pull request, and listed: its PR may be read again. */
  madeFromPr?(): void;
}) {
  const creation = useWorktreeCreation();
  const afterCreation = createAfterCreation({
    ...deps,
    runSetup: (scope, cwd, created, decision) => creation.runSetup(scope, cwd, created, decision),
  });

  /** The repository the dialog is open for; null when it is closed. */
  const repoPath = ref<string | null>(null);
  const baseInfo = ref<WorktreeBaseInfo | null>(null);
  const baseFailed = ref(false);
  const busy = ref(false);
  const error = ref<string | null>(null);
  /** Bumped on each open and close: an answer for an earlier opening is dropped. */
  let opening = 0;
  /** "Start from": the default base, another branch, or a PR (see `useNewTaskSource`). */
  const picker = useNewTaskSource({
    repoPath,
    // A branch checked out in a worktree of the repository (the main checkout's
    // included) cannot be worked on by a second task.
    openIn: (repo, branch) => {
      const open = deps.groups.value.find((g) => g.repoPath === repo)?.tasks.find((t) => t.branch === branch);
      return open ? (open.isMain ? tw("newTaskMainCheckout") : taskTitle(open)) : null;
    },
    defaultBranch: (repo) => deps.groups.value.find((g) => g.repoPath === repo)?.defaultBranch ?? null,
  });

  const repoName = computed(() => {
    const path = repoPath.value;
    if (path === null) return "";
    return deps.groups.value.find((g) => g.repoPath === path)?.name ?? path.split(/[\\/]/).pop() ?? path;
  });
  /** A base that could not be resolved shows no line; creation resolves it again. */
  const baseLine = computed(() => (baseFailed.value ? null : worktreeBaseLine(baseInfo.value)));

  // The repository closed under the dialog: it goes too, unless a creation
  // is under way (that one finishes, see `create`).
  watch(
    () => repoPath.value !== null && !deps.isOpen(repoPath.value),
    (gone) => {
      if (gone && !busy.value) cancel();
    },
  );

  /** `opts.pr`: opens with that pull request already chosen. */
  function open(path: string, opts?: { pr?: PrRow }) {
    if (busy.value) return;
    const n = ++opening;
    repoPath.value = path;
    picker.reset();
    if (opts?.pr) picker.presetPr(opts.pr);
    baseInfo.value = null;
    baseFailed.value = false;
    error.value = null;
    worktreeResolveBase(path).then(
      (info) => {
        if (n === opening) baseInfo.value = info;
      },
      () => {
        if (n === opening) baseFailed.value = true;
      },
    );
  }

  function cancel() {
    if (busy.value) return;
    opening++;
    repoPath.value = null;
  }

  async function create(name: string) {
    const repo = repoPath.value;
    if (repo === null || busy.value || !name.trim() || !picker.complete.value) return;
    const source = picker.source.value;
    busy.value = true;
    error.value = null;
    let result: Awaited<ReturnType<typeof creation.create>>;
    try {
      result = await creation.create(repo, { name: name.trim(), kind: "task", ...(source ? { source } : {}) });
    } catch (err) {
      busy.value = false;
      if (deps.isOpen(repo)) {
        error.value = message(err);
      } else {
        // No dialog left to show it in once its repository is closed.
        cancel();
        deps.report(message(err));
      }
      return;
    }
    busy.value = false;
    if (!result) {
      // Cancelled at the trust prompt: nothing was created, the dialog stays
      // (unless its repository was closed meanwhile).
      if (!deps.isOpen(repo)) cancel();
      return;
    }
    const { created, decision } = result;
    opening++;
    repoPath.value = null;
    await afterCreation({ repo, created, decision, select: true });
    if (source?.kind === "pr") deps.madeFromPr?.();
  }

  return { repoPath, repoName, baseLine, busy, error, picker, open, cancel, create };
}
