// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from "vitest";
import { createWorktreeCreation, type WorktreeCreationDeps } from "../useWorktreeCreation";
import type { CreatedWorktree, HookTrustStatus } from "../../utils/backend";
import type { HookTrustDecision } from "../useWorktreeHookTrust";
import { t } from "../useI18n";

const created: CreatedWorktree = {
  path: "/wt/x",
  branch: "task/x",
  name: "x",
  kind: "task",
  base: { base_ref: "origin/main", commit: "c", fetched_at: 1, fallback_reason: null, fallback_detail: null },
  warnings: [],
  created_at: 1,
};

const status = (setup: string | null, url: string | null = null): HookTrustStatus => ({
  hooks: { setup, teardown: null, url },
  hash: setup || url ? "h" : null,
  trusted: true,
  repoRoot: "/repo",
});

function deps(decision: HookTrustDecision, exitCode: number | null = 0) {
  const calls = { create: 0, runSetup: 0, url: 0, restore: 0, warned: [] as string[] };
  const d: WorktreeCreationDeps = {
    ensureTrusted: async () => decision,
    create: async () => {
      calls.create++;
      return created;
    },
    runSetup: async () => {
      calls.runSetup++;
      return { code: exitCode, tabId: 5 };
    },
    url: async () => {
      calls.url++;
      return "http://x";
    },
    restore: async () => {
      calls.restore++;
      return created;
    },
    confirm: () => null,
    warn: (text) => void calls.warned.push(text),
  };
  return { d, calls };
}

describe("useWorktreeCreation", () => {
  it.each([
    ["outside", "worktree.configOutside"],
    ["untracked", "worktree.configUntracked"],
    ["unreadable", "worktree.configUnreadable"],
  ] as const)("says that a refused configuration (%s) was not used, once the worktree is made", async (reason, key) => {
    const refusedConfig = { file: ".gitwandrc", reason };
    const { d, calls } = deps({ choice: "run", status: { ...status(null), refusedConfig } });
    const flow = createWorktreeCreation(d);
    const text = t("worktree.configRefused", ".gitwandrc", t(key));
    expect(text).toContain(".gitwandrc");
    expect(text).toContain("teardown");
    await flow.create("/repo", { name: "x", kind: "task" });
    expect(calls.warned).toEqual([text]);
    await flow.restore("/repo", "1-ab");
    await flow.retrySetup("/repo", "/repo", "/wt/x", "x");
    expect(calls.warned).toEqual([text, text, text]);
  });

  it("says nothing of a configuration when there is none, or when nothing was made", async () => {
    const quiet = deps({ choice: "run", status: { ...status(null), refusedConfig: null } });
    await createWorktreeCreation(quiet.d).create("/repo", { name: "x", kind: "task" });
    expect(quiet.calls.warned).toEqual([]);
    const failing = deps({ choice: "run", status: { ...status(null), refusedConfig: { file: ".gitwandrc", reason: "outside" } } });
    failing.d.create = async () => Promise.reject(new Error("no"));
    await expect(createWorktreeCreation(failing.d).create("/repo", { name: "x", kind: "task" })).rejects.toThrow("no");
    expect(failing.calls.warned).toEqual([]);
  });

  it("cancel at the trust prompt creates nothing", async () => {
    const { d, calls } = deps({ choice: "cancel", status: status("up") });
    const flow = createWorktreeCreation(d);
    expect(await flow.create("/repo", { name: "x", kind: "task" })).toBeNull();
    expect(calls.create).toBe(0);
  });

  it("skip creates and skips setup", async () => {
    const { d, calls } = deps({ choice: "skip", status: status("up") });
    const flow = createWorktreeCreation(d);
    const r = await flow.create("/repo", { name: "x", kind: "task" });
    expect(r?.created.path).toBe("/wt/x");
    expect(await flow.runSetup("/repo", "/repo", r!.created, r!.decision)).toBe("skipped");
    expect(calls.runSetup).toBe(0);
    expect(flow.states.value["/wt/x"].status).toBe("skipped");
  });

  it("no setup hook is skipped too", async () => {
    const { d, calls } = deps({ choice: "run", status: status(null) });
    const flow = createWorktreeCreation(d);
    const r = await flow.create("/repo", { name: "x", kind: "task" });
    expect(await flow.runSetup("/repo", "/repo", r!.created, r!.decision)).toBe("skipped");
    expect(calls.runSetup).toBe(0);
  });

  it("setup exit 0 is ok and fetches the url", async () => {
    const { d, calls } = deps({ choice: "run", status: status("up", "u") }, 0);
    const flow = createWorktreeCreation(d);
    const r = await flow.create("/repo", { name: "x", kind: "task" });
    expect(await flow.runSetup("/repo", "/repo", r!.created, r!.decision)).toBe("ok");
    expect(calls.url).toBe(1);
    expect(flow.states.value["/wt/x"]).toMatchObject({ status: "ok", code: 0, url: "http://x", tabId: 5 });
  });

  it("setup exit 2 fails and never asks for the url", async () => {
    const { d, calls } = deps({ choice: "run", status: status("up", "u") }, 2);
    const flow = createWorktreeCreation(d);
    const r = await flow.create("/repo", { name: "x", kind: "task" });
    expect(await flow.runSetup("/repo", "/repo", r!.created, r!.decision)).toBe("failed");
    expect(calls.url).toBe(0);
    expect(flow.states.value["/wt/x"]).toMatchObject({ status: "failed", code: 2 });
  });

  it("a url failure leaves setup ok", async () => {
    const { d } = deps({ choice: "run", status: status("up", "u") }, 0);
    d.url = async () => {
      throw new Error("boom");
    };
    const flow = createWorktreeCreation(d);
    const r = await flow.create("/repo", { name: "x", kind: "task" });
    expect(await flow.runSetup("/repo", "/repo", r!.created, r!.decision)).toBe("ok");
    expect(flow.states.value["/wt/x"].url).toBeNull();
  });

  it("restore asks for trust first, then restores; Cancel restores nothing", async () => {
    const cancel = deps({ choice: "cancel", status: status("up") });
    expect(await createWorktreeCreation(cancel.d).restore("/repo", "1-ab")).toBeNull();
    expect(cancel.calls.restore).toBe(0);

    const ok = deps({ choice: "run", status: status("up") });
    const out = await createWorktreeCreation(ok.d).restore("/repo", "1-ab", "fix");
    expect(out?.created.path).toBe("/wt/x");
    expect(out?.decision.choice).toBe("run");
    expect(ok.calls.restore).toBe(1);
  });
});

