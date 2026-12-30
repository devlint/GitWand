/**
 * The push block of a background run: `commands/run_push_block.rs` (Rust,
 * through the probe's `runs` actions) vs `dev-push-block.mjs`, byte for byte,
 * then the dev-server's block on real repositories (a push refused, commits,
 * hooks and fetches untouched, nothing written in `.git/config`).
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity -- run-push-block`
 */
import { describe, it, expect, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { isolatedEnv, runProbe } from "./probe.mjs";
import {
  CONFIG_UNREADABLE_SENTENCE,
  NO_GIT_SENTENCE,
  OLD_GIT_PUSHURL_SENTENCE,
  SHIM_LIST_CMDS,
  SHIM_LOOP_SENTENCE,
  SHIM_NO_LIST_SENTENCE,
  SHIM_REFUSAL_SENTENCE,
  SHIM_UNWRITABLE_SENTENCE,
  applyPushShim,
  devApplyPushBlock,
  devGitVersion,
  inheritedConfig,
  isEnvConfig,
  parseGitVersion,
  pushBlockEntries,
  pushBlockEnv,
  resolveRealGit,
  mirrorKey,
  mirrorPlan,
  mirrorStub,
  shimCmds,
  shimDirName,
  shimFiles,
  shimParams,
  shimParentName,
  writeShim,
} from "../../dev-push-block.mjs";

const posix = process.platform !== "win32";

/** GitWand's own environment, for the probe and for the dev side alike. */
const gitwandEnv = (extra = {}) =>
  isolatedEnv({
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
    ...extra,
  });

const probe = (action, args, env = gitwandEnv()) => runProbe("runs", { action, ...args }, env, { inherit: false });

/** `{ value }` or `{ error }`, from the probe. */
const probed = (r) => (r.ok ? { value: r.value } : { error: r.error });
/** `{ value }` or `{ error }`, from a dev function. */
const devSide = (fn) => {
  try {
    return { value: fn() };
  } catch (e) {
    return { error: e.message };
  }
};

describe("run push block: pure parts (Rust probe vs dev-push-block.mjs)", () => {
  it("builds the same GIT_CONFIG_PARAMETERS", () => {
    const cases = [
      { remotes: [], inherited: null },
      { remotes: ["origin", "up", "origin"], inherited: null },
      { remotes: ["origin"], inherited: "'user.name=K'" },
      { remotes: [], inherited: "   " },
      { remotes: ["a=b", "it's!", "with space"], inherited: " 'x.y=z' " },
    ];
    for (const c of cases) {
      const r = probe("push-block-env", c);
      expect(r.ok, r.error).toBe(true);
      expect(r.value.env).toEqual(pushBlockEnv(c.inherited, pushBlockEntries(c.remotes)));
    }
    // the values themselves, as the Rust unit tests pin them
    expect(pushBlockEnv(null, pushBlockEntries([]))).toEqual([["GIT_CONFIG_PARAMETERS", "'url.gitwand-push-blocked:///.pushInsteadOf='"]]);
    expect(pushBlockEnv("'user.name=K'", pushBlockEntries(["origin"]))).toEqual([
      ["GIT_CONFIG_PARAMETERS", "'user.name=K' 'url.gitwand-push-blocked:///.pushInsteadOf=' 'remote.origin.pushurl='"],
    ]);
    expect(pushBlockEnv(null, pushBlockEntries(["a=b"]))[0][1]).toBe("'url.gitwand-push-blocked:///.pushInsteadOf=' 'remote.a=b.pushurl'=''");
  });

  it("folds the same inherited config, and refuses the same malformed trios", () => {
    const envs = [
      {},
      { GIT_CONFIG_PARAMETERS: "  'a.b=c'  " },
      {
        GIT_CONFIG_COUNT: "2",
        GIT_CONFIG_KEY_0: "user.name",
        GIT_CONFIG_VALUE_0: "A",
        GIT_CONFIG_KEY_1: "safe.directory",
        GIT_CONFIG_VALUE_1: "it's!",
        GIT_CONFIG_PARAMETERS: "'x.y=z'",
      },
      { GIT_CONFIG_COUNT: " +1 ", GIT_CONFIG_KEY_0: "remote.a=b.pushurl", GIT_CONFIG_VALUE_0: "/x" },
      { GIT_CONFIG_COUNT: "0" },
      { GIT_CONFIG_COUNT: "x" },
      { GIT_CONFIG_COUNT: "-1" },
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_VALUE_0: "v" },
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b" },
      { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "", GIT_CONFIG_VALUE_0: "v" },
      { GIT_CONFIG_COUNT: "99999999999999999999999" },
    ];
    let refused = 0;
    for (const env of envs) {
      const rust = probed(probe("inherited-config", { env }));
      const dev = devSide(() => inheritedConfig(env));
      expect(dev, JSON.stringify(env)).toEqual(rust);
      if (dev.error) {
        expect(dev.error).toBe(CONFIG_UNREADABLE_SENTENCE);
        refused++;
      }
    }
    expect(refused).toBe(6);
    expect(inheritedConfig(envs[2])).toEqual({ params: "'user.name=A' 'safe.directory=it'\\''s'\\!'' 'x.y=z'", count: 2 });
  });

  it("reads git versions alike", () => {
    const texts = [
      "git version 2.39.3 (Apple Git-145)",
      "git version 2.31.0.windows.1\n",
      "git version 2.46.0",
      "nope",
      "git version x",
      "git version 2",
      "git version 99999999999.1",
      "  git version 3.0  ",
    ];
    for (const text of texts) {
      const r = probe("git-version", { text });
      expect(r.ok, r.error).toBe(true);
      expect(r.value.version, text).toEqual(parseGitVersion(text));
    }
    expect(parseGitVersion("git version 2.39.3 (Apple Git-145)")).toEqual([2, 39]);
    expect(parseGitVersion("nope")).toBe(null);
  });
});

