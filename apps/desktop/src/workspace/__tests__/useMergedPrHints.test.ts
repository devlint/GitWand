import { describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { createMergedPrHints } from "../useMergedPrHints";
import type { Task, TaskGroup } from "../useTasks";
import type { MergedRead } from "../useWorkspacePrs";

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

/** What `gh_branch_pr` answers: its head is the task's HEAD ("abc"). */
const PR = { number: 7, url: "https://github.com/o/r/pull/7", head_ref_oid: "abc" };
const HINT = { number: 7, url: "https://github.com/o/r/pull/7", headOid: "abc" };

function setup(opts: { groups?: TaskGroup[]; github?: boolean; merged?: MergedRead; branchPr?: (b: string) => Promise<unknown> } = {}) {
  const groups = ref<TaskGroup[]>(opts.groups ?? [group([MAIN, task()])]);
  const focused = ref(true);
  let clock = 1_000_000;
  const branchPr = vi.fn(async (_cwd: string, branch: string) => (opts.branchPr ? opts.branchPr(branch) : PR) as never);
  const isGithub = vi.fn(async () => opts.github ?? true);
  const merged = ref<MergedRead>(opts.merged ?? "unread");
  const hints = createMergedPrHints({
    groups,
    branchPr,
    isGithub,
    merged: () => merged.value,
    focused,
    now: () => clock,
    setTimer: () => () => {},
  });
  return { groups, focused, branchPr, isGithub, merged, hints, advance: (ms: number) => (clock += ms) };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("createMergedPrHints", () => {
  it("checks_each_candidate_at_most_every_10_minutes", async () => {
    const s = setup();
    await s.hints.tick();
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    expect(s.branchPr).toHaveBeenCalledWith("/r", "task/a", "merged");
    expect(s.hints.hintFor(s.groups.value[0].tasks[1])).toEqual(HINT);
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
    expect(s.hints.hintFor(t)).toEqual(HINT);
    expect(s.hints.hintFor({ ...t, dismissedPr: 7 })).toBeNull();
    expect(s.hints.hintFor({ ...t, dismissedPr: 6 })).toEqual(HINT);
    s.hints.stop();
  });

  it("a_branch_switch_drops_the_old_hint", async () => {
    const s = setup();
    await s.hints.tick();
    await flush();
    const t = s.groups.value[0].tasks[1];
    expect(s.hints.hintFor(t)).toEqual(HINT);
    expect(s.hints.hintFor({ ...t, branch: "task/other" })).toBeNull();
    s.hints.stop();
  });

  it("old_keys_are_pruned_when_a_task_or_branch_is_no_longer_a_candidate", async () => {
    const s = setup();
    await s.hints.tick();
    await flush();
    const t = s.groups.value[0].tasks[1];
    expect(s.hints.hintFor(t)).toEqual(HINT);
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

  it("a merged PR whose head is not the task's HEAD is not this task's (a reused branch name)", async () => {
    const s = setup({ branchPr: async () => ({ ...PR, head_ref_oid: "0ld0ld" }) });
    await s.hints.tick();
    await flush();
    const t = s.groups.value[0].tasks[1];
    expect(s.hints.hintFor(t)).toBeNull();
    // The task's HEAD at that commit (short or full spelling): the hint shows.
    expect(s.hints.hintFor({ ...t, head: "0ld0ld" })).toEqual({ ...HINT, headOid: "0ld0ld" });
    expect(s.hints.hintFor({ ...t, head: "0LD0" })).toEqual({ ...HINT, headOid: "0ld0ld" });
    expect(s.hints.hintFor({ ...t, head: "" })).toBeNull();
    s.hints.stop();
  });

  it("an answer for a task that stopped being a candidate meanwhile is dropped", async () => {
    let answer!: (v: unknown) => void;
    const s = setup({ branchPr: () => new Promise((r) => (answer = r)) });
    await s.hints.tick();
    await flush();
    const t = s.groups.value[0].tasks[1];
    // Archived while the check runs: no longer listed.
    s.groups.value = [group([MAIN])];
    answer(PR);
    await flush();
    // Back (restored): no stale hint from the check that ran while it was away.
    s.groups.value = [group([MAIN, t])];
    expect(s.hints.hintFor(t)).toBeNull();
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
      merged: () => "unread",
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
    expect(s.hints.hintFor(s.groups.value[0].tasks[1])).toEqual(HINT);
    s.hints.stop();
  });
});

describe("createMergedPrHints: what the PR store read", () => {
  const read = (over: object = {}) => ({ number: 7, url: HINT.url, branch: "task/a", headRefOid: "abc", mergedAt: "2026-01-01T00:00:00Z", ...over });
  const store = (...prs: object[]) => prs as unknown as MergedRead;

  it("no check of its own before the store read, nor for what it covers; one as soon as it could not", async () => {
    const s = setup({ merged: "pending" });
    await s.hints.tick();
    await flush();
    s.merged.value = store();
    s.advance(60_000);
    await s.hints.tick();
    await flush();
    expect(s.branchPr).not.toHaveBeenCalled();
    s.merged.value = "unread";
    await flush();
    expect(s.branchPr).toHaveBeenCalledTimes(1);
    s.hints.stop();
  });

  it("the hint is the last merged PR at the task's HEAD, dismissed by number", () => {
    const s = setup({ merged: store(read({ number: 3 }), read({ mergedAt: "2026-01-02T00:00:00Z" }), read({ number: 9, headRefOid: "0ld", mergedAt: "2026-01-03T00:00:00Z" })) });
    const t = s.groups.value[0].tasks[1];
    expect(s.hints.hintFor(t)).toEqual(HINT);
    expect(s.hints.hintFor({ ...t, dismissedPr: 7 })).toBeNull();
    expect(s.hints.hintFor({ ...t, head: "fff" })).toBeNull();
    s.hints.stop();
  });

  it("never on the main checkout or the default branch", () => {
    const onDefault = task({ id: "d", path: "/r.worktrees/d", branch: "main" });
    const s = setup({ groups: [group([MAIN, onDefault])], merged: store(read({ branch: "main" })) });
    for (const t of s.groups.value[0].tasks) expect(s.hints.hintFor(t)).toBeNull();
    s.hints.stop();
  });
});
