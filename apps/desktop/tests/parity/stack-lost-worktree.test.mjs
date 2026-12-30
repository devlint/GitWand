/**
 * A branch checked out, or being rebased, in a worktree whose folder is gone
 * (moved by hand, on a disk that is not connected, closed to us) is still
 * held, as `git branch -f` says: moving it would have the next commit there
 * undo its parent's changes. Only the stack that contains it is concerned.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { OPENED_FOR_TESTS, runProbe } from "./probe.mjs";

const ENV = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_EDITOR: "true",
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@e.x", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@e.x",
};
const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let server;
let vars = ENV;
let scratch;
let count = 0;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "gw-lost-wt-")));
  server = await startDevServer({ env: ENV });
});
afterAll(async () => {
  await server?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

/** A worktree that is not where its repository says is opened by itself: `fn` runs with `folder` opened so. */
async function withOpened(folder, fn) {
  const before = server;
  vars = { ...ENV, GITWAND_DEV_OPEN_REPOS: [OPENED_FOR_TESTS.GITWAND_DEV_OPEN_REPOS, folder].join(delimiter) };
  server = await startDevServer({ env: vars });
  try {
    await fn();
  } finally {
    await server.stop();
    server = before;
    vars = ENV;
  }
}

const ROUTES = {
  stack_status: "/api/stack-status",
  stack_restack_plan: "/api/stack-restack-plan",
  git_restack: "/api/git-restack",
  stack_delete_merged_parent: "/api/stack-delete-merged-parent",
};
/** `{ ok, value, error }` from each side, given the wire's names. */
const BACKENDS = {
  rust: async (command, args) =>
    runProbe("command-parity", { command, args: { trunk: "main", mergedParents: [], ...args } }, vars),
  "dev-server": async (command, args) => {
    const res = await server.fetch(ROUTES[command], {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ configuredTrunk: "main", mergedParents: [], ...args }),
    });
    const value = await res.json();
    return res.ok ? { ok: true, value } : { ok: false, error: value.error };
  },
};

/** Two stacks to restack, `a1 <- a2 <- a3` and `b1 <- b2`, `main` checked out
 *  here and `held` in `wt`, where it is being rebased if `backend` says so. */
function twoStacks(held, backend) {
  const dir = join(scratch, `${count++}`);
  const cwd = join(dir, "repo");
  const wt = join(dir, "wt");
  execFileSync("git", ["init", "-q", "-b", "main", cwd], { env: ENV });
  const commit = (file, text) => {
    writeFileSync(join(cwd, file), text);
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", `${file} ${text}`);
  };
  commit("m", "0");
  for (const layers of [["a1", "a2", "a3"], ["b1", "b2"]]) {
    git(cwd, "checkout", "-q", "main");
    layers.forEach((layer, i) => {
      git(cwd, "checkout", "-q", "-b", layer);
      commit(layer, "1");
      if (i === 0) return;
      git(cwd, "config", `branch.${layer}.gitwandParent`, layers[i - 1]);
      git(cwd, "config", `branch.${layer}.gitwandStackBase`, git(cwd, "rev-parse", layers[i - 1]));
    });
    git(cwd, "checkout", "-q", layers[0]);
    commit(`${layers[0]}-more`, "1");
  }
  git(cwd, "checkout", "-q", "-b", "clash", "main");
  commit(held, "clash");
  git(cwd, "checkout", "-q", "main");
  git(cwd, "worktree", "add", "-q", wt, held);
  if (backend) expect(spawnSync("git", ["rebase", backend, "clash"], { cwd: wt, env: ENV }).status).not.toBe(0);
  return { cwd, wt };
}

const back = (wt) => renameSync(`${wt}-moved`, wt);
const LOST = {
  "moved by hand": { lose: (_, wt) => renameSync(wt, `${wt}-moved`), back },
  "on a disk that is not connected": {
    lose: (cwd, wt) => {
      git(cwd, "worktree", "lock", wt);
      renameSync(wt, `${wt}-moved`);
    },
    back,
  },
  "whose place another repository took": {
    lose: (_, wt) => {
      renameSync(wt, `${wt}-moved`);
      execFileSync("git", ["init", "-q", wt], { env: ENV });
    },
    back: (wt) => {
      rmSync(wt, { recursive: true });
      back(wt);
    },
  },
  ...(process.platform !== "win32" && process.getuid() !== 0
    ? { "that cannot be entered": { lose: (_, wt) => chmodSync(wt, 0), back: (wt) => chmodSync(wt, 0o755) } }
    : {}),
};

