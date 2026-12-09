// @vitest-environment jsdom
/**
 * The PR view's standing: the gh readers are injected (as in usePrStanding.test.ts); the
 * local reads run real git in a temporary repository, removed after each test.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { usePrPaneStanding, type PrPaneReaders } from "../usePrPaneStanding";
import { notifyPrChanged } from "../prPaneSignal";
import type { GitStatus } from "../../utils/backend";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t.test", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t.test",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd: string, ...a: string[]) =>
  execFileSync("git", a, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function repo(): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-prpane-")));
  dirs.push(d);
  git(d, "init", "-q", "-b", "task/a");
  writeFileSync(join(d, "f"), "x\n");
  git(d, "add", "f");
  git(d, "commit", "-q", "-m", "x");
  return d;
}

const PR = { number: 7, url: "https://github.com/o/r/pull/7", base: "main", head_ref_oid: "abc", merged_at: null, merge_commit_oid: null, is_draft: false };
const DETAIL = { headSha: "abc", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", canMerge: true };
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(cwd: string, opts: { shown?: boolean } = {}) {
  const shown = ref(opts.shown ?? true);
  const branchPr = vi.fn(async (_c: string, _b: string, state: string) => (state === "open" ? PR : null) as never);
  const readers: Partial<PrPaneReaders> = {
    isGithub: async () => true,
    branchPr: branchPr as never,
    checks: (async () => []) as never,
    detail: (async () => DETAIL) as never,
    // Real git for the local reads.
    status: (async (c: string) => ({ branch: git(c, "branch", "--show-current"), remote: null, remoteBranchExists: false, pushRemote: null }) as unknown as GitStatus),
    headOid: async (c) => git(c, "rev-parse", "HEAD"),
    published: async () => true,
  };
  const p = usePrPaneStanding({ taskPath: () => cwd, repoPath: () => "/repo", branch: () => "stale/branch", shown }, readers);
  return { p, shown, branchPr };
}

describe("usePrPaneStanding", () => {
  it("looks nothing up while the view is not shown", async () => {
    const d = repo();
    const { p, branchPr } = setup(d, { shown: false });
    await flush();
    await p.refresh();
    notifyPrChanged(d);
    await flush();
    expect(branchPr).not.toHaveBeenCalled();
    p.stop();
  });

  it("looks up once with the task's branch when shown", async () => {
    const d = repo();
    const { p, shown, branchPr } = setup(d, { shown: false });
    shown.value = true;
    await flush();
    expect(branchPr).toHaveBeenCalledTimes(1);
    expect(branchPr.mock.calls[0]).toEqual(["/repo", "task/a", "open"]);
    expect(p.standing.value.kind).toBe("pr");
    p.stop();
  });

  it("window focus is its owner's (WorkspaceBody calls refresh): one lookup per focus, not two; a return to visible reads once", async () => {
    const d = repo();
    const { p, branchPr } = setup(d);
    await flush();
    expect(branchPr).toHaveBeenCalledTimes(1);
    // The owner's focus handler, as WorkspaceBody installs it.
    const owner = () => void p.refresh();
    window.addEventListener("focus", owner);
    try {
      window.dispatchEvent(new Event("focus"));
      await flush();
      expect(branchPr).toHaveBeenCalledTimes(2);
      // Back to visible (no focus event): the standing reads once by itself, the branch first.
      document.dispatchEvent(new Event("visibilitychange"));
      await flush();
      expect(branchPr).toHaveBeenCalledTimes(3);
      // Focus and visibility together (an app switch): still one lookup.
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
      await flush();
      expect(branchPr).toHaveBeenCalledTimes(4);
    } finally {
      window.removeEventListener("focus", owner);
      p.stop();
    }
    document.dispatchEvent(new Event("visibilitychange"));
    await flush();
    expect(branchPr).toHaveBeenCalledTimes(4);
  });

  it("refresh() resolves true for the latest read, false for one a newer read superseded", async () => {
    const d = repo();
    const { p } = setup(d);
    await flush();
    const first = p.refresh();
    const second = p.refresh();
    expect(await first).toBe(false);
    expect(await second).toBe(true);
    p.stop();
    expect(await p.refresh()).toBe(false);
  });

  it("looks up once when created shown", async () => {
    const d = repo();
    const { p, branchPr } = setup(d);
    await flush();
    expect(branchPr).toHaveBeenCalledTimes(1);
    p.stop();
  });

  it("follows the branch the task switched to", async () => {
    const d = repo();
    const { p, branchPr } = setup(d);
    await flush();
    git(d, "switch", "-q", "-c", "task/b");
    await p.refresh();
    const last = branchPr.mock.calls[branchPr.mock.calls.length - 1];
    expect(last[1]).toBe("task/b");
    p.stop();
  });

  it("refreshes once for its own task's signal, not another's", async () => {
    const d = repo();
    const { p, branchPr } = setup(d);
    await flush();
    const n = branchPr.mock.calls.length;
    notifyPrChanged("/other/task");
    await flush();
    expect(branchPr.mock.calls.length).toBe(n);
    notifyPrChanged(d);
    await flush();
    expect(branchPr.mock.calls.length).toBe(n + 1);
    p.stop();
  });

  it("calls nothing after stop()", async () => {
    const d = repo();
    const { p, shown, branchPr } = setup(d);
    await flush();
    p.stop();
    const n = branchPr.mock.calls.length;
    notifyPrChanged(d);
    shown.value = false;
    shown.value = true;
    await p.refresh();
    await flush();
    expect(branchPr.mock.calls.length).toBe(n);
  });
  it("drops a stale local read when the task path changes mid-read", async () => {
    const shown = ref(true);
    let path = "/t/a";
    const gates = new Map<string, (branch: string) => void>();
    const branchPr = vi.fn(async (_c: string, _b: string, state: string) => (state === "open" ? PR : null) as never);
    const p = usePrPaneStanding({ taskPath: () => path, repoPath: () => "/repo", branch: () => "fallback", shown }, {
      isGithub: async () => true,
      branchPr: branchPr as never,
      checks: (async () => []) as never,
      detail: (async () => DETAIL) as never,
      status: (c: string) => new Promise<GitStatus>((res) => gates.set(c, (branch) => res({ branch } as unknown as GitStatus))),
      headOid: async () => "abc",
      published: async () => true,
    });
    // The first read (task a) is still pending when the task changes.
    path = "/t/b";
    const second = p.refresh();
    gates.get("/t/b")!("task/b");
    await second;
    gates.get("/t/a")!("task/a"); // the late answer of the previous task
    await flush();
    expect(branchPr.mock.calls.map((c) => c[1])).toEqual(["task/b"]);
    p.stop();
  });

  it("shown off then on: nothing while off, one fresh local read and lookup when back on", async () => {
    const d = repo();
    const { p, shown, branchPr } = setup(d);
    await flush();
    shown.value = false;
    const n = branchPr.mock.calls.length;
    await p.refresh();
    notifyPrChanged(d);
    await flush();
    expect(branchPr.mock.calls.length).toBe(n);
    git(d, "switch", "-q", "-c", "task/c");
    shown.value = true;
    await flush();
    expect(branchPr.mock.calls.length).toBe(n + 1);
    expect(branchPr.mock.calls[n][1]).toBe("task/c");
    p.stop();
  });
});
