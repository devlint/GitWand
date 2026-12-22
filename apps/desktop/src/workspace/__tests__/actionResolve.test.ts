import { describe, expect, it, vi } from "vitest";
import type { CICheck, PrReviewComment } from "../../utils/backend-pr";
import type { TaskChanges } from "../../utils/backend-task-changes";
import { resolveInstruction, type ResolveDeps } from "../actionResolve";
import type { Task } from "../useTasks";

const TASK: Task = {
  repoPath: "/r", path: "/r/t", branch: "feat/x", head: "abc", isMain: false, isLocked: false,
  error: null, id: "t1", name: "My task", owned: true, dismissedPr: null,
};
const PR = { number: 7, url: "https://github.com/o/r/pull/7", base: "main", head_ref_oid: "abc", merged_at: null, merge_commit_oid: null, is_draft: false };
const file = (path: string) => ({ path, oldPath: null, status: "M" as const, additions: 1, deletions: 0, binary: false, uncommitted: false, conflicted: false });
const CHANGES: TaskChanges = {
  target: { ref: "main", source: "default-branch" }, mergeBase: "deadbeef", diffBase: "deadbeef",
  files: [file("a.ts")], truncated: false, uncommittedOnly: false, reason: null,
};
const job = (n: string, id: number, repo = "o/r"): CICheck => ({
  name: n, state: "COMPLETED", conclusion: "FAILURE", detailsUrl: `https://github.com/${repo}/actions/runs/1/job/${id}`,
});
const comment = (id: number, resolved: boolean): PrReviewComment =>
  ({ id, in_reply_to_id: null, resolved, path: "a.ts", line: 3, original_line: 3, body: "fix this", author: "bob", created_at: "2026-01-01T00:00:00Z" }) as unknown as PrReviewComment;

function deps(over: Partial<Record<keyof ResolveDeps, unknown>> = {}) {
  const d = {
    taskChanges: vi.fn(async () => CHANGES),
    isGithub: vi.fn(async () => true),
    branchPr: vi.fn(async () => PR),
    checks: vi.fn(async () => [job("a", 1)]),
    comments: vi.fn(async () => [comment(1, false)]),
    jobLogTail: vi.fn(async () => ({ text: "##[error]boom", truncated: false })),
    conflicted: vi.fn(async () => ["a.ts", "b.ts"]),
    ...over,
  };
  return d as unknown as ResolveDeps & typeof d;
}