const roots = [];
afterAll(() => {
  for (const r of roots) rmSync(r, { recursive: true, force: true });
});

/** A main checkout with a linked worktree `task`, and a bare `origin`. */
function scratch() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gw-push-block-")));
  roots.push(root);
  const env = gitwandEnv();
  const git = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf-8" });
  const main = join(root, "main");
  const bare = join(root, "remote.git");
  const task = join(root, "task");
  mkdirSync(main);
  git(root, "init", "-q", "--bare", bare);
  git(main, "init", "-q", "-b", "main");
  git(main, "commit", "-q", "--allow-empty", "-m", "init");
  git(main, "remote", "add", "origin", bare);
  git(main, "worktree", "add", "-q", "-b", "task/x", task);
  const second = join(root, "second.git");
  git(root, "init", "-q", "--bare", second);
  return { root, main, bare, task, second, git };
}

const refs = (bare) => execFileSync("git", ["for-each-ref"], { cwd: bare, env: gitwandEnv(), encoding: "utf-8" });
const modern = () => {
  const v = devGitVersion("git");
  return v != null && (v[0] > 2 || (v[0] === 2 && v[1] >= 46));
};

describe.skipIf(!posix)("run push block: the child's env config on real repositories (Rust probe vs dev)", () => {
  /** Both sides on the same repository: GitWand's env `own`, the command's `set`. */
  function both(task, { own = {}, set = {}, version = [2, 54] } = {}) {
    const env = gitwandEnv(own);
    const rust = probed(probe("apply-push-block", { cwd: task, version, set }, env));
    const dev = devSide(() => {
      const out = devApplyPushBlock({ ...env, ...set }, task, { version });
      return { env: Object.entries(out).filter(([k]) => isEnvConfig(k)).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)) };
    });
    expect(dev).toEqual(rust);
    return dev;
  }

  it("no remote with a push URL: the rule only", () => {
    const s = scratch();
    expect(both(s.task).value.env).toEqual([["GIT_CONFIG_PARAMETERS", "'url.gitwand-push-blocked:///.pushInsteadOf='"]]);
  });

  it("no remote at all", () => {
    const s = scratch();
    s.git(s.main, "remote", "remove", "origin");
    expect(both(s.task).value.env).toEqual([["GIT_CONFIG_PARAMETERS", "'url.gitwand-push-blocked:///.pushInsteadOf='"]]);
  });

  it("a push URL equal to the URL, and a distinct one: reset", () => {
    const s = scratch();
    s.git(s.main, "config", "remote.origin.pushurl", s.bare);
    s.git(s.main, "remote", "add", "up", s.second);
    s.git(s.main, "config", "remote.up.pushurl", "/nowhere");
    expect(both(s.task).value.env).toEqual([
      ["GIT_CONFIG_PARAMETERS", "'url.gitwand-push-blocked:///.pushInsteadOf=' 'remote.origin.pushurl=' 'remote.up.pushurl='"],
    ]);
  });

  it("a push URL below Git 2.46, or an unknown version: the same refusal", () => {
    const s = scratch();
    s.git(s.main, "config", "remote.origin.pushurl", "/nowhere");
    for (const version of [null, [2, 45], [1, 99]]) {
      expect(both(s.task, { version })).toEqual({ error: OLD_GIT_PUSHURL_SENTENCE });
    }
    expect(both(s.task, { version: [2, 46] }).value).toBeTruthy();
  });

  it("an inherited trio (GitWand's or the command's) is folded first and removed", () => {
    const s = scratch();
    const trio = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "remote.origin.pushurl", GIT_CONFIG_VALUE_0: s.second };
    for (const opts of [{ own: trio }, { set: trio }, { own: { ...trio, GIT_CONFIG_PARAMETERS: "'user.name=K'" } }]) {
      const got = both(s.task, opts).value.env;
      expect(got.map(([k]) => k)).toEqual(["GIT_CONFIG_PARAMETERS"]);
    }
    expect(both(s.task, { own: { ...trio, GIT_CONFIG_PARAMETERS: "'user.name=K'" } }).value.env[0][1]).toBe(
      `'remote.origin.pushurl=${s.second}' 'user.name=K' 'url.gitwand-push-blocked:///.pushInsteadOf=' 'remote.origin.pushurl='`,
    );
  });

  it("inherited parameters are kept ahead of the block, and their push URL is reset", () => {
    const s = scratch();
    const params = `'user.name=K' 'remote.origin.pushurl'='${s.second}'`;
    expect(both(s.task, { own: { GIT_CONFIG_PARAMETERS: params } }).value.env).toEqual([
      ["GIT_CONFIG_PARAMETERS", `${params} 'url.gitwand-push-blocked:///.pushInsteadOf=' 'remote.origin.pushurl='`],
    ]);
    // the command's own value wins over GitWand's
    expect(both(s.task, { own: { GIT_CONFIG_PARAMETERS: params }, set: { GIT_CONFIG_PARAMETERS: "'a.b=c'" } }).value.env).toEqual([
      ["GIT_CONFIG_PARAMETERS", "'a.b=c' 'url.gitwand-push-blocked:///.pushInsteadOf='"],
    ]);
  });

  it("a malformed trio, or a config git cannot read: the same refusal", () => {
    const s = scratch();
    expect(both(s.task, { own: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b" } })).toEqual({ error: CONFIG_UNREADABLE_SENTENCE });
    expect(both(s.task, { set: { GIT_CONFIG_COUNT: "x" } })).toEqual({ error: CONFIG_UNREADABLE_SENTENCE });
    const cfg = join(s.main, ".git", "config");
    writeFileSync(cfg, `${readFileSync(cfg, "utf-8")}[bad\n`);
    expect(both(s.task)).toEqual({ error: CONFIG_UNREADABLE_SENTENCE });
  });
});

describe.skipIf(!posix)("run push block: git under the dev block", () => {
  /** git in `cwd` under the block built for `cwd` (`own` added to GitWand's env). */
  const blocked = (cwd, args, own = {}) =>
    spawnSync("git", args, { cwd, env: devApplyPushBlock(gitwandEnv(own), cwd), encoding: "utf-8" });

  it("refuses a push; commits, hooks and the config file are untouched", () => {
    const s = scratch();
    const marker = join(s.root, "marker");
    const hook = join(s.main, ".git", "hooks", "pre-commit");
    mkdirSync(join(s.main, ".git", "hooks"), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\necho ran > '${marker}'\n`);
    chmodSync(hook, 0o755);
    const config = readFileSync(join(s.main, ".git", "config"));
    const c = blocked(s.task, ["commit", "--allow-empty", "-m", "x"]);
    expect(c.status, c.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);
    // without the block, this push would go through
    expect(spawnSync("git", ["push", "-q", "--dry-run", "origin", "HEAD"], { cwd: s.task, env: gitwandEnv() }).status).toBe(0);
    expect(blocked(s.task, ["push", "origin", "HEAD"]).status).not.toBe(0);
    expect(blocked(s.task, ["push", s.bare, "HEAD"]).status).not.toBe(0);
    expect(refs(s.bare)).toBe("");
    expect(readFileSync(join(s.main, ".git", "config"))).toEqual(config);
  });

  it("refuses a push to an explicit push URL, and fetch still works", () => {
    const s = scratch();
    s.git(s.main, "push", "-q", "origin", "main");
    const before = refs(s.bare);
    s.git(s.main, "config", "remote.origin.pushurl", s.second);
    if (!modern()) {
      expect(() => devApplyPushBlock(gitwandEnv(), s.task)).toThrow(OLD_GIT_PUSHURL_SENTENCE);
      return;
    }
    expect(blocked(s.task, ["push", "origin", "HEAD"]).status).not.toBe(0);
    expect(refs(s.second)).toBe("");
    expect(refs(s.bare)).toBe(before);
    const f = blocked(s.task, ["fetch", "origin"]);
    expect(f.status, f.stderr).toBe(0);
  });

  it("a push URL equal to the URL: push refused, fetch works", () => {
    const s = scratch();
    s.git(s.main, "push", "-q", "origin", "main");
    const before = refs(s.bare);
    s.git(s.main, "config", "remote.origin.pushurl", s.bare);
    if (!modern()) {
      expect(() => devApplyPushBlock(gitwandEnv(), s.task)).toThrow(OLD_GIT_PUSHURL_SENTENCE);
      return;
    }
    expect(blocked(s.task, ["push", "origin", "HEAD"]).status).not.toBe(0);
    expect(refs(s.bare)).toBe(before);
    expect(blocked(s.task, ["fetch", "origin"]).status).toBe(0);
    expect(spawnSync("git", ["rev-parse", "--verify", "origin/main"], { cwd: s.task, env: gitwandEnv() }).status).toBe(0);
  });

  it("an inherited trio's push URL is reset, and commits still work without any KEY variable", () => {
    const s = scratch();
    const trio = { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "remote.origin.pushurl", GIT_CONFIG_VALUE_0: s.second };
    if (!modern()) {
      expect(() => devApplyPushBlock(gitwandEnv(trio), s.task)).toThrow(OLD_GIT_PUSHURL_SENTENCE);
      return;
    }
    expect(blocked(s.task, ["push", "origin", "HEAD"], trio).status).not.toBe(0);
    expect(refs(s.second)).toBe("");
    const env = devApplyPushBlock(gitwandEnv(trio), s.task);
    expect(Object.keys(env).filter((k) => k.includes("KEY"))).toEqual([]);
    const c = spawnSync("git", ["commit", "--allow-empty", "-m", "y"], { cwd: s.task, env, encoding: "utf-8" });
    expect(c.status, c.stderr).toBe(0);
  });
});

describe("run push block: the git shim's text (Rust probe vs dev-push-block.mjs)", () => {
  it("writes the same git, git.cmd, params and cmds, in the same directory name", () => {
    const list = "add\npush\nstatus\nsend-pack\nhttp-push\nremote\nremote-https\nfoo\nwe ird\nstatus\n  log  \n";
    const cases = [
      { git: "/usr/bin/git", dir: "/tmp/gitwand-push-block-501/abc", remotes: [], list },
      { git: "/usr/bin/git", dir: "/tmp/gitwand-push-block-501/abc", remotes: [], list, exec: "/x/git-core", names: ["git-push", "git", "git-add", "mergetools"] },
      { git: "/opt/it's/git", dir: "/tmp/a b/c", remotes: ["origin"], list: "status\n", exec: "/a b/it's", names: [] },
      { git: "/opt/it's/git", dir: "/tmp/a b/c", remotes: ["origin", "a=b", "it's!"], list: "status\n" },
      { git: "C:\\Program Files\\Git\\cmd\\git.exe", dir: "C:\\Users\\K\\AppData\\Local\\Temp\\gitwand-push-block-K\\abc", remotes: ["up"], list },
      { git: "C:\\G%x%\\git.exe", dir: "C:\\Users\\a%b&c!d\\Temp\\gitwand-push-block-a\\abc", remotes: [], list: "" },
    ];
    for (const c of cases) {
      const r = probe("push-shim", c);
      expect(r.ok, r.error).toBe(true);
      const params = shimParams(pushBlockEntries(c.remotes));
      const cmds = shimCmds(c.list);
      const key = c.exec ? mirrorKey(c.exec, c.names) : "";
      const f = shimFiles(c.git, c.dir, params, cmds, c.exec !== undefined);
      expect(r.value).toEqual({ name: shimDirName(c.git, params, cmds, key), git: f.git, gitCmd: f.gitCmd, params: f.params, cmds: f.cmds });
    }
    expect(shimParams(pushBlockEntries(["origin"]))).toBe("'url.gitwand-push-blocked:///.pushInsteadOf=' 'remote.origin.pushurl='\n");
    expect(shimCmds(list)).toBe("add\nstatus\nremote\nremote-https\nfoo\nlog\n");
  });

  it("plans the same exec-path mirror, for this machine's git and odd names", () => {
    const real = spawnSync("git", ["--exec-path"], { encoding: "utf-8" }).stdout.trim();
    const cases = [
      { exec: real, names: readdirSync(real), shim: "/t/gitwand-push-block-501/abc/git" },
      { exec: "/x", names: ["git-push", "git-send-pack", "git-http-push", "Z", "a", "git-remote-https", ".hidden", "é"], shim: "/s/git" },
      { exec: "/x", names: [], shim: "/s/git" },
    ];
    for (const c of cases) {
      const r = probe("push-mirror", c);
      expect(r.ok, r.error).toBe(true);
      expect(r.value).toEqual({ plan: mirrorPlan(c.exec, c.names, c.shim), stubs: [...c.names].filter((n) => ["git-push", "git-send-pack", "git-http-push"].includes(n)).sort().map((n) => mirrorStub(n)) });
    }
    const plan = mirrorPlan(real, readdirSync(real), "/s/git");
    expect(plan.filter(([, k]) => k === "refuse").map(([n]) => n)).toEqual(expect.arrayContaining(["git-push", "git-send-pack"]));
    expect(plan.find(([n]) => n === "git")).toEqual(["git", "link", "/s/git"]);
  });

  it("git.cmd: CRLF, the real git quoted, the refusals, the entries and commands kept in their files (every platform)", () => {
    const f = shimFiles("C:\\Program Files\\Git\\cmd\\git.exe", "C:\\T\\gitwand-push-block-K\\abc", "'x.y=z'\n", "status\n", false);
    const c = f.gitCmd;
    expect(c.startsWith("@echo off\r\n")).toBe(true);
    expect(c.replace(/\r\n/g, "")).not.toContain("\n");
    expect(c).toContain('"C:\\Program Files\\Git\\cmd\\git.exe" %*');
    expect(c).toContain('("C:\\T\\gitwand-push-block-K\\abc\\params")');
    expect(c).toContain('("C:\\T\\gitwand-push-block-K\\abc\\cmds")');
    expect(c).toContain(`echo ${SHIM_REFUSAL_SENTENCE}`);
    for (const n of ["push", "send-pack", "http-push"]) expect(c).toContain(`if /i "%gw_a%"=="${n}" goto refuse`);
    expect(c).toContain('if "%gw_a:~0,12%"=="--exec-path=" goto refuse');
    expect(c).not.toContain("x.y=z");
    expect(f.git).not.toContain("x.y=z");
    expect(f.git).not.toContain("status\n");
    expect(f.cmds).toBe("status\n");
    expect(f.git).toContain("exec 'C:\\Program Files\\Git\\cmd\\git.exe' \"$@\"");
  });

  it("git.cmd: % doubled in paths, the loop guard, the global options", () => {
    const f = shimFiles("C:\\G%x%\\git.exe", "C:\\Users\\a%b\\T\\abc", "'x.y=z'\n", "status\n", false);
    expect(f.gitCmd).toContain('"C:\\G%%x%%\\git.exe" %*');
    expect(f.gitCmd).toContain('("C:\\Users\\a%%b\\T\\abc\\params")');
    expect(f.gitCmd).toContain('("C:\\Users\\a%%b\\T\\abc\\cmds")');
    expect(f.git).toContain("exec 'C:\\G%x%\\git.exe' ");
    expect(f.gitCmd).toContain(`echo ${SHIM_LOOP_SENTENCE} 1>&2`);
    expect(f.gitCmd).toContain('if "%gw_a%"=="--no-advice" goto flag');
    expect(f.gitCmd).toContain('if "%gw_a%"=="--attr-source" goto skiparg');
    expect(f.gitCmd).toContain('if "%gw_a%"=="-c" goto skiparg');
    expect(f.git).toContain("push | send-pack | http-push) gw_refuse push ");
  });
});

describe.skipIf(!posix)("run push block: the dev git shim on real repositories", () => {
  const SCRUBBED_PARAMS = "'http.proxyAuthMethod=basic'";

  /** The run's env for `s.task` (`temp` under the scratch root): both layers. */
  function shimmed(s) {
    const temp = join(s.root, "tmp");
    mkdirSync(temp, { recursive: true });
    const env = devApplyPushBlock(gitwandEnv(), s.task, { temp });
    return { env, dir: env.PATH.split(delimiter)[0] };
  }

  /** `sh -c script` with only PATH, HOME and what Claude Code rebuilds. */
  function scrubbed(s, PATH, cwd, script) {
    const HOME = join(s.root, "home");
    mkdirSync(HOME, { recursive: true });
    return spawnSync("/bin/sh", ["-c", script], { cwd, env: { PATH, HOME, GIT_CONFIG_PARAMETERS: SCRUBBED_PARAMS }, encoding: "utf-8" });
  }

  const userConfig = (s) => {
    s.git(s.main, "config", "user.name", "t");
    s.git(s.main, "config", "user.email", "t@example.com");
  };

  const refusedByShim = (r) => {
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(SHIM_REFUSAL_SENTENCE);
  };

  it("the QA case: a push from a scrubbed env is refused, the remote unchanged", () => {
    const s = scratch();
    const { env } = shimmed(s);
    expect(scrubbed(s, process.env.PATH, s.task, "git push -q --dry-run origin HEAD").status).toBe(0);
    refusedByShim(scrubbed(s, env.PATH, s.task, "git push origin HEAD"));
    expect(refs(s.bare)).toBe("");
  });


  /** `git <pushCmd>` run by `git rebase --exec`, through the shim. */
  const nestedPush = (s, PATH, pushCmd) =>
    scrubbed(s, PATH, s.task, `git commit -q --allow-empty -m n && git rebase -q -x "${pushCmd}" HEAD~1`);

  it("an alias is refused, and so is a push git runs itself", () => {
    const s = scratch();
    userConfig(s);
    s.git(s.main, "config", "alias.p", "push");
    const { env } = shimmed(s);
    expect(scrubbed(s, process.env.PATH, s.task, "git p -q --dry-run origin HEAD").status).toBe(0);
    refusedByShim(scrubbed(s, env.PATH, s.task, "git p origin HEAD"));
    refusedByShim(nestedPush(s, env.PATH, "git push origin HEAD:refs/heads/x"));
    expect(refs(s.bare)).toBe("");
  });

  it("a git started by git is the shim again, through the exec-path mirror", () => {
    const s = scratch();
    userConfig(s);
    const { env, dir } = shimmed(s);
    // without the mirror, both push
    for (const c of [`git send-pack '${s.bare}' HEAD:refs/heads/c1`, `env -u GIT_CONFIG_PARAMETERS git push '${s.bare}' HEAD:refs/heads/c2`]) {
      const r = nestedPush(s, process.env.PATH, c);
      expect(r.status, r.stderr).toBe(0);
    }
    expect(refs(s.bare)).toContain("refs/heads/c2");
    const before = refs(s.bare);
    for (const c of [
      `git send-pack '${s.bare}' HEAD:refs/heads/x`,
      `env -u GIT_CONFIG_PARAMETERS git push '${s.bare}' HEAD:refs/heads/y`,
      `env -u GIT_CONFIG_PARAMETERS git-push '${s.bare}' HEAD:refs/heads/z`,
    ]) {
      refusedByShim(nestedPush(s, env.PATH, c));
      scrubbed(s, env.PATH, s.task, "git rebase --abort");
    }
    // a hook that pushes
    const marker = join(s.root, "hook-push");
    const hook = join(s.main, ".git", "hooks", "pre-commit");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\nenv -u GIT_CONFIG_PARAMETERS git push '${s.bare}' HEAD:refs/heads/h 2> '${marker}'\nexit 0\n`);
    chmodSync(hook, 0o755);
    const c = scrubbed(s, env.PATH, s.task, "git commit -q --allow-empty -m h");
    expect(c.status, c.stderr).toBe(0);
    expect(readFileSync(marker, "utf-8")).toContain(SHIM_REFUSAL_SENTENCE);
    rmSync(hook);
    expect(refs(s.bare)).toBe(before);
    // what still works
    const ok = scrubbed(s, env.PATH, s.task, `git fetch -q '${s.bare}' refs/heads/c1 && git rebase -q -x 'git status --short' HEAD~1 && git --exec-path`);
    expect(ok.status, ok.stderr).toBe(0);
    expect(ok.stdout.trim()).toBe(join(dir, "exec"));
    expect(readlinkSync(join(dir, "exec", "git"))).toBe(join(dir, "git"));
    expect(readFileSync(join(dir, "exec", "git-push"), "utf-8")).toBe(mirrorStub());
  });

  it("aliases never run, however they were written; push, send-pack and http-push are refused", () => {
    const s = scratch();
    userConfig(s);
    const { env } = shimmed(s);
    // without the shim, an alias written by git config pushes (the review's case)
    const control = scrubbed(
      s,
      process.env.PATH,
      s.task,
      `git config foo.s send-pack && git config --rename-section foo alias && git s '${s.bare}' HEAD:refs/heads/control`,
    );
    expect(control.status, control.stderr).toBe(0);
    s.git(s.main, "config", "--remove-section", "alias");
    const before = refs(s.bare);
    for (const [script, cwd] of [
      [`git config foo.s send-pack && git config --rename-section foo alias && git s '${s.bare}' HEAD:refs/heads/x`, s.task],
      [`git clone -q -c alias.s=send-pack '${s.main}' cl && cd cl && git s '${s.bare}' HEAD:refs/heads/x`, s.root],
      [`git -c alias.s=send-pack s '${s.bare}' HEAD:refs/heads/x`, s.task],
      [`git -c ALIAS.S=send-pack S '${s.bare}' HEAD:refs/heads/x`, s.task],
      [`V=send-pack git --config-env=alias.s=V s '${s.bare}' HEAD:refs/heads/x`, s.task],
      [`git config alias.s send-pack && git s '${s.bare}' HEAD:refs/heads/x`, s.task],
      [`git config --comment get alias.s send-pack && git s '${s.bare}' HEAD:refs/heads/x`, s.task],
      [`git push '${s.bare}' HEAD:refs/heads/x`, s.task],
      [`git send-pack '${s.bare}' HEAD:refs/heads/x`, s.task],
      [`git http-push '${s.bare}' HEAD`, s.task],
      ["git --exec-path=/tmp status", s.task],
    ]) {
      refusedByShim(scrubbed(s, env.PATH, cwd, script));
      rmSync(join(s.root, "cl"), { recursive: true, force: true });
    }
    expect(refs(s.bare)).toBe(before);
    // config and remote writes are allowed: an alias cannot run, push is refused by name
    const c = scrubbed(
      s,
      env.PATH,
      s.task,
      `git -c user.name=x commit -q --allow-empty -m x && git config remote.origin.url && git config --local --get alias.s && git remote set-url origin '${s.bare}' && git status --short && git --version && git --exec-path`,
    );
    expect(c.status, c.stderr).toBe(0);
    expect(c.stdout).toContain(s.bare);
    expect(c.stdout).toContain("send-pack");
    expect(c.stdout).toContain("git version");
  });

  it("a git-<name> program on PATH when the shim is written runs; one added later is refused", () => {
    const s = scratch();
    const bin = join(s.root, "bin");
    mkdirSync(bin);
    const tool = (name) => {
      writeFileSync(join(bin, `git-${name}`), `#!/bin/sh\necho ${name}-ran\n`);
      chmodSync(join(bin, `git-${name}`), 0o755);
    };
    tool("gwfoo");
    const temp = join(s.root, "tmp");
    mkdirSync(temp, { recursive: true });
    const out = applyPushShim({ PATH: `${bin}${delimiter}${process.env.PATH}` }, temp, "git", pushBlockEntries([]));
    const r = scrubbed(s, out.PATH, s.task, "git gwfoo");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("gwfoo-ran");
    tool("gwbar");
    refusedByShim(scrubbed(s, out.PATH, s.task, "git gwbar"));
  });

  it("a git that cannot list its commands refuses the turn", () => {
    const s = scratch();
    const real = fakeGit(s.root, "exit 129\n");
    expect(() => applyPushShim({ PATH: "/usr/bin:/bin" }, join(s.root, "tmp"), real, pushBlockEntries([]))).toThrow(SHIM_NO_LIST_SENTENCE);
  });

  it("global options before push, and send-pack, are refused", () => {
    const s = scratch();
    const { env } = shimmed(s);
    refusedByShim(scrubbed(s, env.PATH, s.root, `git -C '${s.task}' push origin HEAD`));
    refusedByShim(scrubbed(s, env.PATH, s.task, "git --no-pager push origin HEAD"));
    refusedByShim(scrubbed(s, env.PATH, s.task, `git --git-dir='${s.task}/.git' -c a.b=c --bare push origin HEAD`));
    refusedByShim(scrubbed(s, env.PATH, s.task, `git send-pack '${s.bare}' HEAD`));
    expect(refs(s.bare)).toBe("");
  });

  it("commit and its hook work, status with -C works, the shell's parameters are kept", () => {
    const s = scratch();
    userConfig(s);
    const marker = join(s.root, "marker");
    const hook = join(s.main, ".git", "hooks", "pre-commit");
    mkdirSync(dirname(hook), { recursive: true });
    writeFileSync(hook, `#!/bin/sh\necho ran > '${marker}'\n`);
    chmodSync(hook, 0o755);
    const { env } = shimmed(s);
    const c = scrubbed(s, env.PATH, s.task, "git commit --allow-empty -m x");
    expect(c.status, c.stderr).toBe(0);
    expect(existsSync(marker)).toBe(true);
    const st = scrubbed(s, env.PATH, s.root, `git -C '${s.task}' status --short`);
    expect(st.status, st.stderr).toBe(0);
    expect(scrubbed(s, env.PATH, s.task, "git config http.proxyAuthMethod").stdout.trim()).toBe("basic");
  });

  it("an explicit push URL: push, an alias and a push git runs itself refused", () => {
    const s = scratch();
    s.git(s.main, "config", "remote.origin.pushurl", s.second);
    if (!modern()) return;
    s.git(s.main, "config", "alias.p", "push");
    const { env, dir } = shimmed(s);
    expect(readFileSync(join(dir, "params"), "utf-8")).toContain("'remote.origin.pushurl='");
    expect(scrubbed(s, process.env.PATH, s.task, "git p -q --dry-run origin HEAD").status).toBe(0);
    refusedByShim(scrubbed(s, env.PATH, s.task, "git push origin HEAD"));
    refusedByShim(scrubbed(s, env.PATH, s.task, "git p origin HEAD"));
    userConfig(s);
    refusedByShim(nestedPush(s, env.PATH, "git push origin HEAD:refs/heads/x"));
    expect(refs(s.second)).toBe("");
    expect(refs(s.bare)).toBe("");
  });

  it("the directory is private, reused for the same content, one per content", () => {
    const s = scratch();
    const temp = join(s.root, "tmp");
    mkdirSync(temp);
    const a = writeShim(temp, "/usr/bin/git", "'a.b='\n", "status\n");
    const parent = dirname(a);
    expect(parent).toBe(join(temp, shimParentName()));
    const mode = (p) => statSync(p).mode & 0o777;
    expect(mode(parent)).toBe(0o700);
    expect(mode(join(a, "git"))).toBe(0o755);
    expect(readFileSync(join(a, "params"), "utf-8")).toBe("'a.b='\n");
    chmodSync(parent, 0o755);
    expect(writeShim(temp, "/usr/bin/git", "'a.b='\n", "status\n")).toBe(a);
    expect(mode(parent)).toBe(0o700);
    const b = writeShim(temp, "/usr/bin/git", "'c.d='\n", "status\n");
    expect(b).not.toBe(a);
    expect(existsSync(join(a, "git"))).toBe(true);
    expect(readdirSync(a).sort()).toEqual(["cmds", "git", "git.cmd", "params"]);
    // with a mirror: its entries, and the same content reused
    const src = join(s.root, "exec-src");
    mkdirSync(src);
    const exec = { path: src, names: ["git-add", "git-push"] };
    const m = writeShim(temp, "/usr/bin/git", "'a.b='\n", "status\n", exec);
    expect(m).not.toBe(a);
    expect(mode(join(m, "exec"))).toBe(0o700);
    expect(readlinkSync(join(m, "exec", "git"))).toBe(join(m, "git"));
    expect(readlinkSync(join(m, "exec", "git-add"))).toBe(join(src, "git-add"));
    expect(readFileSync(join(m, "exec", "git-push"), "utf-8")).toBe(mirrorStub());
    expect(writeShim(temp, "/usr/bin/git", "'a.b='\n", "status\n", exec)).toBe(m);
  });

  it("a parent that is a symlink is refused", () => {
    const s = scratch();
    const temp = join(s.root, "tmp");
    mkdirSync(temp);
    const elsewhere = join(s.root, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, join(temp, shimParentName()));
    expect(() => writeShim(temp, "/usr/bin/git", "'a.b='\n", "status\n")).toThrow(SHIM_UNWRITABLE_SENTENCE);
  });

  it("the real git is found past any shim; none found refuses; the run's own PATH is prepended to", () => {
    const s = scratch();
    const { env, dir } = shimmed(s);
    const real = resolveRealGit("git", env.PATH);
    expect(real.startsWith("/")).toBe(true);
    expect(dirname(real)).not.toBe(dir);
    expect(resolveRealGit("git", dir)).toBe(null);
    expect(resolveRealGit("/nowhere/git", env.PATH)).toBe(null);
    const temp = join(s.root, "tmp");
    expect(() => applyPushShim({ PATH: process.env.PATH }, temp, "no-such-git-gitwand", pushBlockEntries([]))).toThrow(NO_GIT_SENTENCE);
    const out = applyPushShim({ PATH: "/usr/bin:/bin" }, temp, "git", pushBlockEntries([]));
    expect(out.PATH.endsWith(":/usr/bin:/bin")).toBe(true);
  });

  it("the classifier table: what the shim refuses and what it passes on", () => {
    const s = scratch();
    const real = fakeGit(s.root, "echo RAN\n");
    const dir = writeShim(join(s.root, "tmp"), real, "'a.b='\n", realCmds());
    for (const [args, refused] of CLASSIFIER) {
      const r = spawnSync("/bin/sh", [join(dir, "git"), ...args], { env: { PATH: "/usr/bin:/bin", V: "send-pack" }, encoding: "utf-8" });
      if (refused) {
        expect(r.status, args.join(" ")).not.toBe(0);
        expect(r.stderr, args.join(" ")).toContain(SHIM_REFUSAL_SENTENCE);
        expect(r.stdout, args.join(" ")).not.toContain("RAN");
      } else {
        expect(r.status, `${args.join(" ")}: ${r.stderr}`).toBe(0);
        expect(r.stdout.trim(), args.join(" ")).toBe("RAN");
      }
    }
  });

  it("a git that finds the shim again stops", () => {
    const s = scratch();
    const counter = join(s.root, "count");
    const real = fakeGit(
      s.root,
      `n=$(cat '${counter}' 2>/dev/null || echo 0)\nn=$((n + 1))\necho $n > '${counter}'\n[ $n -gt 20 ] && { echo gave-up; exit 3; }\nexec git "$@"\n`,
    );
    const dir = writeShim(join(s.root, "tmp"), real, "'a.b='\n", realCmds());
    const r = spawnSync("/bin/sh", ["-c", "git status"], { env: { PATH: `${dir}:/usr/bin:/bin` }, encoding: "utf-8", timeout: 20_000 });
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain(SHIM_LOOP_SENTENCE);
    expect(Number(readFileSync(counter, "utf-8").trim())).toBeLessThanOrEqual(10);
  });

  it("paths with a space and a quote work; a double quote is refused", () => {
    const s = scratch();
    const temp = join(s.root, "a b'c");
    mkdirSync(temp);
    const out = applyPushShim({ PATH: process.env.PATH }, temp, "git", pushBlockEntries([]));
    const st = scrubbed(s, out.PATH, s.task, "git status --short");
    expect(st.status, st.stderr).toBe(0);
    refusedByShim(scrubbed(s, out.PATH, s.task, "git push origin HEAD"));
    const quoted = join(s.root, 'q"x');
    mkdirSync(quoted);
    expect(() => writeShim(quoted, "/usr/bin/git", "'a.b='\n", "status\n")).toThrow(SHIM_UNWRITABLE_SENTENCE);
    expect(() => writeShim(join(s.root, "tmp"), '/usr/b"in/git', "'a.b='\n", "status\n")).toThrow(SHIM_UNWRITABLE_SENTENCE);
  });
});

/** The same table as the Rust test `shim_classifier_table`, with this machine's git commands. */
const CLASSIFIER = [
  [["push"], true],
  [["PUSH"], true],
  [["send-pack", "x"], true],
  [["http-push", "x"], true],
  [["-C", "d", "send-pack", "x"], true],
  [["--no-advice", "push"], true],
  [["--no-lazy-fetch", "push"], true],
  [["--attr-source", "HEAD", "push"], true],
  [["--attr-source=HEAD", "push"], true],
  [["--shallow-file", "f", "push"], true],
  [["-c", "alias.s=send-pack", "s", "x"], true],
  [["-c", "ALIAS.P=push", "P"], true],
  [["--config-env", "alias.s=V", "s"], true],
  [["--config-env=alias.s=V", "s"], true],
  [["s", "x"], true],
  [["co", "main"], true],
  [["--exec-path=/x", "status"], true],
  [["--unknown-option", "status"], true],
  [["-x"], true],
  [[], false],
  [["status"], false],
  [["commit", "-m", "push"], false],
  [["-c", "user.name=x", "commit"], false],
  [["-c", "alias.s=send-pack", "status"], false],
  [["--config-env=user.name=V", "status"], false],
  [["config", "remote.origin.url"], false],
  [["config", "--local", "--get", "alias.x"], false],
  [["config", "alias.s", "send-pack"], false],
  [["config", "--rename-section", "foo", "alias"], false],
  [["remote", "set-url", "origin", "x"], false],
  [["remote", "add", "x", "y"], false],
  [["clone", "-c", "alias.s=send-pack", "a", "b"], false],
  [["--no-pager", "log"], false],
  [["--version"], false],
  [["-v"], false],
  [["--help"], false],
  [["--exec-path"], false],
  [["--list-cmds=main"], false],
  [["help", "push"], false],
  [["remote-https", "origin", "x"], false],
  [["submodule--helper", "foreach"], false],
  [["--super-prefix=a/", "status"], false],
  [["-c", "x.y=z"], false],
];

/** The `cmds` file for this machine's git. */
const realCmds = () => shimCmds(spawnSync("git", [SHIM_LIST_CMDS], { encoding: "utf-8" }).stdout ?? "");

/** A fake real git in `root` running `body`; `root/tmp` exists. */
function fakeGit(root, body) {
  const p = join(root, "fake-git");
  writeFileSync(p, `#!/bin/sh\n${body}`);
  chmodSync(p, 0o755);
  mkdirSync(join(root, "tmp"), { recursive: true });
  return p;
}