const refs = (cwd) => git(cwd, "for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads");
const previewed = (p) => ({
  onto_sha: p.onto_sha, upstream_sha: p.upstream_sha, top_sha: p.top_sha, moving: p.moving.map((m) => m.branch),
});
const HINT = {
  missing:
    " That worktree cannot be found. If it moved, run `git worktree repair <new folder>`." +
    " If its disk is not connected, connect it: pruning would forget it." +
    " If you deleted it, run `git worktree remove <that folder>`, after `git worktree unlock` if it is locked.",
  replaced:
    " That folder no longer leads to the worktree, or cannot be read." +
    " If it moved, run `git worktree repair <new folder>`. If its link is broken, run `git worktree repair`." +
    " If you deleted it, move away what is there and run `git worktree remove <that folder>`," +
    " after `git worktree unlock` if it is locked.",
};
/** Something is at the folder's place, or it is there and closed. */
const stateOf = (how) => (/took|entered/.test(how) ? "replaced" : "missing");

const CASES = Object.keys(BACKENDS).flatMap((side) =>
  // `--apply` leaves its record elsewhere; guard.rs tests it with every loss.
  [...Object.keys(LOST).flatMap((how) => [null, "--merge"].map((b) => [side, how, b])), [side, "moved by hand", "--apply"]],
);

describe.each(CASES)("%s: a worktree %s (rebase: %s)", (side, how, backend) => {
  const run = (...a) => BACKENDS[side](...a);
  const doing = backend ? "being rebased" : "checked out";
  const detail = stateOf(how);

  it("keeps its branch, and the other stack is restacked", async () => {
    const { cwd, wt } = twoStacks("a3", backend);
    LOST[how].lose(cwd, wt);
    try {
      const before = refs(cwd);
      const status = await run("stack_status", { cwd });
      expect(status).toMatchObject({ ok: true, value: { rebase_in_progress: false, pending_errors: [] } });

      const plan = await run("stack_restack_plan", { cwd, branch: "a2" });
      expect(plan.error).toBeUndefined();
      expect(plan.value.refusal).toEqual({
        code: backend ? "occupied_rebasing" : "occupied",
        message: `a3 is ${doing} in another worktree (${wt}).${HINT[detail]}`,
        branch: "a3",
        path: wt,
        detail,
      });
      const forced = await run("git_restack", { cwd, branch: "a2", previewed: previewed(plan.value) });
      expect(forced.ok).toBe(false);
      const deleted = await run("stack_delete_merged_parent", { cwd, branch: "a3", tip: git(cwd, "rev-parse", "a3") });
      expect(deleted).toMatchObject({ ok: false, error: `a3 is ${doing} in a worktree (${wt}): not deleted.${HINT[detail]}` });
      expect(refs(cwd)).toBe(before);

      const other = await run("stack_restack_plan", { cwd, branch: "b2" });
      expect(other).toMatchObject({ ok: true, value: { refusal: null } });
      expect(await run("git_restack", { cwd, branch: "b2", previewed: previewed(other.value) }))
        .toMatchObject({ ok: true, value: { conflict: false } });
      git(cwd, "merge-base", "--is-ancestor", "b1", "b2");
      expect((await run("stack_status", { cwd })).value).toMatchObject({ finalized: { moved: ["b2"] }, pending_errors: [] });
    } finally {
      LOST[how].back(wt);
    }
    // The folder is back as it was: its branch did not move under it.
    if (!backend) expect(git(wt, "status", "--porcelain")).toBe("");
  });
});