describe("resolveInstruction", () => {
  it("refuses {branch} on a detached task", async () => {
    const r = await resolveInstruction("on {branch}", { ...TASK, branch: "" }, deps());
    expect(r).toEqual({ ok: false, refusal: "needsBranch" });
  });
  it("fills branch and task name without any call", async () => {
    const d = deps();
    const r = await resolveInstruction("{branch} {taskName}", TASK, d);
    expect(r).toEqual({ ok: true, text: "feat/x My task", thirdParty: false });
    expect(d.taskChanges).not.toHaveBeenCalled();
  });
  it("refuses {diff} without a target and without files", async () => {
    const a = deps({ taskChanges: vi.fn(async () => ({ ...CHANGES, target: null })) });
    expect(await resolveInstruction("{diff}", TASK, a)).toMatchObject({ ok: false, refusal: "needsTarget" });
    const b = deps({ taskChanges: vi.fn(async () => ({ ...CHANGES, files: [] })) });
    expect(await resolveInstruction("{diff}", TASK, b)).toMatchObject({ ok: false, refusal: "needsChanges" });
  });
  it("fills {target} and {diff}, reading the changes once", async () => {
    const d = deps();
    const r = await resolveInstruction("{target}|{diff}", TASK, d);
    expect(r.ok && r.text).toContain("main|Changes on feat/x against main:");
    expect(d.taskChanges).toHaveBeenCalledTimes(1);
  });
  it("{failingChecks}: not GitHub, no PR, only passing", async () => {
    const a = deps({ isGithub: vi.fn(async () => false) });
    expect(await resolveInstruction("{failingChecks}", TASK, a)).toMatchObject({ refusal: "needsGithub" });
    expect(a.branchPr).not.toHaveBeenCalled();
    const b = deps({ branchPr: vi.fn(async () => null) });
    expect(await resolveInstruction("{failingChecks}", TASK, b)).toMatchObject({ refusal: "needsPr" });
    const c = deps({ checks: vi.fn(async () => [{ name: "a", state: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "" }]) });
    expect(await resolveInstruction("{failingChecks}", TASK, c)).toMatchObject({ refusal: "needsFailingChecks" });
  });
  it("reads at most three logs, third party", async () => {
    const d = deps({ checks: vi.fn(async () => [job("a", 1), job("b", 2), job("c", 3), job("d", 4)]) });
    const r = await resolveInstruction("{failingChecks}", TASK, d);
    expect(d.jobLogTail).toHaveBeenCalledTimes(3);
    expect(r).toMatchObject({ ok: true, thirdParty: true });
  });
  it("a log that throws reads (log not readable)", async () => {
    const d = deps({ jobLogTail: vi.fn(async () => { throw new Error("x"); }) });
    const r = await resolveInstruction("{failingChecks}", TASK, d);
    expect(r.ok && r.text).toContain("(log not readable)");
  });
  it("reads no log of a check whose URL points at another repository", async () => {
    const d = deps({ checks: vi.fn(async () => [job("a", 1, "evil/other"), job("b", 2, "O/R")]) });
    const r = await resolveInstruction("{failingChecks}", TASK, d);
    expect(d.jobLogTail).toHaveBeenCalledTimes(1);
    expect(d.jobLogTail).toHaveBeenCalledWith("/r/t", 2);
    expect(r.ok && r.text).toContain("a");
  });
  it("{prComments}: only resolved threads", async () => {
    const d = deps({ comments: vi.fn(async () => [comment(1, true)]) });
    expect(await resolveInstruction("{prComments}", TASK, d)).toMatchObject({ refusal: "needsComments" });
    const ok = await resolveInstruction("{prComments}", TASK, deps());
    expect(ok).toMatchObject({ ok: true, thirdParty: true });
  });
  it("looks the PR up once for both PR variables", async () => {
    const d = deps();
    await resolveInstruction("{failingChecks}{prComments}", TASK, d);
    expect(d.branchPr).toHaveBeenCalledTimes(1);
  });
  it("{failingChecks} lists only the PR head's failures (head from the PR lookup)", async () => {
    const d = deps({
      checks: vi.fn(async () => [
        { ...job("old-unit", 1), commitSha: "old" },
        { ...job("head-lint", 2), commitSha: "abc" },
      ]),
    });
    const r = await resolveInstruction("{failingChecks}", TASK, d);
    expect(r.ok).toBe(true);
    const text = r.ok ? r.text : "";
    expect(text).toContain("- head-lint (FAILURE)");
    expect(text).not.toContain("old-unit");
    expect(d.jobLogTail).toHaveBeenCalledTimes(1);
  });
  it("a failure only on an older commit is refused with needsFailingChecks", async () => {
    const d = deps({ checks: vi.fn(async () => [{ ...job("old-unit", 1), commitSha: "old" }]) });
    expect(await resolveInstruction("{failingChecks}", TASK, d)).toEqual({ ok: false, refusal: "needsFailingChecks" });
  });
  it("with a known PR, the caller's head sha filters the same way; without one, every check counts", async () => {
    const checks = vi.fn(async () => [{ ...job("old-unit", 1), commitSha: "old" }]);
    const a = deps({ checks });
    expect(await resolveInstruction("{failingChecks}", TASK, a, { prNumber: 7, prUrl: PR.url, headSha: "abc" })).toEqual({
      ok: false,
      refusal: "needsFailingChecks",
    });
    expect(a.branchPr).not.toHaveBeenCalled();
    const b = deps({ checks });
    const r = await resolveInstruction("{failingChecks}", TASK, b, { prNumber: 7, prUrl: PR.url });
    expect(r.ok && r.text).toContain("old-unit");
    expect(b.branchPr).not.toHaveBeenCalled();
  });
  it("without a known PR, the lookup's head wins over a caller's head sha", async () => {
    const d = deps({ checks: vi.fn(async () => [{ ...job("head-lint", 2), commitSha: "abc" }]) });
    const r = await resolveInstruction("{failingChecks}", TASK, d, { headSha: "stale" });
    expect(d.branchPr).toHaveBeenCalledTimes(1);
    expect(r.ok && r.text).toContain("- head-lint (FAILURE)");
  });
  it("known facts skip the reads", async () => {
    const d = deps();
    const r = await resolveInstruction("{failingChecks}{prComments}", TASK, d, {
      prNumber: 7,
      prUrl: PR.url,
      failed: [{ name: "a", conclusion: "FAILURE", url: "" }],
      comments: [comment(1, false)],
    });
    expect(r.ok).toBe(true);
    expect(d.branchPr).not.toHaveBeenCalled();
    expect(d.checks).not.toHaveBeenCalled();
    expect(d.comments).not.toHaveBeenCalled();
  });
  it("a template with no variable makes no call", async () => {
    const d = deps();
    const r = await resolveInstruction("hello", TASK, d);
    expect(r).toEqual({ ok: true, text: "hello", thirdParty: false });
    for (const f of Object.values(d)) expect(f).not.toHaveBeenCalled();
  });
  it("refuses 64,001 characters", async () => {
    expect(await resolveInstruction("x".repeat(64_001), TASK, deps())).toMatchObject({ refusal: "tooLong" });
    expect(await resolveInstruction("x".repeat(64_000), TASK, deps())).toMatchObject({ ok: true });
  });
  it("taskChanges throwing is failed with its message", async () => {
    const d = deps({ taskChanges: vi.fn(async () => { throw new Error("nope"); }) });
    expect(await resolveInstruction("{diff}", TASK, d)).toEqual({ ok: false, refusal: "failed", detail: "nope" });
  });
  it("reads no log of a lookalike host or a path with extra segments", async () => {
    const mk = (n: string, u: string): CICheck => ({ name: n, state: "COMPLETED", conclusion: "FAILURE", detailsUrl: u });
    const d = deps({
      checks: vi.fn(async () => [
        mk("a", "https://githuh.com/o/r/actions/runs/1/job/1"),
        mk("b", "https://github.com:8443/o/r/actions/runs/1/job/2"),
        mk("c", "https://github.com/o/r/x/actions/runs/1/job/3"),
      ]),
    });
    await resolveInstruction("{failingChecks}", TASK, d);
    expect(d.jobLogTail).not.toHaveBeenCalled();
  });
  it("works on a GitHub Enterprise host taken from the PR URL", async () => {
    const d = deps({
      branchPr: vi.fn(async () => ({ ...PR, url: "https://ghe.corp.example/o/r/pull/7" })),
      checks: vi.fn(async () => [{ ...job("a", 5), detailsUrl: "https://GHE.corp.example/o/r/actions/runs/1/job/5" }]),
    });
    await resolveInstruction("{failingChecks}", TASK, d);
    expect(d.jobLogTail).toHaveBeenCalledWith("/r/t", 5);
  });
  it("known failed checks without prUrl read no log and say nothing about it", async () => {
    const d = deps();
    const r = await resolveInstruction("{failingChecks}", TASK, d, {
      prNumber: 7,
      failed: [{ name: "a", conclusion: "FAILURE", url: "https://github.com/o/r/actions/runs/1/job/1" }],
    });
    expect(r.ok).toBe(true);
    expect(d.jobLogTail).not.toHaveBeenCalled();
    expect(r.ok && r.text).not.toContain("(log not readable)");
  });
  it("an empty log leaves the excerpt out instead of saying not readable", async () => {
    const d = deps({ jobLogTail: vi.fn(async () => ({ text: "  \n", truncated: false })) });
    const r = await resolveInstruction("{failingChecks}", TASK, d);
    expect(d.jobLogTail).toHaveBeenCalled();
    expect(r.ok && r.text).not.toContain("(log not readable)");
  });
  it("names a detached task by its short head and reads PR facts from the repo path", async () => {
    const d = deps();
    const t = { ...TASK, branch: "", head: "abcdef1234", name: null };
    expect(await resolveInstruction("{taskName}", t, d)).toMatchObject({ text: "abcdef1" });
    await resolveInstruction("{failingChecks}", TASK, d);
    expect(d.branchPr).toHaveBeenCalledWith("/r", "feat/x", "open");
    expect(d.checks).toHaveBeenCalledWith("/r", 7);
  });

  describe("{conflictedFiles}", () => {
    it("known conflicted files: no call, not third-party", async () => {
      const d = deps();
      const r = await resolveInstruction("{conflictedFiles}", TASK, d, { conflicted: ["a.ts"] });
      expect(d.conflicted).not.toHaveBeenCalled();
      expect(r).toEqual({ ok: true, thirdParty: false, text: expect.stringContaining("- a.ts") });
    });
    it("reads them once from the worktree when not known", async () => {
      const d = deps();
      const r = await resolveInstruction("{conflictedFiles} / {conflictedFiles}", TASK, d);
      expect(d.conflicted).toHaveBeenCalledTimes(1);
      expect(d.conflicted).toHaveBeenCalledWith("/r/t");
      expect(r).toMatchObject({ ok: true, thirdParty: false });
    });
    it("refuses with needsConflicts on an empty list", async () => {
      expect(await resolveInstruction("{conflictedFiles}", TASK, deps({ conflicted: vi.fn(async () => []) }))).toEqual({ ok: false, refusal: "needsConflicts" });
      expect(await resolveInstruction("{conflictedFiles}", TASK, deps(), { conflicted: [] })).toEqual({ ok: false, refusal: "needsConflicts" });
    });
    it("without a conflicted dep it refuses the same way (deps built before it stay valid)", async () => {
      expect(await resolveInstruction("{conflictedFiles}", TASK, deps({ conflicted: undefined }))).toEqual({ ok: false, refusal: "needsConflicts" });
    });
    it("refuses needsBranch on a detached task, without reading the files", async () => {
      const d = deps();
      expect(await resolveInstruction("{conflictedFiles}", { ...TASK, branch: "" }, d)).toEqual({ ok: false, refusal: "needsBranch" });
      expect(d.conflicted).not.toHaveBeenCalled();
    });
    it("a failed read is a failed refusal", async () => {
      const r = await resolveInstruction("{conflictedFiles}", TASK, deps({ conflicted: vi.fn(async () => { throw new Error("nope"); }) }));
      expect(r).toEqual({ ok: false, refusal: "failed", detail: "nope" });
    });
  });
});
