import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createAfterCreation, refreshRepository, type AfterCreationDeps } from "../afterCreation";
import type { Task, TaskGroup } from "../useTasks";
import type { CreatedWorktree } from "../../utils/backend";
import type { HookTrustDecision } from "../../composables/useWorktreeHookTrust";
import { t } from "../../composables/useI18n";
import { tw } from "../../utils/workspaceStrings";

const task = (path: string, repoPath: string): Task => ({
  repoPath, path, branch: "b", head: "abc", isMain: path === repoPath, isLocked: false,
  error: null, id: path, name: null, owned: true, dismissedPr: null,
});

function group(repoPath: string, tasks: Task[], commonDir: string | null = "/r/.git"): TaskGroup {
  return { repoPath, name: repoPath, tasks, archived: [], defaultBranch: "main", registryError: null, showsArchive: true, commonDir };
}

const created = (over: Partial<CreatedWorktree> = {}): CreatedWorktree =>
  ({ path: "/r.worktrees/new", name: "new", warnings: [], ...over }) as CreatedWorktree;
const decision = { trusted: true } as unknown as HookTrustDecision;

function setup(opts: { open?: boolean; listsNew?: boolean } = {}) {
  const groups = ref<TaskGroup[]>([group("/r", [task("/r", "/r")]), group("/r.worktrees/a", [task("/r.worktrees/a", "/r.worktrees/a")]), group("/other", [], "/other/.git")]);
  const calls: string[] = [];
  const deps: AfterCreationDeps = {
    groups,
    isOpen: () => opts.open ?? true,
    refresh: vi.fn(async (r: string) => {
      calls.push(`refresh ${r}`);
      if ((opts.listsNew ?? true) && r === "/r") groups.value = [group("/r", [task("/r", "/r"), task("/r.worktrees/new", "/r")]), ...groups.value.slice(1)];
    }),
    select: vi.fn((p: string, o?: { repoPath?: string }) => void calls.push(`select ${p} in ${o?.repoPath}`)),
    report: vi.fn((m: string) => void calls.push(`report ${m}`)),
    runSetup: vi.fn(async (scope: string, cwd: string) => void calls.push(`setup ${scope} from ${cwd}`)),
  };
  return { after: createAfterCreation(deps), deps, calls, groups };
}

describe("afterCreation", () => {
  it("lists every group of the repository again, selects the new task, runs its setup under it", async () => {
    const { after, calls } = setup();
    await after({ repo: "/r", created: created(), decision, select: true });
    expect(calls).toEqual([
      "refresh /r",
      "refresh /r.worktrees/a",
      "select /r.worktrees/new in /r",
      "setup /r.worktrees/new from /r",
    ]);
  });

  it("does not select when not asked (the manager without quick create)", async () => {
    const { after, calls } = setup();
    await after({ repo: "/r", created: created(), decision, select: false });
    expect(calls.some((c) => c.startsWith("select"))).toBe(false);
    expect(calls).toContain("setup /r.worktrees/new from /r");
  });

  it("reports the include warnings first", async () => {
    const { after, calls } = setup();
    await after({ repo: "/r", created: created({ warnings: [{ path: ".env", reason: "missing" }] } as never), decision, select: true });
    expect(calls[0]).toBe(`report ${t("worktree.includeWarnings", ".env (missing)")}`);
  });

  it("an unlisted worktree is said, and its setup runs under its own path", async () => {
    const { after, calls, deps } = setup({ listsNew: false });
    await after({ repo: "/r", created: created(), decision, select: true });
    expect(deps.select).not.toHaveBeenCalled();
    expect(calls).toContain(`report ${tw("newTaskUnlisted", "/r.worktrees/new")}`);
    expect(calls[calls.length - 1]).toBe("setup /r.worktrees/new from /r");
  });

  it("a repository closed meanwhile is not listed again, nor the selection touched", async () => {
    const { after, calls, deps } = setup({ open: false });
    await after({ repo: "/r", created: created(), decision, select: true });
    expect(deps.refresh).not.toHaveBeenCalled();
    expect(deps.select).not.toHaveBeenCalled();
    expect(calls).toEqual([`report ${tw("newTaskUnlisted", "/r.worktrees/new")}`, "setup /r.worktrees/new from /r"]);
  });
});

describe("refreshRepository", () => {
  it("a repository not listed is refreshed alone", async () => {
    const refresh = vi.fn(async () => {});
    await refreshRepository(ref<TaskGroup[]>([]), refresh, "/x");
    expect(refresh.mock.calls).toEqual([["/x"]]);
  });
});
