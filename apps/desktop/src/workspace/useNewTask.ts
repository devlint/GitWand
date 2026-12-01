/**
 * Creating a task ("+" on a repository in the sidebar): a worktree made by
 * the worktree service (trust prompt first, then the creation), selected,
 * then its `setup` run in a read-only tab of the new task's own surface.
 */
import { computed, ref } from "vue";
import { t } from "../composables/useI18n";
import { useWorktreeCreation } from "../composables/useWorktreeCreation";
import { worktreeResolveBase, type WorktreeBaseInfo } from "../utils/backend";
import { worktreeBaseLine } from "../utils/worktreeBaseLine";
import type { TaskGroup } from "./useTasks";

const stripSlashes = (p: string) => p.replace(/\/+$/, "");

const message = (err: unknown) => (err as { message?: string })?.message ?? String(err);

export function useNewTask(deps: {
  groups: { readonly value: readonly TaskGroup[] };
  refresh(repoPath: string): Promise<void>;
  select(path: string, opts?: { refresh?: boolean }): void;
  /** The shell's error line. */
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
      error.value = message(err);
      busy.value = false;
      return;
    }
    busy.value = false;
    // Cancelled at the trust prompt: nothing was created, the dialog stays.
    if (!result) return;
    const { created, decision } = result;
    opening++;
    repoPath.value = null;
    if (created.warnings.length > 0) {
      deps.report(t("worktree.includeWarnings", created.warnings.map((w) => `${w.path} (${w.reason})`).join(", ")));
    }
    await deps.refresh(repo);
    // `git worktree list` may spell the path with a trailing slash; nothing more is normalised.
    const wanted = stripSlashes(created.path);
    const task = deps.groups.value
      .find((g) => g.repoPath === repo)
      ?.tasks.find((t) => stripSlashes(t.path) === wanted);
    if (task) deps.select(task.path, { refresh: false });
    // Not awaited: a long setup runs in its tab. A runner that cannot start is
    // reported by the runner itself; a non-zero exit is in the tab.
    void creation.runSetup(task?.path ?? created.path, repo, created, decision);
  }

  return { repoPath, repoName, baseLine, busy, error, open, cancel, create };
}
