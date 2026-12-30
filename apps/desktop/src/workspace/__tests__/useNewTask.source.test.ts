// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { ref } from "vue";

const create = vi.fn();
vi.mock("../../composables/useWorktreeCreation", () => ({
  useWorktreeCreation: () => ({ create, runSetup: vi.fn() }),
}));
vi.mock("../afterCreation", () => ({ createAfterCreation: () => vi.fn(async () => {}) }));
vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend")>()),
  worktreeResolveBase: vi.fn(async () => ({ base: {}, dir: "" })),
  getGitBranches: vi.fn(async () => [
    { name: "feature/x", isCurrent: false, isRemote: false, upstream: null, ahead: 0, behind: 0, mainCommitCount: 0, lastCommit: "", lastCommitDate: "2026-12-01T00:00:00+00:00" },
  ]),
  gitRemoteInfo: vi.fn(async () => ({ provider: "github", url: "u" })),
}));
vi.mock("../../utils/backend-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-pr")>()),
  ghListPrs: vi.fn(async () => [{ number: 5, title: "Five", author: "a", branch: "b", draft: false, crossRepo: true }]),
}));

import { useNewTask } from "../useNewTask";

const flush = () => new Promise((r) => setTimeout(r, 0));

const madeFromPr = vi.fn();
function make() {
  return useNewTask({
    groups: ref([
      { repoPath: "/r", name: "r", defaultBranch: "main", tasks: [{ branch: "main", isMain: true, path: "/r", head: "", name: null }], archived: [] },
    ]) as never,
    isOpen: () => true,
    refresh: vi.fn(async () => {}),
    select: vi.fn(),
    report: vi.fn(),
    madeFromPr,
  });
}

beforeEach(() => {
  madeFromPr.mockReset();
  create.mockReset();
  create.mockResolvedValue({ created: { path: "/r.worktrees/x", name: "x", branch: "x" }, decision: { choice: "skip" } });
});

describe("useNewTask — source", () => {
  it("the default base sends no source", async () => {
    const nt = make();
    nt.open("/r");
    await nt.create("x");
    expect(create).toHaveBeenCalledWith("/r", { name: "x", kind: "task" });
  });

  it("a branch sends its ref and mode", async () => {
    const nt = make();
    nt.open("/r");
    nt.picker.setFrom("branch");
    await flush();
    nt.picker.chooseBranch(nt.picker.visibleBranches.value[0]);
    await nt.create("fx");
    expect(create).toHaveBeenCalledWith("/r", { name: "fx", kind: "task", source: { kind: "branch", ref: "feature/x", mode: "work" } });
  });

  it("a PR sends its number; nothing selected refuses to create", async () => {
    const nt = make();
    nt.open("/r");
    nt.picker.setFrom("pr");
    await flush();
    await nt.create("x");
    expect(create).not.toHaveBeenCalled();
    nt.picker.choosePr(nt.picker.visiblePrs.value[0]);
    await nt.create("Five");
    expect(create).toHaveBeenCalledWith("/r", { name: "Five", kind: "task", source: { kind: "pr", number: 5 } });
  });

  it("open with a PR starts on it, and create sends its number", async () => {
    const nt = make();
    const reset = vi.spyOn(nt.picker, "reset");
    const preset = vi.spyOn(nt.picker, "presetPr");
    const row = { number: 812, title: "Colleague fix", author: "a", head: "", draft: false, fork: false };
    nt.open("/r", { pr: row });
    expect(preset).toHaveBeenCalledWith(row);
    expect(reset.mock.invocationCallOrder[0]).toBeLessThan(preset.mock.invocationCallOrder[0]);
    await flush();
    await nt.create("Colleague fix");
    expect(create).toHaveBeenCalledWith("/r", { name: "Colleague fix", kind: "task", source: { kind: "pr", number: 812 } });
  });

  it("says when a task was made from a PR, and only then", async () => {
    const nt = make();
    const row = { number: 812, title: "Colleague fix", author: "a", head: "", draft: false, fork: false };
    nt.open("/r");
    await nt.create("x");
    nt.open("/r", { pr: row });
    create.mockRejectedValueOnce(new Error("no"));
    await nt.create("y");
    expect(madeFromPr).not.toHaveBeenCalled();
    await nt.create("y");
    expect(madeFromPr).toHaveBeenCalledTimes(1);
  });

  it("opening again starts from the default base", async () => {
    const nt = make();
    nt.open("/r");
    nt.picker.setFrom("branch");
    nt.cancel();
    nt.open("/r");
    expect(nt.picker.from.value).toBe("default");
  });
});
