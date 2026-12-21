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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnv, runProbe } from "./probe.mjs";
import {
  CONFIG_UNREADABLE_SENTENCE,
  OLD_GIT_PUSHURL_SENTENCE,
  devApplyPushBlock,
  devGitVersion,
  inheritedConfig,
  isEnvConfig,
  parseGitVersion,
  pushBlockEntries,
  pushBlockEnv,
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
