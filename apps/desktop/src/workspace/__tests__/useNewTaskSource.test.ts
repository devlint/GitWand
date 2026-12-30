import { describe, it, expect, vi } from "vitest";
import { ref } from "vue";
import type { GitBranch } from "../../utils/backend";
import type { PullRequest } from "../../utils/backend-pr";
import { branchRows, filterBranches, filterPrs, prRowOf, prRows, useNewTaskSource, type PrRow } from "../useNewTaskSource";

const br = (name: string, over: Partial<GitBranch> = {}): GitBranch => ({
  name, isCurrent: false, isRemote: false, upstream: null, ahead: 0, behind: 0, mainCommitCount: 0, lastCommit: "", lastCommitDate: "2026-12-01T10:00:00+00:00", ...over,
});
const pr = (number: number, over: Partial<PullRequest> = {}): PullRequest =>
  ({ number, title: `PR ${number}`, state: "open", author: "ann", branch: `feat/${number}`, base: "main", draft: false, crossRepo: false, ...over }) as PullRequest;

describe("branchRows", () => {
  it("lists locals first, then remote-only branches, most recent first, marking the ones open in a task", () => {
    const rows = branchRows(
      [
        br("old", { lastCommitDate: "2026-01-01T00:00:00+00:00" }),
        br("new", { lastCommitDate: "2026-12-10T00:00:00+00:00" }),
        br("origin/new", { isRemote: true }),
        br("origin/only-remote", { isRemote: true, lastCommitDate: "2026-12-12T00:00:00+00:00" }),
        br("origin/older-remote", { isRemote: true, lastCommitDate: "2026-02-01T00:00:00+00:00" }),
        br("feature/x", { lastCommitDate: "2026-06-01T00:00:00+00:00" }),
      ],
      (b) => (b === "feature/x" ? "Login rework" : null),
    );
    expect(rows.map((r) => r.ref)).toEqual(["new", "feature/x", "old", "origin/only-remote", "origin/older-remote"]);
    expect(rows.find((r) => r.ref === "feature/x")!.openIn).toBe("Login rework");
    const remote = rows.find((r) => r.ref === "origin/only-remote")!;
    expect(remote).toMatchObject({ name: "only-remote", local: false });
  });
});

describe("filters", () => {
  it("branches: every word, case-insensitive", () => {
    const rows = branchRows([br("feature/Login"), br("fix/logout")], () => null);
    expect(filterBranches(rows, "LOG fea").map((r) => r.ref)).toEqual(["feature/Login"]);
    expect(filterBranches(rows, "").length).toBe(2);
  });
  it("PRs: number (with #), title, author, head", () => {
    const rows: PrRow[] = prRows([pr(12, { title: "Fix login", author: "bob" }), pr(7, { title: "Docs" })]);
    expect(filterPrs(rows, "#12").map((r) => r.number)).toEqual([12]);
    expect(filterPrs(rows, "bob").map((r) => r.number)).toEqual([12]);
    expect(filterPrs(rows, "feat/7").map((r) => r.number)).toEqual([7]);
  });
});