describe.each(Object.keys(BACKENDS))("%s: a worktree deleted by hand", (side) => {
  const run = (...a) => BACKENDS[side](...a);

  it("holds its branch until it is forgotten", async () => {
    const { cwd, wt } = twoStacks("a2", null);
    rmSync(wt, { recursive: true });
    const plan = () => run("stack_restack_plan", { cwd, branch: "a2" });
    expect((await plan()).value.refusal).toMatchObject({ code: "occupied", branch: "a2", detail: "missing" });
    git(cwd, "worktree", "remove", wt);
    expect((await plan()).value.refusal).toBe(null);
  });

  it("that was restacking stops its own stack only", async () => {
    const { cwd, wt } = twoStacks("a3", null);
    // The restack runs there and halts: a2 and a1 now change one file.
    git(cwd, "checkout", "-q", "a1");
    writeFileSync(join(cwd, "a2"), "not 1");
    git(cwd, "add", "-A");
    git(cwd, "commit", "-qm", "a1 adds a2");
    git(cwd, "checkout", "-q", "main");
    const plan = await run("stack_restack_plan", { cwd: wt, branch: "a2" });
    expect(await run("git_restack", { cwd: wt, branch: "a2", previewed: previewed(plan.value) }))
      .toMatchObject({ ok: true, value: { conflict: true } });
    expect((await run("stack_status", { cwd })).value.rebase_in_progress).toBe(true);

    rmSync(wt, { recursive: true });
    expect(existsSync(wt)).toBe(false);
    const { value } = await run("stack_status", { cwd });
    expect(value.rebase_in_progress).toBe(false);
    expect(value.pending_errors).toEqual([{ top: "a3", error: `a3 is being rebased in a worktree (${wt}).${HINT.missing}` }]);
    expect(value.layers.filter((l) => l.actionable).map((l) => l.branch)).toEqual(["b2"]);
    expect((await run("stack_restack_plan", { cwd, branch: "b2" })).value.refusal).toBe(null);

    git(cwd, "worktree", "remove", wt);
    const after = (await run("stack_status", { cwd })).value;
    expect(after.pending_errors).toEqual([]);
    expect(after.layers.filter((l) => l.actionable).map((l) => l.branch).sort()).toEqual(["a2", "b2"]);
  });

  it("or moved, and opened where it is now, restacks its own branch", async () => {
    const { wt } = twoStacks("a3", null);
    renameSync(wt, `${wt}-moved`);
    const cwd = `${wt}-moved`;
    await withOpened(cwd, async () => {
      const plan = await run("stack_restack_plan", { cwd, branch: "a2" });
      expect(plan).toMatchObject({ ok: true, value: { refusal: null } });
      expect(await run("git_restack", { cwd, branch: "a2", previewed: previewed(plan.value) }))
        .toMatchObject({ ok: true, value: { conflict: false } });
      expect(git(cwd, "status", "--porcelain")).toBe("");
    });
  });

  it("or moved, its place now another worktree's, still holds its branch there", async () => {
    const { cwd, wt } = twoStacks("a3", null);
    git(cwd, "worktree", "add", "-q", `${wt}2`, "b2");
    renameSync(wt, `${wt}-moved`);
    renameSync(`${wt}2`, wt);
    const before = refs(cwd);
    // Opened at that place: b2 is checked out here, a3 is not.
    await withOpened(wt, async () => {
      const plan = await run("stack_restack_plan", { cwd: wt, branch: "a2" });
      expect(plan.value.refusal).toMatchObject({ code: "occupied", branch: "a3", path: wt, detail: "replaced" });
      expect((await run("git_restack", { cwd: wt, branch: "a2", previewed: previewed(plan.value) })).ok).toBe(false);
      expect(refs(cwd)).toBe(before);
      expect((await run("stack_restack_plan", { cwd: wt, branch: "b2" })).value.refusal).toBe(null);
    });
  });

  it("whose rebase cannot be read refuses every stack", async () => {
    const { cwd, wt } = twoStacks("a3", "--merge");
    rmSync(wt, { recursive: true });
    writeFileSync(join(cwd, ".git/worktrees/wt/rebase-merge/head-name"), "garbage\n");
    const r = await run("stack_status", { cwd });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/^unexpected content in .*head-name: "garbage"$/);
  });
});
