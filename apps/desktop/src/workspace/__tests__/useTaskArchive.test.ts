import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createTaskArchive, type TaskArchiveDeps } from "../useTaskArchive";
import type { ArchivedTask, Task, TaskGroup } from "../useTasks";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import { tw, unsavedLine } from "../../utils/workspaceStrings";

function task(over: Partial<Task> = {}): Task {
  return {
    repoPath: "/r",
    path: "/r.worktrees/fix",
    branch: "task/fix",
    head: "abc",
    isMain: false,
    isLocked: false,
    error: null,
    id: "t1",
    name: "Fix",
    owned: true,
    dismissedPr: null,
    ...over,
  };
}
const MAIN = task({ path: "/r", branch: "main", isMain: true, id: "t0", name: null, owned: false, dismissedPr: null });

function group(tasks: Task[], archived: ArchivedTask[] = []): TaskGroup {
  return {
    repoPath: "/r",
    name: "r",
    tasks,
    archived,
    defaultBranch: "main",
    registryError: null,
    showsArchive: true,
    commonDir: "/r/.git",
  };
}

function tab(over: Partial<TerminalTab> = {}): TerminalTab {
  return {
    id: 1,
    sessionId: 1,
    title: "",
    titleManual: false,
    alive: true,
    type: "shell",
    hasUnread: false,
    cwd: "/r.worktrees/fix",
    readOnly: false,
    status: "unknown",
    statusSource: null,
    statusSince: 0,
    agentSeen: null,
    hooked: false,
    ...over,
  } as TerminalTab;
}

function setup(opts: { groups?: TaskGroup[]; tabs?: Record<string, TerminalTab[]>; confirm?: boolean; unsaved?: Record<string, number>; selected?: string | null; home?: boolean } = {}) {
  const groups = ref<TaskGroup[]>(opts.groups ?? [group([MAIN, task()])]);
  const calls: string[] = [];
  const deps: TaskArchiveDeps = {
    groups,
    tasks: {
      refresh: vi.fn(async (r: string) => void calls.push(`refresh ${r}`)),
      select: vi.fn((p: string) => void calls.push(`select ${p}`)),
      archiveHidden: vi.fn(async (t: Task) => void calls.push(`archiveHidden ${t.id}`)),
      restore: vi.fn(async (_g: TaskGroup, a: ArchivedTask) => void calls.push(`restore ${a.id}`)),
      forget: vi.fn(async (_g: TaskGroup, a: ArchivedTask) => void calls.push(`forget ${a.id}`)),
    },
    tabsOf: (p) => opts.tabs?.[p] ?? [],
    disposeScope: vi.fn(async (p: string) => void calls.push(`dispose ${p}`)),
    confirm: vi.fn(async (o) => {
      calls.push(`confirm ${o.message}`);
      return opts.confirm ?? true;
    }),
    agentLock: vi.fn(async (_c: string, p: string, active: boolean) => {
      calls.push(`lock ${p} ${active}`);
      return "unchanged" as const;
    }),
    restoreSnapshot: vi.fn(),
    runSetup: vi.fn(async () => {}),
    report: vi.fn((m: string) => void calls.push(`report ${m}`)),
    unsavedOf: (p) => (opts.unsaved?.[p] ? unsavedLine(opts.unsaved[p]) : ""),
    discarding: vi.fn(),
    selectedPath: () => (opts.selected === undefined ? "/r.worktrees/fix" : opts.selected),
    homeShown: () => opts.home ?? false,
  };
  const archive = createTaskArchive(deps);
  return { archive, deps, calls, groups };
}