function picker(over: Partial<Parameters<typeof useNewTaskSource>[0]> = {}) {
  const repoPath = ref<string | null>("/r");
  const loadBranches = vi.fn(async () => [br("main"), br("feature/x"), br("origin/remote-only", { isRemote: true })]);
  const loadPrs = vi.fn(async () => [pr(1, { title: "From a fork", crossRepo: true }), pr(2)]);
  const remoteProvider = vi.fn(async () => ({ provider: "github", url: "https://github.com/o/r" }));
  const p = useNewTaskSource({
    repoPath,
    openIn: (_r, b) => (b === "main" ? "the main checkout" : null),
    defaultBranch: () => "main",
    loadBranches,
    loadPrs,
    remoteProvider,
    ...over,
  });
  return { p, loadBranches, loadPrs, remoteProvider, repoPath };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("useNewTaskSource", () => {
  it("starts on the default base, loads nothing, sends no source", () => {
    const { p, loadBranches, loadPrs } = picker();
    expect(p.from.value).toBe("default");
    expect(p.source.value).toBeUndefined();
    expect(p.complete.value).toBe(true);
    expect(loadBranches).not.toHaveBeenCalled();
    expect(loadPrs).not.toHaveBeenCalled();
  });

  it("loads a list when its choice is first opened, once", async () => {
    const { p, loadBranches } = picker();
    p.setFrom("branch");
    p.setFrom("default");
    p.setFrom("branch");
    await flush();
    expect(loadBranches).toHaveBeenCalledTimes(1);
    expect(p.branches.value.status).toBe("ready");
    expect(p.complete.value).toBe(false);
  });

  it("'work on' is the default for a branch, pre-fills the name without the remote prefix, and sends the ref", async () => {
    const { p } = picker();
    p.setFrom("branch");
    await flush();
    p.chooseBranch(p.visibleBranches.value.find((r) => r.ref === "origin/remote-only")!);
    expect(p.branchMode.value).toBe("work");
    expect(p.suggestedName.value).toBe("remote-only");
    expect(p.source.value).toEqual({ kind: "branch", ref: "origin/remote-only", mode: "work" });
    p.setBranchMode("new");
    expect(p.source.value).toEqual({ kind: "branch", ref: "origin/remote-only", mode: "new" });
    expect(p.suggestedName.value).toBe("");
  });

  it("the default branch and a branch open in a task can only be a start point", async () => {
    const { p } = picker();
    p.setFrom("branch");
    await flush();
    p.chooseBranch(p.visibleBranches.value.find((r) => r.ref === "main")!);
    expect(p.branchMode.value).toBe("new");
    p.setBranchMode("work");
    expect(p.branchMode.value).toBe("new");
  });

  it("a PR sends its number, suggests its title, and knows it is a fork", async () => {
    const { p } = picker();
    p.setFrom("pr");
    await flush();
    p.choosePr(p.visiblePrs.value[0]);
    expect(p.source.value).toEqual({ kind: "pr", number: 1 });
    expect(p.suggestedName.value).toBe("From a fork");
    expect(p.selectedPr.value!.fork).toBe(true);
  });

  it("Enter selects the first match", async () => {
    const { p } = picker();
    p.setFrom("pr");
    await flush();
    p.filter.value = "#2";
    p.chooseFirst();
    expect(p.source.value).toEqual({ kind: "pr", number: 2 });
  });

  it("a list that fails says so, and Retry loads it again; the other choices still work", async () => {
    let fail = true;
    const { p, loadBranches } = picker({
      loadBranches: vi.fn(async () => {
        if (fail) throw new Error("offline");
        return [br("feature/x")];
      }),
    });
    void loadBranches;
    p.setFrom("branch");
    await flush();
    expect(p.branches.value).toMatchObject({ status: "error", error: "offline" });
    fail = false;
    p.retry();
    await flush();
    expect(p.branches.value.status).toBe("ready");
    p.setFrom("default");
    expect(p.complete.value).toBe(true);
  });

  it("explains why PRs are unavailable on another forge or without a remote, and lists nothing", async () => {
    const other = picker({ remoteProvider: async () => ({ provider: "gitlab", url: "https://gitlab.com/o/r" }) });
    other.p.setFrom("pr");
    await flush();
    expect(other.p.prAvailability.value).toBe("other");
    expect(other.loadPrs).not.toHaveBeenCalled();
    const none = picker({ remoteProvider: async () => ({ provider: "unknown", url: "" }) });
    none.p.setFrom("pr");
    await flush();
    expect(none.p.prAvailability.value).toBe("none");
    expect(none.p.complete.value).toBe(false);
  });

  it("an answer that arrives after a reset is dropped", async () => {
    let release: (b: GitBranch[]) => void = () => {};
    const { p } = picker({ loadBranches: () => new Promise((r) => (release = r)) });
    p.setFrom("branch");
    p.reset();
    release([br("late")]);
    await flush();
    expect(p.branches.value.status).toBe("idle");
    expect(p.from.value).toBe("default");
  });
});

describe("useNewTaskSource — preset PR", () => {
  const colleague = prRowOf(pr(812, { title: "Colleague fix", branch: "" }));
  const fifty = async () => Array.from({ length: 50 }, (_, i) => pr(i + 1));

  it("a home PR becomes the same row the list would give", () => {
    expect(prRowOf(pr(3, { crossRepo: true }))).toEqual(prRows([pr(3, { crossRepo: true })])[0]);
  });

  it("a preset PR outside the list stays chosen, and is in the list shown", async () => {
    const { p } = picker({ loadPrs: fifty });
    p.presetPr(colleague);
    expect(p.source.value).toEqual({ kind: "pr", number: 812 });
    await flush();
    expect(p.prs.value.status).toBe("ready");
    expect(p.from.value).toBe("pr");
    expect(p.source.value).toEqual({ kind: "pr", number: 812 });
    expect(p.suggestedName.value).toBe("Colleague fix");
    expect(p.visiblePrs.value[0].number).toBe(812);
    expect(p.visiblePrs.value.length).toBe(51);
  });

  it("a preset PR in the list uses the list's row", async () => {
    const { p } = picker();
    p.presetPr({ ...colleague, number: 2 });
    await flush();
    expect(p.selectedPr.value!.head).toBe("feat/2");
    expect(p.visiblePrs.value.map((r) => r.number)).toEqual([1, 2]);
  });

  it("a preset PR survives a list error", async () => {
    const { p } = picker({
      loadPrs: async () => {
        throw new Error("offline");
      },
    });
    p.presetPr(colleague);
    await flush();
    expect(p.prs.value.status).toBe("error");
    expect(p.source.value).toEqual({ kind: "pr", number: 812 });
    expect(p.visiblePrs.value.map((r) => r.number)).toEqual([812]);
  });

  it("another PR or another source replaces the choice; the preset stays listed to come back to", async () => {
    const { p } = picker();
    p.presetPr(colleague);
    await flush();
    p.setFrom("default");
    expect(p.source.value).toBeUndefined();
    p.setFrom("pr");
    expect(p.source.value).toEqual({ kind: "pr", number: 812 });
    p.choosePr(p.visiblePrs.value.find((r) => r.number === 2)!);
    expect(p.source.value).toEqual({ kind: "pr", number: 2 });
    expect(p.visiblePrs.value.map((r) => r.number)).toEqual([812, 1, 2]);
    p.choosePr(p.visiblePrs.value[0]);
    expect(p.source.value).toEqual({ kind: "pr", number: 812 });
  });

  it("a preset row with no head has an unknown fork status until the list gives the real one", async () => {
    const { p } = picker();
    p.presetPr(colleague);
    expect(p.selectedPr.value!.fork).toBeNull();
    await flush();
    expect(p.selectedPr.value!.fork).toBeNull();
    p.reset();
    p.presetPr({ ...colleague, number: 1 });
    await flush();
    expect(p.selectedPr.value!.fork).toBe(true);
    p.reset();
    p.presetPr({ ...colleague, head: "feat/812" });
    expect(p.selectedPr.value!.fork).toBe(false);
  });

  it("switching to Branch while the PRs load loses neither list", async () => {
    let releasePrs: (v: PullRequest[]) => void = () => {};
    let releaseBranches: (v: GitBranch[]) => void = () => {};
    const { p } = picker({
      loadPrs: () => new Promise((r) => (releasePrs = r)),
      loadBranches: () => new Promise((r) => (releaseBranches = r)),
    });
    p.presetPr(colleague);
    await flush();
    p.setFrom("branch");
    releasePrs([pr(1)]);
    await flush();
    expect(p.prs.value.status).toBe("ready");
    releaseBranches([br("feature/x")]);
    await flush();
    expect(p.branches.value.status).toBe("ready");
  });

  it("switching to PRs while the branches load loses neither list", async () => {
    let releaseBranches: (v: GitBranch[]) => void = () => {};
    const { p } = picker({ loadBranches: () => new Promise((r) => (releaseBranches = r)) });
    p.setFrom("branch");
    p.setFrom("pr");
    await flush();
    releaseBranches([br("feature/x")]);
    await flush();
    expect(p.prs.value.status).toBe("ready");
    expect(p.branches.value.status).toBe("ready");
  });

  it("a late list answer never replaces a newer choice", async () => {
    let releasePrs: (v: PullRequest[]) => void = () => {};
    const { p } = picker({ loadPrs: () => new Promise((r) => (releasePrs = r)) });
    p.presetPr(colleague);
    await flush();
    p.setFrom("branch");
    await flush();
    p.chooseBranch(p.visibleBranches.value.find((r) => r.ref === "feature/x")!);
    releasePrs([pr(812, { title: "Renamed" }), pr(1)]);
    await flush();
    expect(p.from.value).toBe("branch");
    expect(p.source.value).toEqual({ kind: "branch", ref: "feature/x", mode: "work" });
    expect(p.suggestedName.value).toBe("feature/x");
  });

  it("a preset PR is not chosen where pull requests are unavailable", async () => {
    const { p } = picker({ remoteProvider: async () => ({ provider: "gitlab", url: "https://gitlab.com/o/r" }) });
    p.presetPr(colleague);
    await flush();
    expect(p.source.value).toBeUndefined();
    expect(p.complete.value).toBe(false);
    expect(p.visiblePrs.value).toEqual([]);
  });

  it("reset clears the preset", async () => {
    const { p } = picker({ loadPrs: fifty });
    p.presetPr(colleague);
    await flush();
    p.reset();
    p.setFrom("pr");
    await flush();
    expect(p.selectedPr.value).toBeNull();
    expect(p.visiblePrs.value.length).toBe(50);
  });
});
