import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { reactive, ref } from "vue";
import { createAgentLock } from "../useAgentLock";
import type { Task } from "../useTasks";
import type { TerminalTab } from "../../composables/useTerminalSessions";

function task(over: Partial<Task> = {}): Task {
  return {
    repoPath: "/r",
    path: "/r.worktrees/a",
    branch: "task/a",
    head: "abc",
    isMain: false,
    isLocked: false,
    error: null,
    id: "a",
    name: null,
    owned: true,
    dismissedPr: null,
    ...over,
  };
}
const MAIN = task({ path: "/r", branch: "main", isMain: true, id: "m", owned: false });

function tab(over: Partial<TerminalTab> = {}): TerminalTab {
  return { id: 1, alive: true, status: "working", agentSeen: "claude", ...over } as TerminalTab;
}

function setup(initialTasks: Task[], initialTabs: Record<string, TerminalTab[]>, removalPath: string | null = null) {
  const tasks = ref<Task[]>(initialTasks);
  const tabs = reactive<Record<string, TerminalTab[]>>(initialTabs);
  const removal = ref<string | null>(removalPath);
  const setLock = vi.fn(async () => "locked" as const);
  const lock = createAgentLock({
    tasks: () => tasks.value,
    tabsFor: (p) => tabs[p] ?? [],
    setLock,
    removalPath: () => removal.value,
    debounceMs: 1500,
  });
  return { tasks, tabs, removal, setLock, lock };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const A = "/r.worktrees/a";

describe("createAgentLock", () => {
  it("lock_set_once_for_a_flapping_agent", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    s.tabs[A][0].status = "idle" as never;
    await vi.advanceTimersByTimeAsync(300);
    s.tabs[A][0].status = "yourTurn" as never;
    await vi.advanceTimersByTimeAsync(300);
    s.tabs[A][0].status = "working" as never;
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).toHaveBeenCalledTimes(1);
    expect(s.setLock).toHaveBeenCalledWith("/r", A, true);
    s.lock.stop();
  });

  it("unlock_when_the_last_agent_tab_closes", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    await vi.advanceTimersByTimeAsync(2000);
    s.tabs[A] = [];
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, false],
    ]);
    s.lock.stop();
  });

  it("an_exited_agent_unlocks", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    await vi.advanceTimersByTimeAsync(2000);
    s.tabs[A][0].status = "exited" as never;
    s.tabs[A][0].alive = false;
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).toHaveBeenLastCalledWith("/r", A, false);
    s.lock.stop();
  });

  it("plain_shell_never_locks", async () => {
    const s = setup([MAIN, task()], { [A]: [tab({ agentSeen: null, status: "unknown" })] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.setLock).not.toHaveBeenCalled();
    s.lock.stop();
  });

  it("main_checkout_never_locks", async () => {
    const s = setup([MAIN, task()], { "/r": [tab()] });
    await vi.advanceTimersByTimeAsync(5000);
    expect(s.setLock).not.toHaveBeenCalled();
    s.lock.stop();
  });

  it("repository_closed_unlocks_its_locked_paths", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    await vi.advanceTimersByTimeAsync(2000);
    s.tasks.value = [];
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).toHaveBeenLastCalledWith("/r", A, false);
    s.lock.stop();
  });

  it("does_not_relock_a_path_whose_removal_dialog_is_open", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] }, A);
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.setLock).not.toHaveBeenCalled();
    s.removal.value = null;
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).toHaveBeenCalledWith("/r", A, true);
    s.lock.stop();
  });
});