describe("useTaskArchive", () => {
  it("archiving_an_owned_task_opens_the_removal_dialog_after_lifting_our_lock", async () => {
    const { archive, calls } = setup();
    await archive.archive(task());
    expect(calls).toEqual(["lock /r.worktrees/fix false"]);
    expect(archive.removal.value).toEqual({ cwd: "/r", repoPath: "/r", path: "/r.worktrees/fix" });
  });

  it("the removal done: lists the repository again, selects its main task", async () => {
    const { archive, calls } = setup();
    await archive.archive(task());
    calls.length = 0;
    await archive.removalDone();
    expect(archive.removal.value).toBeNull();
    // The teardown tab has no row left: the removed task's scope is closed.
    expect(calls).toEqual(["dispose /r.worktrees/fix", "refresh /r", "select /r"]);
  });

  it("the removal done while the home shows: no task is selected", async () => {
    const { archive, calls } = setup({ selected: null, home: true });
    await archive.archive(task());
    calls.length = 0;
    await archive.removalDone();
    expect(calls).toEqual(["dispose /r.worktrees/fix", "refresh /r"]);
  });

  it("the removal done from another task (the worktree manager): the selection stays", async () => {
    const other = task({ path: "/r.worktrees/other", id: "t2", name: "Other" });
    const { archive, calls } = setup({ groups: [group([MAIN, task(), other])], selected: other.path });
    await archive.archive(task());
    calls.length = 0;
    await archive.removalDone();
    expect(calls).toEqual(["dispose /r.worktrees/fix", "refresh /r"]);
  });

  it("the removal done with the selection gone from the list: its main task is selected", async () => {
    const { archive, calls } = setup({ selected: "/elsewhere" });
    await archive.archive(task());
    calls.length = 0;
    await archive.removalDone();
    expect(calls).toEqual(["dispose /r.worktrees/fix", "refresh /r", "select /r"]);
  });

  it("refusal says why a task cannot be archived now", async () => {
    const { archive } = setup();
    expect(archive.refusal(task())).toBeNull();
    expect(archive.refusal(task({ id: null }))).toBe(tw("archive.noRecord", "Fix"));
    await archive.archive(task());
    // The removal dialog is open: another archive waits.
    expect(archive.refusal(task({ path: "/r.worktrees/b", id: "t2" }))).toBe(tw("archive.busy"));
  });

  it("the dialog closed without removing: our lock is set again while an agent still runs", async () => {
    const agent = tab({ type: "claude", agentSeen: "claude", status: "working" });
    const { archive, calls } = setup({ tabs: { "/r.worktrees/fix": [agent] } });
    await archive.archive(task());
    calls.length = 0;
    await archive.removalClosed();
    expect(archive.removal.value).toBeNull();
    expect(calls).toEqual(["lock /r.worktrees/fix true"]);
  });

  it("the dialog closed without removing: no lock when no agent runs (a plain shell, an exited agent)", async () => {
    const shell = tab();
    const exited = tab({ id: 2, type: "claude", agentSeen: "claude", status: "exited" });
    const { archive, calls } = setup({ tabs: { "/r.worktrees/fix": [shell, exited] } });
    await archive.archive(task());
    calls.length = 0;
    await archive.removalClosed();
    expect(calls).toEqual([]);
  });

  it("a worktree opened as the repository is removed from the main checkout", async () => {
    const linked = task({ repoPath: "/r.worktrees/fix" });
    const main = { ...MAIN, repoPath: "/r.worktrees/fix" };
    const g = { ...group([main, linked]), repoPath: "/r.worktrees/fix" };
    const { archive } = setup({ groups: [g] });
    await archive.archive(linked);
    expect(archive.removal.value).toEqual({ cwd: "/r", repoPath: "/r.worktrees/fix", path: "/r.worktrees/fix" });
  });

  it("archiving_a_foreign_task_with_sessions_asks_then_closes_them", async () => {
    const foreign = task({ owned: false, dismissedPr: null });
    const tabs = { "/r.worktrees/fix": [tab(), tab({ id: 2 }), tab({ id: 3, alive: false })] };
    const { archive, calls, deps } = setup({ groups: [group([MAIN, foreign])], tabs });
    await archive.archive(foreign);
    expect(calls).toEqual([
      `confirm ${tw("archive.closesSessions", 2)}`,
      "dispose /r.worktrees/fix",
      "archiveHidden t1",
    ]);
    expect(vi.mocked(deps.confirm).mock.calls[0][0]).toMatchObject({
      title: tw("archive.title", "Fix"),
      confirmLabel: tw("archive.confirm"),
      danger: true,
    });
    expect(archive.removal.value).toBeNull();
  });

  it("sessions and unsaved tabs together: the button names the edits that are lost", async () => {
    const foreign = task({ owned: false, dismissedPr: null });
    const { archive, deps } = setup({
      groups: [group([MAIN, foreign])],
      tabs: { "/r.worktrees/fix": [tab()] },
      unsaved: { "/r.worktrees/fix": 2 },
    });
    await archive.archive(foreign);
    expect(vi.mocked(deps.confirm).mock.calls[0][0]).toMatchObject({ confirmLabel: tw("archive.confirmDiscard") });
  });

  it("a foreign task with sessions: Cancel keeps everything", async () => {
    const foreign = task({ owned: false, dismissedPr: null });
    const { archive, calls } = setup({
      groups: [group([MAIN, foreign])],
      tabs: { "/r.worktrees/fix": [tab()] },
      confirm: false,
    });
    await archive.archive(foreign);
    expect(calls).toEqual([`confirm ${tw("archive.closesSessions", 1)}`]);
  });

  it("a foreign task whose sessions cannot be closed is reported and not hidden", async () => {
    const foreign = task({ owned: false, dismissedPr: null });
    const { archive, calls, deps } = setup({ groups: [group([MAIN, foreign])] });
    vi.mocked(deps.disposeScope).mockRejectedValue(new Error("pty stuck"));
    await archive.archive(foreign);
    expect(calls).toEqual([`report ${tw("task.actionFailed", "pty stuck")}`]);
    expect(deps.tasks.archiveHidden).not.toHaveBeenCalled();
  });

  it("a hidden task's restore whose listing cannot read the registry back is not a success", async () => {
    const hidden: ArchivedTask = { id: "h", path: "/x/h", name: null, archivedAt: 1, removed: false, snapshotId: null, gone: false };
    const g = group([MAIN], [hidden]);
    const { archive, deps, groups } = setup({ groups: [g] });
    vi.mocked(deps.tasks.restore).mockImplementation(async () => {
      groups.value = [{ ...groups.value[0], archived: [], registryError: "unreadable" }];
    });
    await archive.restore(g, hidden);
    expect(archive.failed.value.has("h")).toBe(true);
  });

  it("archiving_a_foreign_task_without_sessions_hides_it_at_once", async () => {
    const foreign = task({ owned: false, dismissedPr: null });
    const { archive, calls } = setup({ groups: [group([MAIN, foreign])] });
    await archive.archive(foreign);
    expect(calls).toEqual(["dispose /r.worktrees/fix", "archiveHidden t1"]);
  });

  it("never archives the main checkout or a task without an id", async () => {
    const { archive, calls } = setup();
    await archive.archive(MAIN);
    await archive.archive(task({ id: null }));
    expect(calls).toEqual([]);
    expect(archive.removal.value).toBeNull();
  });

  it("archived_section_restore_hidden_and_removed", async () => {
    const hidden: ArchivedTask = { id: "h", path: "/x/h", name: "Hidden", archivedAt: 1, removed: false, snapshotId: null, gone: false };
    const removed: ArchivedTask = { id: "d", path: "/x/d", name: "Done", archivedAt: 1, removed: true, snapshotId: "s1", gone: false };
    const g = group([MAIN], [hidden, removed]);
    const { archive, calls, deps, groups } = setup({ groups: [g] });

    // Hidden: the registry brings it back among the listed tasks.
    vi.mocked(deps.tasks.restore).mockImplementation(async (_g, a) => {
      calls.push(`restore ${a.id}`);
      const g0 = groups.value[0];
      groups.value = [{ ...g0, archived: g0.archived.filter((x) => x.id !== a.id), tasks: [...g0.tasks, task({ id: a.id, path: a.path })] }];
    });
    await archive.restore(g, hidden);
    expect(calls).toEqual(["restore h"]);
    expect(archive.failed.value.has("h")).toBe(false);

    // Removed: recreated from its snapshot under its name, listed, selected, set up.
    calls.length = 0;
    const created = { path: "/x/done-restored", name: "done-restored", warnings: [] };
    const decision = { choice: "run" };
    vi.mocked(deps.restoreSnapshot).mockResolvedValue({ created, decision } as never);
    vi.mocked(deps.tasks.refresh).mockImplementation(async (r) => {
      calls.push(`refresh ${r}`);
      groups.value = [{ ...groups.value[0], archived: [], tasks: [MAIN, task({ path: "/x/done-restored", name: "Done" })] }];
    });
    await archive.restore(g, removed);
    expect(deps.restoreSnapshot).toHaveBeenCalledWith("/r", "s1", "Done");
    expect(calls).toEqual(["refresh /r", "select /x/done-restored"]);
    expect(deps.runSetup).toHaveBeenCalledWith("/x/done-restored", "/r", created, decision);
  });

  it("a restore that fails offers Forget", async () => {
    const hidden: ArchivedTask = { id: "h", path: "/x/h", name: null, archivedAt: 1, removed: false, snapshotId: null, gone: false };
    const removed: ArchivedTask = { id: "d", path: "/x/d", name: null, archivedAt: 1, removed: true, snapshotId: "s1", gone: false };
    const g = group([MAIN], [hidden, removed]);
    const { archive, deps, calls } = setup({ groups: [g] });
    // Hidden: still archived after the registry call (its worktree is gone).
    await archive.restore(g, hidden);
    expect(archive.failed.value.has("h")).toBe(true);
    // Removed: the snapshot restore throws.
    vi.mocked(deps.restoreSnapshot).mockRejectedValue(new Error("Snapshot s1 not found."));
    await archive.restore(g, removed);
    expect(archive.failed.value.has("d")).toBe(true);
    expect(calls).toContain(`report ${tw("task.actionFailed", "Snapshot s1 not found.")}`);
    expect(deps.runSetup).not.toHaveBeenCalled();
    // Forget clears it.
    await archive.forget(g, removed);
    expect(archive.failed.value.has("d")).toBe(false);
    expect(calls).toContain("forget d");
  });

  it("a hidden task that leaves the archive without being listed is not a success", async () => {
    const hidden: ArchivedTask = { id: "h", path: "/x/h", name: "Hidden", archivedAt: 1, removed: false, snapshotId: null, gone: false };
    const g = group([MAIN], [hidden]);
    const { archive, deps, groups } = setup({ groups: [g] });
    // Made active, then dropped by the sync (its worktree is not listed): it vanished.
    vi.mocked(deps.tasks.restore).mockImplementation(async () => {
      groups.value = [{ ...groups.value[0], archived: [] }];
    });
    await archive.restore(g, hidden);
    expect(archive.failed.value.has("h")).toBe(true);
  });

  it("a hidden task whose worktree is gone offers Forget only", async () => {
    const gone: ArchivedTask = { id: "h", path: "/x/h", name: "Hidden", archivedAt: 1, removed: false, snapshotId: null, gone: true };
    const g = group([MAIN], [gone]);
    const { archive, deps } = setup({ groups: [g] });
    expect(archive.canRestore(gone)).toBe(false);
    await archive.restore(g, gone);
    expect(deps.tasks.restore).not.toHaveBeenCalled();
  });

  it("removed_task_without_snapshot_offers_forget_only", async () => {
    const gone: ArchivedTask = { id: "d", path: "/x/d", name: "Done", archivedAt: 1, removed: true, snapshotId: null, gone: false };
    const g = group([MAIN], [gone]);
    const { archive, deps, calls } = setup({ groups: [g] });
    expect(archive.canRestore(gone)).toBe(false);
    await archive.restore(g, gone);
    expect(deps.restoreSnapshot).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it("unsaved file tabs are asked about with the sessions in one question, and marked as confirmed", async () => {
    const t = task({ owned: false });
    const { archive, deps, calls } = setup({
      groups: [group([MAIN, t])],
      tabs: { [t.path]: [tab()] },
      unsaved: { [t.path]: 2 },
    });
    await archive.archive(t);
    expect(calls[0]).toContain("2 files have unsaved changes");
    expect(calls[0]).toContain("Live sessions in this task: 1");
    expect(deps.discarding).toHaveBeenCalledWith(t.path, true);
    expect(calls).toContain("archiveHidden " + t.id);
  });

  it("cancelling the unsaved question archives nothing and marks nothing; an owned task asks before our lock is lifted", async () => {
    const { archive, deps, calls } = setup({ confirm: false, unsaved: { "/r.worktrees/fix": 1 } });
    await archive.archive(task());
    expect(calls).toEqual(["confirm 1 file has unsaved changes."]);
    expect(deps.discarding).not.toHaveBeenCalled();
    expect(archive.removal.value).toBeNull();
  });

  it("the mark is cleared even when the registry write or the refresh throws", async () => {
    const t = task({ owned: false });
    const a = setup({ groups: [group([MAIN, t])], unsaved: { [t.path]: 1 } });
    vi.mocked(a.deps.tasks.archiveHidden).mockRejectedValueOnce(new Error("disk"));
    await expect(a.archive.archive(t)).rejects.toThrow("disk");
    expect(a.deps.discarding).toHaveBeenLastCalledWith(t.path, false);

    const b = setup({ unsaved: { "/r.worktrees/fix": 1 } });
    await b.archive.archive(task());
    vi.mocked(b.deps.tasks.refresh).mockRejectedValueOnce(new Error("git"));
    await expect(b.archive.removalDone()).rejects.toThrow("git");
    expect(b.deps.discarding).toHaveBeenLastCalledWith("/r.worktrees/fix", false);
  });
});
