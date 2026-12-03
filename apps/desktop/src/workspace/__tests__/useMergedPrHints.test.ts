import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createMergedPrHints } from "../useMergedPrHints";
import type { Task, TaskGroup } from "../useTasks";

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

function group(tasks: Task[], over: Partial<TaskGroup> = {}): TaskGroup {
  return {
    repoPath: "/r",
    name: "r",
    tasks,
    archived: [],
    defaultBranch: "main",
    registryError: null,
    showsArchive: true,
    commonDir: "/r/.git",
    ...over,
  };
}

const PR = { number: 7, url: "https://github.com/o/r/pull/7" };

function setup(opts: { groups?: TaskGroup[]; github?: boolean; branchPr?: (b: string) => Promise<unknown> } = {}) {
  const groups = ref<TaskGroup[]>(opts.groups ?? [group([MAIN, task()])]);
  const focused = ref(true);
  let clock = 1_000_000;
  const branchPr = vi.fn(async (_cwd: string, branch: string) => (opts.branchPr ? opts.branchPr(branch) : PR) as never);
  const isGithub = vi.fn(async () => opts.github ?? true);
  const hints = createMergedPrHints({
    groups,
    branchPr,
    isGithub,
    focused,
    now: () => clock,
    setTimer: () => () => {},
  });
  return { groups, focused, branchPr, isGithub, hints, advance: (ms: number) => (clock += ms) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("createMergedPrHints", () => {
  it("checks_each_candidate_at_most_every_10_minutes", async () => {
    const s = setup();
    await s.hints.tick();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    expect(s.branchPr).toHaveBeenCalledWith("/r", "task/a", "merged");
    expect(s.hints.hintFor(s.groups.value[0].tasks[1])).toEqual(PR);
    s.advance(9 * 60_000);
    await s.hints.tick();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    s.advance(61_000);
    await s.hints.tick();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(2);
    s.hints.stop();
  });

  it("no_check_while_unfocused", async () => {
    const s = setup();
    s.focused.value = false;
    await s.hints.tick();
    await flush();
    expect(s.branchPr).not.toHaveBeenCalled();
    s.focused.value = true;
    await s.hints.tick();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    s.hints.stop();
  });

  it("never_more_than_2_in_flight", async () => {
    let running = 0;
    let peak = 0;
    const releases: Array<() => void> = [];
    const tasks = ["a", "b", "c", "d"].map((n) => task({ id: n, path: `/r.worktrees/${n}`, branch: `task/${n}` }));
    const s = setup({
      groups: [group([MAIN, ...tasks])],
      branchPr: () =>
        new Promise((res) => {
          running++;
          peak = Math.max(peak, running);
          releases.push(() => {
            running--;
            res(null);
          });
        }),
    });
    await s.hints.tick();
    await flush();
    expect(running).toBe(2);
    releases.shift()!();
    await flush();
    expect(running).toBe(2);
    while (releases.length) {
      releases.shift()!();
      await flush();
    }
    expect(peak).toBe(2);
    expect(s.branchPr).toHaveBeenCalledTimes(4);
    s.hints.stop();
  });

  it("skips_main_default_branch_and_non_github", async () => {
    const onDefault = task({ id: "d", path: "/r.worktrees/d", branch: "main" });
    const detached = task({ id: "e", path: "/r.worktrees/e", branch: "" });
    const noId = task({ id: null, path: "/r.worktrees/f", branch: "task/f" });
    const s = setup({ groups: [group([MAIN, onDefault, detached, noId])] });
    await s.hints.tick();
    await flush();
    expect(s.branchPr).not.toHaveBeenCalled();

    const other = setup({ groups: [group([MAIN, task()], { showsArchive: false })] });
    await other.hints.tick();
    await flush();
    expect(other.branchPr).not.toHaveBeenCalled();

    const gitlab = setup({ github: false });
    await gitlab.hints.tick();
    await flush();
    expect(gitlab.branchPr).not.toHaveBeenCalled();
    s.hints.stop();
    other.hints.stop();
    gitlab.hints.stop();
  });

  it("dismissed_number_hides_and_a_new_number_shows", async () => {
    const s = setup();
    await s.hints.tick();
    await flush();
    const t = s.groups.value[0].tasks[1];
    expect(s.hints.hintFor(t)).toEqual(PR);
    expect(s.hints.hintFor({ ...t, dismissedPr: 7 })).toBeNull();
    expect(s.hints.hintFor({ ...t, dismissedPr: 6 })).toEqual(PR);
    s.hints.stop();
  });

  it("a_branch_switch_drops_the_old_hint", async () => {
    const s = setup();
    await s.hints.tick();
    await flush();
    const t = s.groups.value[0].tasks[1];
    expect(s.hints.hintFor(t)).toEqual(PR);
    expect(s.hints.hintFor({ ...t, branch: "task/other" })).toBeNull();
    s.hints.stop();
  });

  it("old_keys_are_pruned_when_a_task_or_branch_is_no_longer_a_candidate", async () => {
    const s = setup();
    await s.hints.tick();
    await flush();
    const t = s.groups.value[0].tasks[1];
    expect(s.hints.hintFor(t)).toEqual(PR);
    s.groups.value = [group([MAIN, { ...t, branch: "task/b" }])];
    s.advance(60_000);
    await s.hints.tick();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(2);
    // Back on the first branch: it is checked afresh (its old stamp is gone), not skipped.
    s.groups.value = [group([MAIN, t])];
    s.advance(60_000);
    await s.hints.tick();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(3);
    s.hints.stop();
  });

  it("a_not_github_answer_is_asked_again_after_an_interval", async () => {
    let github = false;
    const groups = ref<TaskGroup[]>([group([MAIN, task()])]);
    let clock = 1_000_000;
    const branchPr = vi.fn(async () => PR as never);
    const hints = createMergedPrHints({
      groups,
      branchPr,
      isGithub: async () => github,
      focused: ref(true),
      now: () => clock,
      setTimer: () => () => {},
    });
    await hints.tick();
    await flush();
    expect(branchPr).not.toHaveBeenCalled();
    github = true;
    clock += 11 * 60_000;
    await hints.tick();
    await flush();
    expect(branchPr).toHaveBeenCalledTimes(1);
    hints.stop();
  });

  it("a_failed_check_is_silent_and_retried_at_the_next_interval", async () => {
    let fail = true;
    const s = setup({
      branchPr: async () => {
        if (fail) throw new Error("offline");
        return PR;
      },
    });
    await s.hints.tick();
    await flush();
    expect(s.hints.hintFor(s.groups.value[0].tasks[1])).toBeNull();
    fail = false;
    s.advance(11 * 60_000);
    await s.hints.tick();
    await flush();
    expect(s.hints.hintFor(s.groups.value[0].tasks[1])).toEqual(PR);
    s.hints.stop();
  });
});
