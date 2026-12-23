/**
 * Parity: a worktree's folder that another repository took over. The opened
 * repository still lists the place (its folder was moved or deleted by hand),
 * and a repository nobody opened has its own worktree, or itself, there now.
 * Nothing runs, stops or changes in it.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";

let box, env;
const at = (...p) => join(box, ...p);

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "core.fsmonitor=false", ...args], { cwd, stdio: "pipe", encoding: "utf-8", env: { ...process.env, ...env } });

function initRepo(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

beforeAll(() => {
  box = realpathSync.native(mkdtempSync(join(tmpdir(), "gitwand-place-taken-")));
  mkdirSync(at("home"));
  writeFileSync(at("home/.gitconfig"), "[user]\n\tname = T\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n");
  env = { HOME: at("home"), GIT_CONFIG_NOSYSTEM: "1", GITWAND_PROBE_NO_KEYCHAIN: "1" };
});
afterAll(() => rmSync(box, { recursive: true, force: true }));

const GETS = new Set(["git_worktree_list", "git_worktree_status_all", "agent_session_list"]);

/** Runs `fn(side, call)` for each backend; `call` gives `{ value }` or `{ error }`. */
async function onBoth(repo, fn) {
  const opened = { ...env, GITWAND_DEV_OPEN_REPOS: repo };
  await fn("rust", async (command, args) => {
    const r = runProbe("command-parity", { command, args }, opened);
    return r.ok ? { value: r.value } : { error: r.error };
  });
  const dev = await startDevServer({ env: opened });
  try {
    await fn("node", async (command, args) => {
      const route = `/api/${command.replaceAll("_", "-")}`;
      const res = GETS.has(command)
        ? await dev.fetch(`${route}?${new URLSearchParams(args)}`)
        : await dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args) });
      const text = await res.text();
      // The route of a hook is a stream: its first message says the refusal.
      const body = JSON.parse(text.startsWith("data: ") ? text.slice(6, text.indexOf("\n\n")) : text);
      return body?.error ? { error: body.error } : { value: body };
    });
  } finally {
    await dev.stop();
  }
}

const NOT_OURS = /^Not a linked worktree of this repository: /;

describe("parity: another repository at the place of a worktree", () => {
  it.each([["a worktree of it", true], ["the repository itself", false]])("%s: nothing is done there", async (name, linked) => {
    const base = at(linked ? "taken" : "itself");
    const repo = initRepo(join(base, "a"));
    const wt = join(base, "wt");
    git(repo, "worktree", "add", "-q", "-b", "task", wt);
    rmSync(wt, { recursive: true });
    const other = linked ? initRepo(join(base, "b")) : initRepo(wt);
    if (linked) git(other, "worktree", "add", "-q", "-b", "theirs", wt);
    writeFileSync(join(wt, "untracked.txt"), "not yours\n");
    mkdirSync(join(wt, ".claude"));
    const ran = join(base, "ran");
    git(other, "config", "core.fsmonitor", `touch '${ran}'; false`);
    const state = () => [git(wt, "for-each-ref"), git(wt, "status", "--porcelain"), readdirSync(wt).sort(), git(repo, "for-each-ref")];
    const before = state();
    const there = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: wt, stdio: "ignore" });
    try {
      await onBoth(repo, async (side, call) => {
        const place = { cwd: repo, path: wt };
        for (const [command, args] of [
          ["worktree_guard", place],
          ["worktree_remove_prepare", { ...place, killForeign: true }],
          ["worktree_remove", { ...place, opts: { removeAnyway: true, confirmNotOwned: true, teardownSkipped: true } }],
          ["worktree_stop_processes", { ...place, killForeign: true }],
          ["worktree_merge_back_check", place],
          ["worktree_merge_back_prepare", { ...place, target: "main" }],
          ["worktree_merge_back_squash", { ...place, target: "main" }],
          ["worktree_merge_back_fast_forward", { ...place, target: "main" }],
          ["worktree_unlock", place],
        ]) {
          expect((await call(command, args)).error, `${side} ${command}`).toMatch(NOT_OURS);
        }
        expect((await call("git_worktree_remove", { ...place, force: true })).error, side).toMatch(/not a \.git file|does not point back|validation failed/);
        expect((await call("worktree_agent_lock", { ...place, active: true })).value, side).toBe("notLinked");
        // The row stays, without a status, and says why.
        expect((await call("git_worktree_list", { cwd: repo })).value.map((w) => w.path), side).toEqual([repo, wt]);
        const [own, row] = (await call("git_worktree_status_all", { cwd: repo })).value;
        expect([own.path, own.branch, own.error], side).toEqual([repo, "main", null]);
        expect(row, side).toMatchObject({ path: wt, name: "task", branch: "", ahead: 0, behind: 0, has_upstream: false, modified: 0, conflicted: 0 });
        expect(row.error, side).toMatch(NOT_OURS);
        expect((await call("agent_session_list", { cwd: repo })).value, side).toEqual([]);
        expect(existsSync(ran), `${side}: its program ran`).toBe(false);
        expect(there.exitCode ?? there.signalCode, `${side}: its process was stopped`).toBe(null);
        expect(state(), side).toEqual(before);
      });
    } finally {
      there.kill();
    }
  }, 60_000);

  it("a worktree whose folder is gone stays removable", async () => {
    const repo = initRepo(at("gone/a"));
    await onBoth(repo, async (side, call) => {
      const wt = at("gone", side);
      git(repo, "worktree", "add", "-q", "-b", side, wt);
      rmSync(wt, { recursive: true });
      const opts = { removeAnyway: true, confirmNotOwned: true };
      expect((await call("worktree_remove", { cwd: repo, path: wt, opts })).error, side).toBe(undefined);
      expect(git(repo, "worktree", "list")).not.toContain(wt);
    });
  });

  it("one that was moved or repaired, or has relative links, is used as before", async () => {
    const repo = initRepo(at("moved/a"));
    const [plain, moved, repaired, relative] = ["plain", "moved", "repaired", "relative"].map((n) => at("moved", n));
    git(repo, "worktree", "add", "-q", plain);
    git(repo, "worktree", "add", "-q", at("moved/from"));
    git(repo, "worktree", "move", at("moved/from"), moved);
    git(repo, "worktree", "add", "-q", at("moved/by-hand"));
    renameSync(at("moved/by-hand"), repaired);
    git(repo, "worktree", "repair", repaired);
    git(repo, "worktree", "add", "-q", relative);
    const link = readFileSync(join(relative, ".git"), "utf-8").replace(at("moved") + "/", "../");
    writeFileSync(join(relative, ".git"), link);
    await onBoth(repo, async (side, call) => {
      const rows = (await call("git_worktree_status_all", { cwd: repo })).value;
      expect(rows.length, side).toBe(5);
      expect(rows.filter((r) => r.error || !r.branch), side).toEqual([]);
      for (const path of [plain, moved, repaired, relative]) {
        expect((await call("worktree_guard", { cwd: repo, path })).value?.untouchable, `${side} ${path}`).toBe(false);
        expect((await call("worktree_stop_processes", { cwd: repo, path, killForeign: false })).value, `${side} ${path}`).toEqual([]);
      }
      const { value } = await call("worktree_remove_prepare", { cwd: moved, path: plain, killForeign: false });
      expect(value?.survivors, side).toEqual([]);
    });
  }, 60_000);
});