describe("a folder the repository's settings chose", () => {
  beforeEach(() => localStorage.clear());

  /** A backend that refuses until `dir()` is confirmed, as `checked_dir`. */
  function refusing(dir: () => string, repoRoot = "/repo") {
    const { d } = deps({ choice: "skip", status: { ...status("up"), repoRoot } });
    const answer = (confirmedDir?: string) =>
      // A Tauri command rejects with the string itself.
      confirmedDir === dir() ? Promise.resolve(created) : Promise.reject(`worktree-dir-unconfirmed: ${dir()}`);
    d.create = vi.fn((_cwd, req) => answer(req.confirmedDir));
    d.restore = vi.fn((_cwd, _id, _name, confirmedDir) => answer(confirmedDir));
    const ask = vi.fn(async () => true);
    d.confirm = () => ask;
    return { d, ask, flow: createWorktreeCreation(d) };
  }

  it("is shown in full, then used once accepted, and not asked about again", async () => {
    const { d, ask, flow } = refusing(() => "/srv/team trees/é");
    const req = { name: "x", kind: "task" as const };
    expect((await flow.create("/repo", req))?.created).toEqual(created);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("/srv/team trees/é") }));
    expect(d.create).toHaveBeenLastCalledWith("/repo", { ...req, confirmedDir: "/srv/team trees/é" });
    // From another checkout of the same repository too, and for a restore.
    expect(await flow.create("/repo.worktrees/a", req)).not.toBeNull();
    expect(await flow.restore("/repo", "1-ab")).not.toBeNull();
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it("is asked about again for another folder or another repository", async () => {
    let dir = "/a";
    const one = refusing(() => dir);
    await one.flow.create("/repo", { name: "x", kind: "task" });
    dir = "/b";
    await one.flow.create("/repo", { name: "x", kind: "task" });
    expect(one.ask).toHaveBeenCalledTimes(2);
    const two = refusing(() => "/a", "/other");
    await two.flow.create("/other", { name: "x", kind: "task" });
    expect(two.ask).toHaveBeenCalledTimes(1);
  });

  it("creates nothing when refused, and asks the next time", async () => {
    const { d, ask, flow } = refusing(() => "/a");
    ask.mockResolvedValue(false);
    expect(await flow.create("/repo", { name: "x", kind: "task" })).toBeNull();
    expect(await flow.restore("/repo", "1-ab")).toBeNull();
    expect(d.create).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("fails when nobody can be asked, and passes other errors on", async () => {
    const { d, ask, flow } = refusing(() => "/a");
    d.confirm = () => null;
    await expect(flow.create("/repo", { name: "x", kind: "task" })).rejects.toThrow(t("worktree.dirRefused", "/a"));
    d.confirm = () => ask;
    d.create = async () => {
      throw new Error("already exists");
    };
    await expect(flow.create("/repo", { name: "x", kind: "task" })).rejects.toThrow("already exists");
    expect(ask).not.toHaveBeenCalled();
  });

  it("refused again once confirmed: says so in words, and asks again only for another folder", async () => {
    const { d, ask, flow } = refusing(() => "/a");
    d.create = vi.fn(async () => Promise.reject("worktree-dir-unconfirmed: /a"));
    const err = await flow.create("/repo", { name: "x", kind: "task" }).catch((e) => String(e.message));
    expect(err).toBe(t("worktree.dirRefused", "/a"));
    expect(err).not.toContain("unconfirmed");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(d.create).toHaveBeenCalledTimes(2);
  });

  it("two folders that send to each other: each is asked about once, then it ends", async () => {
    const { d, ask, flow } = refusing(() => "/a");
    d.create = vi.fn((_cwd, req) => Promise.reject(`worktree-dir-unconfirmed: ${req.confirmedDir === "/a" ? "/b" : "/a"}`));
    await expect(flow.create("/repo", { name: "x", kind: "task" })).rejects.toThrow(t("worktree.dirRefused", "/a"));
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("shows the characters that could disguise it", async () => {
    const { ask, flow } = refusing(() => "/a/\u202egnp");
    await flow.create("/repo", { name: "x", kind: "task" });
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("/a/\\u{202e}gnp") }));
  });
});
