/**
 * Creating a task ("+" on a repository in the sidebar): a worktree made by
 * the worktree service (trust prompt first, then the creation), selected,
 * then its `setup` run in a read-only tab of the new task's own surface.
 */
import { computed, ref, watch } from "vue";
import { t } from "../composables/useI18n";
import { useWorktreeCreation } from "../composables/useWorktreeCreation";
import { worktreeResolveBase, type WorktreeBaseInfo } from "../utils/backend";
import { worktreeBaseLine } from "../utils/worktreeBaseLine";
import { tw } from "../utils/workspaceStrings";
import { samePath } from "./paths";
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
}) {
  const creation = useWorktreeCreation();

  /** The repository the dialog is open for; null when it is closed. */
  const repoPath = ref<string | null>(null);
  const baseInfo = ref<WorktreeBaseInfo | null>(null);
  const baseFailed = ref(false);
  const busy = ref(false);
  const error = ref<string | null>(null);
  /** Bumped on each open and close: an answer for an earlier opening is dropped. */
  let opening = 0;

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

  function open(path: string) {
    if (busy.value) return;
    const n = ++opening;
    repoPath.value = path;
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
    if (repo === null || busy.value || !name.trim()) return;
    busy.value = true;
    error.value = null;
    let result: Awaited<ReturnType<typeof creation.create>>;
    try {
      result = await creation.create(repo, { name: name.trim(), kind: "task" });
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
    if (created.warnings.length > 0) {
      deps.report(t("worktree.includeWarnings", created.warnings.map((w) => `${w.path} (${w.reason})`).join(", ")));
    }
    // A repository closed during the creation is not listed again: the task
    // cannot be shown, and the selection is not touched.
    let task: { path: string } | undefined;
    if (deps.isOpen(repo)) {
      await deps.refresh(repo);
      task = deps.groups.value
        .find((g) => g.repoPath === repo)
        ?.tasks.find((t) => samePath(t.path, created.path));
    }
    // In this repository's group: another open repository may list the new worktree too.
    if (task) deps.select(task.path, { refresh: false, repoPath: repo });
    else deps.report(tw("newTaskUnlisted", created.path));
    // Not awaited: a long setup runs in its tab, under the listed task's path
    // so it shows in that task's surface (the worktree exists either way). A
    // runner that cannot start is reported by the runner itself; a non-zero
    // exit is in the tab.
    void creation.runSetup(task?.path ?? created.path, repo, created, decision);
  }

  return { repoPath, repoName, baseLine, busy, error, open, cancel, create };
}
