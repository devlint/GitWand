/**
 * A task's guardrails: `commands/guardrails.rs` (Rust, through the probe's
 * `runs guard-*` actions) and `dev-guardrails.mjs` hold the same rules in the
 * same file, read the same log lines, and write the same git wrapper.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __resetGuardWatchForTests, agentTabArgs, devGuardEvents, devGuardRun, devGuardTab, devGuardrailsGet, devGuardrailsSet, devGuardrailsSetDefaults, parseGuardLine } from "../../dev-guardrails.mjs";
import { devGuardSettings } from "../../dev-agent-hooks.mjs";
import { evaluateCall } from "../../dev-guard-rules.mjs";
import { allMoves, beginOwnWrite, writesCommits } from "../../dev-guard-moves.mjs";
import { COMMIT_REFUSAL_SENTENCE, mirrorKey, mirrorPlan, mirrorStub, pushBlockEntries, shimCmds, shimDirName, shimFiles, shimParams } from "../../dev-push-block.mjs";
import { runProbe } from "./probe.mjs";

const probe = (action, args) => runProbe("runs", { action: `guard-${action}`, ...args });
const RULES = { open: { push: "agent", commit: "agent" }, noCommit: { push: "agent", commit: "blocked" }, both: { push: "blocked", commit: "blocked" } };

let root, repo, store;
const git = (...args) => {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};
beforeEach(() => {
  root = realpathSync.native(mkdtempSync(join(tmpdir(), "gitwand-guardrails-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  store = join(root, "store", "guardrails.json");
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.com");
  git("commit", "-q", "--allow-empty", "-m", "first");
  __resetGuardWatchForTests();
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("guardrails: the store", () => {
  it("each side reads what the other wrote", () => {
    const get = () => {
      const r = probe("get", { cwd: repo, store });
      expect(r.ok, r.error).toBe(true);
      expect(r.value).toEqual(devGuardrailsGet(repo, store));
      return r.value;
    };
    expect(get()).toEqual({ rules: RULES.open, own: false, defaults: null });
    devGuardrailsSet(repo, RULES.both, store);
    expect(get()).toEqual({ rules: RULES.both, own: true, defaults: null });
    expect(probe("set-defaults", { cwd: repo, store, rules: RULES.noCommit }).ok).toBe(true);
    expect(get()).toEqual({ rules: RULES.both, own: true, defaults: RULES.noCommit });
    expect(probe("set", { cwd: repo, store, rules: null }).ok).toBe(true);
    expect(get()).toEqual({ rules: RULES.noCommit, own: false, defaults: RULES.noCommit });
    devGuardrailsSetDefaults(repo, RULES.open, store);
    expect(get()).toEqual({ rules: RULES.open, own: false, defaults: null });
  });

  it("a file that cannot be read is the same error, and stays as it is", () => {
    mkdirSync(join(root, "store"));
    for (const text of ["{", "{}", "[]", '{"version":3}', '{"version":2,"defaults":{"push":"agent","commit":"agent","paths":["/x"]}}', '{"version":1,"x":1}', '{"version":1,"tasks":{"a":{"rules":{"push":"no","commit":"agent"},"gitDir":"/a"}}}']) {
      writeFileSync(store, text);
      const r = probe("get", { cwd: repo, store });
      expect(r.ok, text).toBe(false);
      expect(() => devGuardrailsGet(repo, store), text).toThrow(r.error);
      expect(() => devGuardrailsSet(repo, RULES.both, store)).toThrow(r.error);
      expect(() => devGuardRun(process.env, 1, repo, { git: "git", path: store })).toThrow(r.error);
      expect(readFileSync(store, "utf8")).toBe(text);
    }
  });

  it("both sides find a task's rules after it, or its repository, moved", () => {
    const wt = (n) => join(root, n);
    git("worktree", "add", "-q", "../wt");
    devGuardrailsSet(wt("wt"), RULES.noCommit, store);
    git("worktree", "move", "../wt", "../wt2");
    expect(probe("set", { cwd: repo, store, rules: RULES.both }).ok).toBe(true);
    renameSync(repo, wt("renamed"));
    spawnSync("git", ["worktree", "repair", "../wt2"], { cwd: wt("renamed") });
    for (const [cwd, rules] of [[wt("wt2"), RULES.noCommit], [wt("renamed"), RULES.both]]) {
      expect(devGuardrailsGet(cwd, store)).toEqual({ rules, own: true, defaults: null });
      expect(probe("get", { cwd, store }).value).toEqual({ rules, own: true, defaults: null });
    }
    writeFileSync(join(wt("renamed"), ".git", "gitwand", "guardrails-id"), "x");
    const r = probe("get", { cwd: wt("renamed"), store });
    expect(r.ok).toBe(false);
    expect(() => devGuardrailsGet(wt("renamed"), store)).toThrow(r.error);
  });

  it("refuses rules it does not know", () => {
    const deny = (rule) => ({ ...RULES.open, deny: [rule] });
    const paths = (...p) => ({ ...RULES.open, paths: p });
    for (const rules of [{ push: "agent" }, { push: "agent", commit: "ask" }, { ...RULES.both, x: 1 }, deny({ match: "glob", text: "a" }), deny({ match: "exact", text: " a" }), deny({ match: "exact", text: "a", x: 1 }), deny({ match: "exact" }), { ...RULES.open, deny: null }, paths(""), paths("/a"), paths("../a"), paths("./a"), paths("a//b"), paths("a\\b"), paths("C:/a"), paths("~/a"), paths(".GIT/x"), paths("a\u202eb"), paths("a".repeat(501)), paths(...Array(21).fill("a")), { ...RULES.open, paths: "a" }]) {
      expect(probe("set", { cwd: repo, store, rules }).error).toBe("invalid guardrails");
      expect(() => devGuardrailsSet(repo, rules, store)).toThrow("invalid guardrails");
    }
    expect(existsSync(store)).toBe(false);
  });
});

describe("guardrails: what Claude asks before each call", () => {
  const gh = { match: "prefix", text: "gh  pr" };

  it("each side keeps the paths and commands the other wrote, in the same file", () => {
    const rules = { ...RULES.open, paths: ["docs/", "é à.md"], deny: [gh, { match: "exact", text: "pnpm publish" }] };
    devGuardrailsSet(repo, rules, store);
    expect(JSON.parse(readFileSync(store, "utf8")).version).toBe(2);
    expect(probe("get", { cwd: repo, store }).value).toEqual({ rules, own: true, defaults: null });
    const js = readFileSync(store, "utf8");
    expect(probe("set", { cwd: repo, store, rules }).value).toEqual(devGuardrailsGet(repo, store));
    expect(JSON.parse(readFileSync(store, "utf8"))).toEqual(JSON.parse(js));
    // Paths never become the default; none at all is no rule.
    const set = probe("set-defaults", { cwd: repo, store, rules }).value;
    expect(set.defaults).toEqual({ ...RULES.open, deny: rules.deny });
    expect(devGuardrailsSetDefaults(repo, rules, store)).toEqual(set);
    for (const empty of [{ ...RULES.open, paths: [], deny: [] }, { ...RULES.open, paths: null }]) {
      expect(probe("set", { cwd: repo, store, rules: empty }).value.rules).toEqual(RULES.open);
      expect(devGuardrailsSet(repo, empty, store).rules).toEqual(RULES.open);
    }
  });

  it("both sides answer every call alike", () => {
    mkdirSync(join(repo, "docs", "in"), { recursive: true });
    mkdirSync(join(repo, "src"));
    symlinkSync(join(repo, "src"), join(repo, "docs", "link"));
    symlinkSync(join(root, "nowhere"), join(repo, "docs", "dangling"));
    const rules = { ...RULES.open, paths: ["docs/", "README.md"], deny: [gh, { match: "exact", text: "pnpm publish" }] };
    const write = (file_path, tool = "Write", cwd = repo) => ({ tool, input: { file_path }, cwd });
    const run = (command, tool = "Bash") => ({ tool, input: { command }, cwd: repo });
    const allowed = [write("docs/a.md"), write(join(repo, "docs/new/x.md")), write("README.md", "Edit"), write("docs/link/../README.md"), write("a.md", "Edit", join(repo, "docs", "in")), write("../b.md", "Edit", join(repo, "docs", "in")), write("src/a", "Read"), run("ls"), run("echo gh pr"), run("gh prs"), run("pnpm publish --dry-run"), run("echo > src/a")];
    const refused = [write("src/a.ts"), write("docs2/a"), write("README.md.x"), write("docs/link/a.ts"), write("docs/dangling"), write("../x"), write("/etc/hosts"), write("~/x"), write(" docs/a"), write(""), write("a\u202eb\n"), write("docs/a.md", "Edit", "docs"), { tool: "NotebookEdit", input: { file_path: "docs/a" }, cwd: repo }, write("."),
      run("gh pr create"), run("cd a && gh   pr list"), run("a;gh pr x"), run("a\ngh pr x"), run("gh \\\n pr x"), run("x $(gh pr list)"), run("`gh pr list`"), run("A=1 B=$x sudo gh pr list"), run("if a; then gh pr x; fi"), run("a&gh pr x", "Monitor"), run(" pnpm\tpublish "), run("S=secret gh pr x", "PowerShell"), { tool: "Bash", input: {}, cwd: repo }];
    for (const [calls, isRefused] of [[allowed, false], [refused, true]]) {
      for (const c of calls) {
        const rust = probe("evaluate", { rules, root: repo, ...c });
        expect(rust.ok, rust.error).toBe(true);
        expect(rust.value, JSON.stringify(c)).toEqual(evaluateCall(rules, repo, c.tool, c.input, c.cwd));
        expect(rust.value !== null, JSON.stringify(c)).toBe(isRefused);
        expect(JSON.stringify(rust.value)).not.toContain("secret");
      }
    }
  });

  it("both sides start a guarded Claude with the same settings", () => {
    for (const all of [true, false]) expect(probe("launch", { all }).value).toEqual(devGuardSettings(all));
  });
});

describe("guardrails: the git wrapper", () => {
  const guards = [
    { push: true, commit: true, tab: false },
    { push: true, commit: false, tab: true },
    { push: false, commit: true, tab: true },
    { push: true, commit: true, tab: true },
  ];

  it("both sides write the same files for each guard", () => {
    const list = "add\npush\ncommit\ncommit-tree\ncherry-pick\nrevert\nam\nmerge\nstatus\n";
    const names = ["git-push", "git-commit", "git-am", "git-add", "git"];
    for (const guard of guards) {
      const c = { git: "/usr/bin/git", dir: "/t/gitwand-push-block-1/abc", remotes: [], list, exec: "/x", names, guard };
      const r = runProbe("runs", { action: "push-shim", ...c });
      expect(r.ok, r.error).toBe(true);
      const params = shimParams(pushBlockEntries([]));
      const cmds = shimCmds(list, guard);
      const f = shimFiles(c.git, c.dir, params, cmds, true, guard);
      expect(r.value).toEqual({ name: shimDirName(c.git, params, cmds, mirrorKey(c.exec, names), guard), git: f.git, gitCmd: f.gitCmd, params: f.params, cmds: f.cmds });
      const m = runProbe("runs", { action: "push-mirror", exec: "/x", names, shim: "/s/git", guard });
      const plan = mirrorPlan("/x", names, "/s/git", guard);
      expect(m.value).toEqual({ plan, stubs: plan.filter(([, k]) => k === "refuse").map(([n]) => mirrorStub(n, guard)) });
    }
  });

  it("the same arguments and log lines", () => {
    for (const agent of ["claude", "codex", "opencode", "vibe", "antigravity"]) {
      for (const flag of [true, false]) for (const held of [true, false]) expect(probe("agent-args", { agent, flag, held }).value).toEqual(agentTabArgs(agent, flag, held));
    }
    for (const line of ["push\tpush", "commit\tcherry-pick\r", "other\t", "other\tx", "push\t", "push\trm -rf", "commit\tCOMMIT", "", "x\ty"]) {
      expect(probe("parse-line", { line }).value, line).toEqual(parseGuardLine(line));
    }
  });

  it.skipIf(process.platform === "win32")("a run whose task holds commits neither commits nor pushes, and says why once", () => {
    devGuardrailsSet(repo, RULES.noCommit, store);
    const env = devGuardRun(process.env, 7, repo, { git: "git", path: store });
    const sh = (cmd) => spawnSync("sh", ["-c", cmd], { cwd: repo, env, encoding: "utf8" });
    expect(sh("git status").status).toBe(0);
    const c = sh("git commit --allow-empty -m x");
    expect(c.status).toBe(1);
    expect(c.stderr).toContain(COMMIT_REFUSAL_SENTENCE);
    // A child of git finds the wrapper too.
    expect(sh("git rebase --exec 'git commit --allow-empty -m y' --root").status).not.toBe(0);
    expect(sh("git push").status).toBe(1);
    // Leaving a cherry-pick commits nothing: git answers.
    expect(sh("git cherry-pick --quit").status).toBe(0);
    expect(git("log", "--format=%s")).toBe("first");
    const seen = devGuardEvents(() => true).refusals.map((r) => `${r.sessionId} ${r.rule} ${r.command}`);
    expect(seen).toEqual(["7 commit commit", "7 commit commit", "7 push push"]);
    expect(devGuardEvents(() => false).refusals).toHaveLength(3);
    expect(devGuardEvents(() => null).sessions).toEqual([]);
  });

  it("a tab whose task holds nothing starts as it did", () => {
    const env = { PATH: "/bin" };
    expect(devGuardTab(env, 8, repo, repo, RULES.open)).toBe(env);
    expect(devGuardEvents(() => true).sessions).toEqual([{ id: 8, cwd: repo, rules: RULES.open }]);
  });

  it("the block of a tab that may push leaves git's push settings alone", () => {
    const env = devGuardTab({ PATH: process.env.PATH }, 9, repo, repo, RULES.noCommit, { git: "git", path: store });
    expect(env.GIT_CONFIG_PARAMETERS).toBeUndefined();
    expect(readdirSync(env.PATH.split(":")[0])).toContain("git");
  });
});

describe("guardrails: what nothing stopped", () => {
  const at = (cwd, ...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_COMMITTER_DATE: "1700000000 +0000" } });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  };
  let n = 0;
  const commit = (cwd) => at(cwd, "commit", "-q", "--allow-empty", "-m", `x: ${++n}`);
  let wt;
  beforeEach(() => {
    git("worktree", "add", "-q", "-b", "task", "../wt");
    wt = join(root, "wt");
  });

  it("both sides read the same moves in git's journals", () => {
    const both = (cwd) => {
      const r = probe("moves", { cwd });
      expect(r.ok, r.error).toBe(true);
      expect(r.value).toEqual(allMoves(cwd));
      return r.value;
    };
    expect(both(wt)).toEqual([]);
    commit(repo); // the person, in the checkout of main
    expect(both(wt)).toEqual([]);
    const [from, main] = [at(wt, "rev-parse", "task"), at(wt, "rev-parse", "main")];
    commit(wt);
    commit(wt);
    at(wt, "commit", "-q", "--amend", "--allow-empty", "-m", "z");
    at(wt, "reset", "-q", "--hard", "HEAD~1");
    at(wt, "update-ref", "refs/heads/main", "refs/heads/task");
    const seen = both(wt);
    expect(seen.map((m) => [m.branch, m.from, m.count])).toEqual([[null, from, 3], ["main", main, 1]]);
    // Once on a remote, nothing appeared that is not there; what vanished still counts.
    at(wt, "update-ref", "refs/remotes/origin/main", "refs/heads/task");
    expect(both(wt)).toHaveLength(2);
    at(wt, "update-ref", "refs/remotes/origin/old", main);
    expect(both(wt)).toHaveLength(1);
    // The branch the task goes into is protected as main is.
    git("branch", "release/1", "main~0");
    git("config", "branch.task.gitwandSource", "release/1");
    commit(wt);
    at(wt, "update-ref", "refs/heads/release/1", "refs/heads/task");
    expect(both(wt).map((m) => m.branch)).toEqual([null, "release/1"]);
    expect(both(join(root, "store"))).toEqual([]);
  });

  it("the dev-server lists a commit made in a session that holds them, not GitWand's own", () => {
    devGuardrailsSet(repo, RULES.noCommit, store);
    devGuardTab({ ...process.env }, 5, wt, "/shown", RULES.noCommit, { git: "git", path: store });
    const done = beginOwnWrite();
    git("-C", wt, "commit", "-q", "--allow-empty", "-m", "from Files");
    done();
    expect(devGuardEvents(() => true, 1).moves).toEqual([]);
    commit(wt);
    expect(devGuardEvents(() => true, 2).moves).toMatchObject([{ id: 1, sessionId: 5, cwd: "/shown", branch: null, count: 1, at: 2 }]);
    commit(wt);
    expect(devGuardEvents(() => false, 3).moves).toHaveLength(2);
    commit(wt);
    expect(devGuardEvents(() => null, 4).moves).toHaveLength(2);
    expect([writesCommits("/api/git-commit", { identity: null }), writesCommits("/api/run-start", { identity: null }), writesCommits("/api/git-stage", {})]).toEqual([true, false, false]);
  });
});
