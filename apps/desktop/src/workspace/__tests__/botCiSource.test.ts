import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { createTaskCiSource, GITHUB_CACHE_MS } from "../botCiSource";
import type { BranchPr, CICheck } from "../../utils/backend-pr";
import type { Task } from "../useTasks";

const task = (over: Partial<Task> = {}): Task => ({
  repoPath: "/r", path: "/r/.wt/a", branch: "feat", head: "abc", isMain: false, isLocked: false,
  error: null, id: "t1", name: null, owned: true, dismissedPr: null, ...over,
});
const pr: BranchPr = {
  number: 7, base: "main", head_ref_oid: "HEAD1", merged_at: null,
  url: "https://github.com/o/r/pull/7", merge_commit_oid: null, is_draft: false,
};
const check = (name: string, conclusion: string, commitSha = "HEAD1"): CICheck => ({
  name, state: "COMPLETED", conclusion, detailsUrl: `https://ci/${name}`, commitSha,
});

function setup(over: { github?: boolean; pr?: BranchPr | null; checks?: CICheck[]; throws?: boolean } = {}) {
  let t = 1_000;
  const isGithub = vi.fn(async () => over.github ?? true);
  const branchPr = vi.fn(async () => {
    if (over.throws) throw new Error("boom https://api.github.com/x?token=SECRET");
    return over.pr === undefined ? pr : over.pr;
  });
  const checks = vi.fn(async () => over.checks ?? []);
  const src = createTaskCiSource({ isGithub, branchPr, checks, now: () => t });
  return { src, isGithub, branchPr, checks, advance: (ms: number) => { t += ms; } };
}

describe("botCiSource", () => {
  it("reports a failing check on the head", async () => {
    const { src } = setup({ checks: [check("build", "FAILURE"), check("lint", "SUCCESS")] });
    const ci = await src.read(task());
    expect(ci).toMatchObject({ prNumber: 7, prUrl: pr.url, headSha: "HEAD1", rollup: { kind: "failing" } });
    expect(ci!.rollup.kind === "failing" && ci!.rollup.failed.map((f) => f.name)).toEqual(["build"]);
  });

  it("ignores a failing check that ran on another commit", async () => {
    const { src } = setup({ checks: [check("build", "FAILURE", "OLD"), check("lint", "SUCCESS")] });
    expect((await src.read(task()))!.rollup.kind).toBe("passing");
  });

  it("returns null with no open PR", async () => {
    const { src, checks } = setup({ pr: null });
    expect(await src.read(task())).toBeNull();
    expect(checks).not.toHaveBeenCalled();
  });

  it("returns null without a PR call when the repository is not GitHub", async () => {
    const { src, branchPr } = setup({ github: false });
    expect(await src.read(task())).toBeNull();
    expect(branchPr).not.toHaveBeenCalled();
  });

  it("returns null and warns, without the query, when a call throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { src } = setup({ throws: true });
    expect(await src.read(task())).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain("SECRET");
    warn.mockRestore();
  });

  it("asks isGithub once within 10 minutes, again after", async () => {
    const { src, isGithub, advance } = setup();
    await src.read(task());
    advance(GITHUB_CACHE_MS - 1);
    await src.read(task());
    expect(isGithub).toHaveBeenCalledTimes(1);
    advance(1);
    await src.read(task());
    expect(isGithub).toHaveBeenCalledTimes(2);
  });

  it("shares one isGithub call between parallel reads, and does not cache a failure", async () => {
    const { src, isGithub } = setup();
    await Promise.all([src.read(task()), src.read(task())]);
    expect(isGithub).toHaveBeenCalledTimes(1);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    let calls = 0;
    const flaky = createTaskCiSource({
      isGithub: async () => { if (++calls === 1) throw new Error("x"); return true; },
      branchPr: async () => pr, checks: async () => [], now: () => 5,
    });
    expect(await flaky.read(task())).toBeNull();
    expect(await flaky.read(task())).not.toBeNull();
    expect(calls).toBe(2);
    warn.mockRestore();
  });

  it("reads a pending check on the head as running, not failing", async () => {
    const { src } = setup({ checks: [{ ...check("build", ""), state: "IN_PROGRESS" }] });
    expect((await src.read(task()))!.rollup.kind).toBe("running");
  });

  it("reads no checks as none", async () => {
    const { src } = setup({ checks: [] });
    expect((await src.read(task()))!.rollup.kind).toBe("none");
  });

  it("makes no call for a main or a detached task", async () => {
    const { src, isGithub, branchPr } = setup();
    expect(await src.read(task({ isMain: true }))).toBeNull();
    expect(await src.read(task({ branch: "" }))).toBeNull();
    expect(isGithub).not.toHaveBeenCalled();
    expect(branchPr).not.toHaveBeenCalled();
  });

  it("imports nothing from the notification poller, the Launchpad or the settings", () => {
    const src = readFileSync(new URL("../botCiSource.ts", import.meta.url), "utf8");
    const imports = src.split("\n").filter((l) => /^\s*(import|export)\b.*\bfrom\b/.test(l)).join("\n");
    for (const name of ["usePrActivityNotifications", "useLaunchpad", "prFeedSink", "useSettings"]) {
      expect(imports).not.toContain(name);
    }
  });
});
