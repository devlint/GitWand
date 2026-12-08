/**
 * What follows a worktree's creation, the same for a new task (`useNewTask`)
 * and for one made in the worktree manager (`WorkspaceBody`): its include
 * warnings, every open group of its repository listed again, the new task
 * selected when asked, an unlisted one said, then its setup run under the
 * new task, so the setup tab shows in that task's surface.
 */
import { t } from "../composables/useI18n";
import type { CreatedWorktree } from "../utils/backend";
import type { HookTrustDecision } from "../composables/useWorktreeHookTrust";
import { tw } from "../utils/workspaceStrings";
import { samePath } from "./paths";
import type { TaskGroup } from "./useTasks";

type Groups = { readonly value: readonly TaskGroup[] };

/**
 * Lists again every open group of the repository (its own and those sharing
 * its git common dir: another open checkout of it lists the worktree too).
 */
export async function refreshRepository(groups: Groups, refresh: (repoPath: string) => Promise<void>, repoPath: string): Promise<void> {
  const dir = groups.value.find((g) => g.repoPath === repoPath)?.commonDir ?? null;
  const same = groups.value.filter(
    (g) => g.repoPath === repoPath || (dir !== null && g.commonDir !== null && samePath(g.commonDir, dir)),
  );
  await Promise.all((same.length ? same.map((g) => g.repoPath) : [repoPath]).map((r) => refresh(r)));
}

export interface AfterCreationDeps {
  groups: Groups;
  /** Whether a repository is still open in the sidebar. */
  isOpen(repoPath: string): boolean;
  refresh(repoPath: string): Promise<void>;
  select(path: string, opts?: { refresh?: boolean; repoPath?: string }): void;
  /** Adds a message to the shell's error lines. */
  report(text: string): void;
  /** The setup run after a creation (`useWorktreeCreation().runSetup`). */
  runSetup(
    scope: string,
    cwd: string,
    created: Pick<CreatedWorktree, "path" | "name">,
    decision: HookTrustDecision,
  ): Promise<unknown>;
}

export interface Creation {
  /** The repository (its group's path) the worktree was created in. */
  repo: string;
  created: CreatedWorktree;
  decision: HookTrustDecision;
  /** Select the new task (a new task, the manager's quick create). */
  select: boolean;
}

export function createAfterCreation(deps: AfterCreationDeps): (c: Creation) => Promise<void> {
  return async function afterCreation({ repo, created, decision, select }: Creation): Promise<void> {
    if (created.warnings.length > 0) {
      deps.report(t("worktree.includeWarnings", created.warnings.map((w) => `${w.path} (${w.reason})`).join(", ")));
    }
    // A repository closed during the creation is not listed again: the task
    // cannot be shown, and the selection is not touched.
    let task: { path: string } | undefined;
    if (deps.isOpen(repo)) {
      await refreshRepository(deps.groups, deps.refresh, repo);
      task = deps.groups.value
        .find((g) => g.repoPath === repo)
        ?.tasks.find((x) => samePath(x.path, created.path));
    }
    // In this repository's group: another open repository may list the new worktree too.
    if (!task) deps.report(tw("newTaskUnlisted", created.path));
    else if (select) deps.select(task.path, { refresh: false, repoPath: repo });
    // Not awaited: a long setup runs in its tab, under the listed task's path
    // so it shows in that task's surface (the worktree exists either way). A
    // runner that cannot start is reported by the runner itself; a non-zero
    // exit is in the tab.
    void deps.runSetup(task?.path ?? created.path, repo, created, decision);
  };
}
