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
    // The agent blinks out and back inside the debounce: nothing is sent for the blink.
    s.tabs[A][0].status = "exited" as never;
    await vi.advanceTimersByTimeAsync(400);
    s.tabs[A][0].status = "working" as never;
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).toHaveBeenCalledTimes(1);
    expect(s.setLock).toHaveBeenCalledWith("/r", A, true);
    // Once locked, a blink shorter than the debounce sends nothing more.
    s.tabs[A][0].alive = false;
    await vi.advanceTimersByTimeAsync(400);
    s.tabs[A][0].alive = true;
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.setLock).toHaveBeenCalledTimes(1);
    s.lock.stop();
  });

  it("a_blink_before_the_first_lock_sends_nothing", async () => {
    const s = setup([MAIN, task()], { [A]: [tab({ status: "exited" })] });
    s.tabs[A][0].status = "working" as never;
    await vi.advanceTimersByTimeAsync(500);
    s.tabs[A][0].status = "exited" as never;
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.setLock).not.toHaveBeenCalled();
    s.lock.stop();
  });

  it("re-takes the lock for a restored agent tab", async () => {
    // After a window reload: the lock was lifted with the old page, the agent
    // still runs, its tab comes back with the kind's agentSeen and no status yet.
    const s = setup([MAIN, task({ isLocked: false })], {
      [A]: [tab({ alive: true, agentSeen: "claude", status: "unknown" } as Partial<TerminalTab>)],
    });
    await vi.advanceTimersByTimeAsync(1400);
    expect(s.setLock).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    expect(s.setLock.mock.calls).toEqual([["/r", A, true]]);
    s.lock.stop();
  });

  it("lifts_a_lock_left_by_an_earlier_page_life", async () => {
    const s = setup([MAIN, task({ isLocked: true })], {});
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock.mock.calls).toEqual([["/r", A, false]]);
    s.lock.stop();
  });

  it("keeps_a_listed_lock_while_an_agent_runs", async () => {
    const s = setup([MAIN, task({ isLocked: true })], { [A]: [tab()] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).not.toHaveBeenCalled();
    s.lock.stop();
  });

  it("an_agent_that_ends_while_the_lock_call_is_in_flight_is_unlocked_after", async () => {
    let release: () => void = () => {};
    const s = setup([MAIN, task()], { [A]: [tab()] });
    s.setLock.mockImplementationOnce(() => new Promise((res) => (release = () => res("locked" as never))));
    await vi.advanceTimersByTimeAsync(1600);
    expect(s.setLock).toHaveBeenCalledTimes(1);
    s.tabs[A] = [];
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).toHaveBeenCalledTimes(1); // one call at a time
    release();
    await vi.advanceTimersByTimeAsync(10);
    expect(s.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, false],
    ]);
    s.lock.stop();
  });

  it("a_failed_call_is_retried_a_few_times", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    s.setLock.mockRejectedValueOnce(new Error("x")).mockRejectedValueOnce(new Error("x"));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.setLock).toHaveBeenCalledTimes(3);
    s.lock.stop();

    const never = setup([MAIN, task()], { [A]: [tab()] });
    never.setLock.mockRejectedValue(new Error("x"));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(never.setLock).toHaveBeenCalledTimes(3);
    never.lock.stop();
  });

  it("a_worktree_listed_under_two_spellings_is_one_path", async () => {
    // Both spellings have an agent tab: without the dedupe the lock is set twice.
    const s = setup([MAIN, task(), task({ path: A + "/" })], { [A]: [tab()], [A + "/"]: [tab()] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).toHaveBeenCalledTimes(1);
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

  it("a lock call that lands after its timeout is undone when the lock is no longer wanted", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    let land: () => void = () => {};
    s.setLock.mockImplementationOnce(() => new Promise((res) => (land = () => res("locked" as never))));
    await vi.advanceTimersByTimeAsync(1500 + 15_000 + 10); // debounce, then the call's timeout
    s.tabs[A] = []; // the agent ends meanwhile
    await vi.advanceTimersByTimeAsync(3000);
    expect(s.setLock.mock.calls).toEqual([["/r", A, true]]);
    land();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, false],
    ]);
    s.lock.stop();
  });

  it("once stopped, a late-landing lock call still leaves a new entry's path to that entry's release", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    let land: () => void = () => {};
    s.setLock.mockImplementationOnce(() => new Promise((res) => (land = () => res("locked" as never))));
    await vi.advanceTimersByTimeAsync(1500 + 15_000 + 10);
    s.tasks.value = [MAIN];
    await vi.advanceTimersByTimeAsync(2000);
    s.tasks.value = [MAIN, task()];
    await vi.advanceTimersByTimeAsync(2000);
    await s.lock.stop();
    // A second stop (unmount after an interface switch) changes nothing: it
    // keeps what the first one saw.
    await s.lock.stop();
    // The new entry's lock was lifted by stop, once.
    expect(s.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, true],
      ["/r", A, false],
    ]);
    land();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.setLock).toHaveBeenCalledTimes(3);
  });

  it("a late-landing lock call leaves alone a path a new entry has locked since", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    let land: () => void = () => {};
    s.setLock.mockImplementationOnce(() => new Promise((res) => (land = () => res("locked" as never))));
    await vi.advanceTimersByTimeAsync(1500 + 15_000 + 10);
    // The repository closes (the entry is dropped), then opens again with the agent still there.
    s.tasks.value = [MAIN];
    await vi.advanceTimersByTimeAsync(2000);
    s.tasks.value = [MAIN, task()];
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, true],
    ]);
    land();
    await vi.advanceTimersByTimeAsync(0);
    // The old call's lock is the new entry's lock now: not undone.
    expect(s.setLock).toHaveBeenCalledTimes(2);
    s.lock.stop();
  });

  it("a lock call that lands after its timeout, once stopped, is undone too", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    let land: () => void = () => {};
    s.setLock.mockImplementationOnce(() => new Promise((res) => (land = () => res("locked" as never))));
    await vi.advanceTimersByTimeAsync(1500 + 15_000 + 10);
    void s.lock.stop();
    land();
    await vi.advanceTimersByTimeAsync(0);
    expect(s.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, false],
    ]);
  });

  it("a_lock_call_that_never_resolves_times_out_and_counts_as_a_failure", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    s.setLock.mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(120_000);
    expect(s.setLock).toHaveBeenCalledTimes(3);
    s.lock.stop();
  });

  it("nothing_runs_after_stop", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    await vi.advanceTimersByTimeAsync(1000);
    s.lock.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(s.setLock).not.toHaveBeenCalled();

    let release: () => void = () => {};
    const t = setup([MAIN, task()], { [A]: [tab()] });
    t.setLock.mockImplementationOnce(() => new Promise((res) => (release = () => res("locked" as never))));
    await vi.advanceTimersByTimeAsync(1600);
    t.tabs[A] = [];
    await vi.advanceTimersByTimeAsync(2000);
    t.lock.stop();
    release();
    await vi.advanceTimersByTimeAsync(5000);
    // The lock that landed after stop comes straight off; nothing else runs.
    expect(t.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, false],
    ]);
  });

  it("stop lifts the locks it applied and resolves once they are off", async () => {
    const s = setup([MAIN, task(), task({ path: "/r.worktrees/b", id: "b" })], { [A]: [tab()] });
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock.mock.calls).toEqual([["/r", A, true]]);
    let done = false;
    const stopping = s.lock.stop().then(() => (done = true));
    // Only the path it locked; a second stop does nothing more.
    expect(s.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, false],
    ]);
    await s.lock.stop();
    await stopping;
    expect(done).toBe(true);
    expect(s.setLock).toHaveBeenCalledTimes(2);
  });

  it("stop clears the timeout of a call still in flight", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    s.setLock.mockImplementation(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(1600);
    expect(s.setLock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(1); // the call's timeout
    let done = false;
    void s.lock.stop().then(() => (done = true));
    // Only the release's own bound is left; it ends the wait after 2 s.
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2000);
    expect(done).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stop waits for a lock call in flight and undoes it, within its bound", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    let land: () => void = () => {};
    s.setLock.mockImplementationOnce(() => new Promise((res) => (land = () => res("locked" as never))));
    await vi.advanceTimersByTimeAsync(1600);
    let done = false;
    const stopping = s.lock.stop().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(500);
    expect(done).toBe(false);
    land();
    await stopping;
    expect(s.setLock.mock.calls).toEqual([
      ["/r", A, true],
      ["/r", A, false],
    ]);
  });

  it("stop gives up after its bound when the backend does not answer", async () => {
    const s = setup([MAIN, task()], { [A]: [tab()] });
    await vi.advanceTimersByTimeAsync(2000);
    s.setLock.mockImplementation(() => new Promise(() => {}));
    let done = false;
    void s.lock.stop().then(() => (done = true));
    await vi.advanceTimersByTimeAsync(1900);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(100);
    expect(done).toBe(true);
  });

  it("a_task_first_listed_unlocked_then_locked_is_reconciled", async () => {
    const s = setup([MAIN, task()], {});
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock).not.toHaveBeenCalled();
    s.tasks.value = [MAIN, task({ isLocked: true })];
    await vi.advanceTimersByTimeAsync(2000);
    expect(s.setLock.mock.calls).toEqual([["/r", A, false]]);
    s.lock.stop();
  });
});
