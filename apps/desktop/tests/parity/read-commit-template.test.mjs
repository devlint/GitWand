/**
 * Parity tests: `read_commit_template` (Rust) vs `/api/read-commit-template`
 * (Node dev-server).
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity`
 *
 * The path comes from `git config commit.template` on both sides, never from
 * the caller, and only a small regular file is read. Every case sets the key
 * in the fixture repo itself, so a template in the host's global config never
 * leaks in (an empty value is how git config says "unset" over a global one).
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { resolveBin } from "../../dev-bin.mjs";
import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv, runProbe } from "./probe.mjs";
import { mkTempRepo } from "./fixtures.mjs";

/** POST /api/read-commit-template, in the same {ok, value, error} shape as runProbe. */
async function nodeReadTemplate(dev, cwd) {
  const res = await dev.fetch("/api/read-commit-template", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd }),
  });
  const data = await res.json().catch(() => ({}));
  return res.ok ? { ok: true, value: data } : { ok: false, error: data.error };
}

/**
 * HOME for both sides (set in beforeAll), so git reads the same global
 * config; both children get only `isolatedEnv`, never the runner's secrets.
 */
let home = "";

/** The Rust side, with the dev-server's HOME. */
function probe(cwd) {
  return runProbe("read-commit-template", { cwd }, env(), { inherit: false });
}

/**
 * Where this file makes its repositories, opened on both sides: the harness
 * opens the temporary folder, home-level here since it contains HOME.
 */
let box = "";
const env = () => isolatedEnv({ HOME: home, GITWAND_DEV_OPEN_REPOS: box });

/** Repos made by this file, removed in `afterAll`. */
const repos = [];

/** A repo whose local `commit.template` is `value`. */
function repoWithTemplate(value) {
  const cwd = mkTempRepo(`${basename(box)}/repo-`);
  repos.push(cwd);
  execFileSync("git", ["-C", cwd, "config", "commit.template", value]);
  return cwd;
}

describe("parity: read-commit-template", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "gw-commit-template-home-")));
    box = realpathSync(mkdtempSync(join(tmpdir(), "gw-commit-template-")));
    dev = await startDevServer({ env: env(), inherit: false });
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
    for (const cwd of repos.splice(0)) rmSync(cwd, { recursive: true, force: true });
    for (const dir of [box, home]) if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("an empty commit.template answers null on both sides", async () => {
    const cwd = repoWithTemplate("");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(rust.ok, rust.error).toBe(true);
    expect(node).toEqual({ ok: true, value: { content: null } });
    expect(rust.value).toEqual(node.value);
  });

  it("a configured template returns identical content", async () => {
    const cwd = repoWithTemplate("");
    const path = join(cwd, ".gitmessage");
    writeFileSync(path, "Subject\n\n# Why:\n# Refs: #\n", "utf-8");
    execFileSync("git", ["-C", cwd, "config", "commit.template", path]);
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node).toEqual({ ok: true, value: { content: "Subject\n\n# Why:\n# Refs: #\n", commentPrefix: "#", cleanup: "strip", verbose: false } });
    expect(rust).toMatchObject({ ok: true, value: node.value });
  });

  it("a template under ~ is read from HOME on both sides", async () => {
    writeFileSync(join(home, ".gitmessage"), "From home\n", "utf-8");
    const cwd = repoWithTemplate("~/.gitmessage");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node).toEqual({ ok: true, value: { content: "From home\n", commentPrefix: "#", cleanup: "strip", verbose: false } });
    expect(rust).toMatchObject({ ok: true, value: node.value });
  });

  it("a directory is refused with the same message", async () => {
    const cwd = repoWithTemplate("");
    const dir = join(cwd, "template-dir");
    mkdirSync(dir);
    execFileSync("git", ["-C", cwd, "config", "commit.template", dir]);
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node.ok).toBe(false);
    expect(rust.ok).toBe(false);
    expect(rust.error).toBe(`Commit template is not a small regular file: ${dir}`);
    expect(node.error).toBe(rust.error);
  });

  it("a template over 64 KiB is refused with the same message", async () => {
    const cwd = repoWithTemplate("");
    const path = join(cwd, "huge.txt");
    writeFileSync(path, "x".repeat(64 * 1024 + 1), "utf-8");
    execFileSync("git", ["-C", cwd, "config", "commit.template", path]);
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node.ok).toBe(false);
    expect(rust.ok).toBe(false);
    expect(rust.error).toBe(`Commit template is not a small regular file: ${path}`);
    expect(node.error).toBe(rust.error);
  });

  it("a missing template is refused on both sides, naming the path", async () => {
    const cwd = repoWithTemplate("");
    const path = join(cwd, "missing.txt");
    execFileSync("git", ["-C", cwd, "config", "commit.template", path]);
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    // The OS error text differs between Rust and Node; the prefix is shared.
    const prefix = `Failed to read commit template ${path}: `;
    expect(rust.ok).toBe(false);
    expect(node.ok).toBe(false);
    expect(rust.error.startsWith(prefix), rust.error).toBe(true);
    expect(node.error.startsWith(prefix), node.error).toBe(true);
  });

  it("a relative template is read from the top of the working tree, from a subfolder too", async () => {
    const cwd = repoWithTemplate(".gitmessage");
    writeFileSync(join(cwd, ".gitmessage"), "Relative\n", "utf-8");
    const sub = join(cwd, "src", "deep");
    mkdirSync(sub, { recursive: true });
    for (const at of [cwd, sub]) {
      const rust = probe(at);
      const node = await nodeReadTemplate(dev, at);
      expect(node).toEqual({ ok: true, value: { content: "Relative\n", commentPrefix: "#", cleanup: "strip", verbose: false } });
      expect(rust).toMatchObject({ ok: true, value: node.value });
    }
  });

  it("a template that is not valid UTF-8 is refused with the same message", async () => {
    const cwd = repoWithTemplate("");
    const path = join(cwd, "latin1.txt");
    writeFileSync(path, Buffer.from([0x52, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x0a])); // "Résumé" in Latin-1
    execFileSync("git", ["-C", cwd, "config", "commit.template", path]);
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(rust.ok).toBe(false);
    expect(node.ok).toBe(false);
    expect(rust.error).toBe(`Failed to read commit template ${path}: stream did not contain valid UTF-8`);
    expect(node.error).toBe(rust.error);
  });

  it("keeps a byte-order mark on both sides", async () => {
    const cwd = repoWithTemplate("");
    const path = join(cwd, "bom.txt");
    writeFileSync(path, "\ufeffWith BOM\n", "utf-8");
    execFileSync("git", ["-C", cwd, "config", "commit.template", path]);
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node).toEqual({ ok: true, value: { content: "\ufeffWith BOM\n", commentPrefix: "#", cleanup: "strip", verbose: false } });
    expect(rust).toMatchObject({ ok: true, value: node.value });
  });

  // POSIX `~user` (passwd lookup; Git for Windows words its errors otherwise).
  /** The current user, or null when it has no passwd entry (some CI containers). */
  const me = (() => {
    try {
      return userInfo();
    } catch {
      return null;
    }
  })();

  it.skipIf(process.platform === "win32" || me === null)("expands ~user to that user's home, not HOME + user, on both sides", async () => {
    // The current user: its home is known, and it is not the test's HOME.
    const cwd = repoWithTemplate(`~${me.username}/gw-no-such-template-${process.pid}`);
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    const prefix = `Failed to read commit template ${join(me.homedir, `gw-no-such-template-${process.pid}`)}: `;
    expect(rust.ok).toBe(false);
    expect(node.ok).toBe(false);
    expect(rust.error.startsWith(prefix), rust.error).toBe(true);
    expect(node.error.startsWith(prefix), node.error).toBe(true);
  });

  it.skipIf(process.platform === "win32")("refuses an unknown ~user identically, as git commit does", async () => {
    const cwd = repoWithTemplate("~gw-no-such-user-xyz/template");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(rust.ok).toBe(false);
    expect(node.ok).toBe(false);
    expect(rust.error).toMatch(/failed to expand user dir/);
    expect(node.error).toBe(rust.error);
  });

  it("refuses a relative cwd with the same message", async () => {
    const rust = probe("relative/repo");
    const node = await nodeReadTemplate(dev, "relative/repo");
    expect(rust.ok).toBe(false);
    expect(rust.error).toBe("cwd must be absolute (got: relative/repo)");
    expect(node.error).toBe(rust.error);
  });

  // POSIX wording (Windows' io errors are worded and numbered otherwise).
  it.skipIf(process.platform === "win32")("refuses a cwd that does not exist on both sides", async () => {
    const missing = join(home, `gw-no-such-repo-${process.pid}`);
    const rust = probe(missing);
    const node = await nodeReadTemplate(dev, missing);
    expect(rust.ok).toBe(false);
    // The rest is the OS error, worded differently by Rust and Node.
    expect(rust.error).toMatch(/^cwd does not resolve: /);
    expect(node.error).toMatch(/^cwd does not resolve: /);
  });

  it("refuses a cwd that is a file with the same message", async () => {
    const cwd = repoWithTemplate("");
    const file = join(cwd, "README.md");
    writeFileSync(file, "x\n", "utf-8");
    const rust = probe(file);
    const node = await nodeReadTemplate(dev, file);
    expect(rust.ok).toBe(false);
    expect(rust.error).toBe("not a directory");
    expect(node.error).toBe(rust.error);
  });

  it("reports a malformed git config as git does, on both sides", async () => {
    // As for `git commit`: a config git cannot read is an error, not "no template".
    const cwd = repoWithTemplate("");
    writeFileSync(join(cwd, ".git", "config"), "[core\n\tbare = false\n", "utf-8");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(rust.ok).toBe(false);
    expect(rust.error).toMatch(/bad config/);
    expect(node.error).toBe(rust.error);
  });

  it.skipIf(process.platform === "win32")("joins a relative template onto the top of the tree without normalizing it, as Rust's Path::join", async () => {
    // The error names the path: both sides must build the same one.
    const cwd = repoWithTemplate("./sub/../missing.txt");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(rust.ok).toBe(false);
    expect(rust.error).toContain("/./sub/../missing.txt");
    // The OS error text differs between Rust and Node; the path is shared.
    expect(node.error.split(": ")[0]).toBe(rust.error.split(": ")[0]);
  });

  it("refuses an empty cwd with Rust's message on both sides", async () => {
    const rust = probe("   ");
    const node = await nodeReadTemplate(dev, "   ");
    expect(rust.ok).toBe(false);
    expect(rust.error).toBe("cwd must not be empty");
    expect(node.error).toBe(rust.error);
  });

  it.skipIf(process.platform === "win32")("joins a relative template onto a bare repository's own directory", async () => {
    const bare = realpathSync(mkdtempSync(join(box, "bare-")));
    repos.push(bare);
    execFileSync("git", ["init", "-q", "--bare", bare]);
    execFileSync("git", ["-C", bare, "config", "commit.template", "missing.txt"]);
    const prefix = `Failed to read commit template ${bare}/missing.txt: `;
    // Opened by itself: the folder that holds it does not open it.
    const opened = { ...env(), GITWAND_DEV_OPEN_REPOS: bare };
    const own = await startDevServer({ env: opened, inherit: false });
    try {
      // From a subfolder of it too: the repository's directory, not the cwd.
      for (const at of [bare, join(bare, "hooks")]) {
        const rust = runProbe("read-commit-template", { cwd: at }, opened, { inherit: false });
        const node = await nodeReadTemplate(own, at);
        expect(rust.error.startsWith(prefix), rust.error).toBe(true);
        expect(node.error.startsWith(prefix), node.error).toBe(true);
      }
    } finally {
      await own.stop();
    }
  });

  it.skipIf(process.platform === "win32")("keeps the spaces of a quoted template path, as git does", async () => {
    const cwd = repoWithTemplate(" spaced.txt");
    writeFileSync(join(cwd, " spaced.txt"), "Spaced\n", "utf-8");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node).toEqual({ ok: true, value: { content: "Spaced\n", commentPrefix: "#", cleanup: "strip", verbose: false } });
    expect(rust).toMatchObject({ ok: true, value: node.value });
  });

  it.skipIf(process.platform === "win32")("reads the template of a repository whose folder name ends with a space", async () => {
    const parent = realpathSync(mkdtempSync(join(box, "space-")));
    repos.push(parent);
    const cwd = join(parent, "proj ");
    mkdirSync(cwd);
    execFileSync("git", ["init", "-q", cwd]);
    execFileSync("git", ["-C", cwd, "config", "commit.template", ".gitmessage"]);
    writeFileSync(join(cwd, ".gitmessage"), "Trailing space\n", "utf-8");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node).toEqual({ ok: true, value: { content: "Trailing space\n", commentPrefix: "#", cleanup: "strip", verbose: false } });
    expect(rust).toMatchObject({ ok: true, value: node.value });
  });

  it("checks an :(optional) relative template at the top of the repository, from a subfolder too", async () => {
    const cwd = repoWithTemplate(":(optional).gitmessage");
    writeFileSync(join(cwd, ".gitmessage"), "Optional\n", "utf-8");
    const sub = join(cwd, "sub");
    mkdirSync(sub);
    for (const at of [cwd, sub]) {
      const rust = probe(at);
      const node = await nodeReadTemplate(dev, at);
      expect(node).toEqual({ ok: true, value: { content: "Optional\n", commentPrefix: "#", cleanup: "strip", verbose: false } });
      expect(rust).toMatchObject({ ok: true, value: node.value });
    }
  });

  /**
   * Git 2.45 or later (`core.commentString`, and its wording for a refused
   * value) for both sides: the probe runs `git` from PATH, the dev-server the
   * one `resolveBin` finds (Homebrew first), which may differ. A git that
   * does not run skips those cases instead of failing the whole file.
   */
  const gitHasCommentString = [...new Set(["git", resolveBin("git")])].every((bin) => {
    let version;
    try {
      version = execFileSync(bin, ["--version"], { encoding: "utf-8" });
    } catch {
      return false;
    }
    const [, major, minor] = /(\d+)\.(\d+)/.exec(version) ?? [];
    return Number(major) > 2 || (Number(major) === 2 && Number(minor) >= 45);
  });

  /** A repo with a `.gitmessage` template and these `git config` pairs. */
  function repoWithCommentConfig(pairs) {
    const cwd = repoWithTemplate(".gitmessage");
    writeFileSync(join(cwd, ".gitmessage"), "Subject\n", "utf-8");
    for (const [key, value] of pairs) execFileSync("git", ["-C", cwd, "config", "--add", key, value]);
    return cwd;
  }

  for (const [label, pairs, prefix, cleanup] of [
    ["core.commentChar", [["core.commentChar", ";"]], ";", "strip"],
    ["a core.commentString of several characters", [["core.commentString", "//"]], "//", "strip"],
    ["the last of the two aliases (commentString set last)", [["core.commentChar", ";"], ["core.commentString", "//"]], "//", "strip"],
    ["the last of the two aliases (commentChar set last)", [["core.commentString", "//"], ["core.commentChar", ";"]], ";", "strip"],
    ["the last of a key set twice", [["core.commentChar", ";"], ["core.commentChar", "%"]], "%", "strip"],
    ["a value with leading spaces, kept", [["core.commentString", "  ;"]], "  ;", "strip"],
    ["auto, as null", [["core.commentChar", "auto"]], null, "strip"],
    ["AUTO, as null too", [["core.commentString", "AUTO"]], null, "strip"],
    ["commit.cleanup=strip", [["core.commentChar", ";"], ["commit.cleanup", "strip"]], ";", "strip"],
    ["commit.cleanup=default, as strip", [["commit.cleanup", "default"]], "#", "strip"],
    ["commit.cleanup=whitespace", [["core.commentChar", ";"], ["commit.cleanup", "whitespace"]], ";", "whitespace"],
    ["commit.cleanup=verbatim", [["commit.cleanup", "verbatim"]], "#", "verbatim"],
    ["commit.cleanup=scissors", [["commit.cleanup", "scissors"]], "#", "scissors"],
    ["the last commit.cleanup set", [["commit.cleanup", "verbatim"], ["commit.cleanup", "strip"]], "#", "strip"],
  ]) {
    // `core.commentString` is git 2.45+: an older git ignores it (both sides do too).
    const needsCommentString = pairs.some(([key]) => key === "core.commentString");
    it.skipIf(needsCommentString && !gitHasCommentString)(`answers the comment prefix and cleanup from ${label} on both sides`, async () => {
      const cwd = repoWithCommentConfig(pairs);
      const rust = probe(cwd);
      const node = await nodeReadTemplate(dev, cwd);
      expect(node).toEqual({ ok: true, value: { content: "Subject\n", commentPrefix: prefix, cleanup, verbose: false } });
      expect(rust.ok, rust.error).toBe(true);
      expect(rust.value).toEqual(node.value);
    });
  }

  it("answers no prefix for a comment character that is not UTF-8 (it starts no line of the template)", async () => {
    const cwd = repoWithCommentConfig([]);
    // One Latin-1 byte (`§`), which git accepts as core.commentChar.
    appendFileSync(join(cwd, ".git", "config"), Buffer.from("[core]\n\tcommentChar = \xa7\n", "latin1"));
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node).toEqual({ ok: true, value: { content: "Subject\n", commentPrefix: null, cleanup: "strip", verbose: false } });
    expect(rust.ok, rust.error).toBe(true);
    expect(rust.value).toEqual(node.value);
  });

  it("refuses auto when every candidate starts a line, as git commit does", async () => {
    const cwd = repoWithCommentConfig([["core.commentChar", "auto"]]);
    writeFileSync(join(cwd, ".gitmessage"), "Subject\n# a\n; b\n@ c\n! d\n$ e\n% f\n^ g\n& h\n| i\n: j\n", "utf-8");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node).toEqual({ ok: false, error: "unable to select a comment character that is not used\nin the current commit message" });
    expect(rust.ok).toBe(false);
    expect(rust.error).toBe(node.error);
  });

  it("reads the comment prefix of the repository from a subfolder too", async () => {
    const cwd = repoWithCommentConfig([["core.commentChar", ";"]]);
    const sub = join(cwd, "src");
    mkdirSync(sub);
    const rust = probe(sub);
    const node = await nodeReadTemplate(dev, sub);
    expect(node).toEqual({ ok: true, value: { content: "Subject\n", commentPrefix: ";", cleanup: "strip", verbose: false } });
    expect(rust.ok, rust.error).toBe(true);
    expect(rust.value).toEqual(node.value);
  });

  for (const [label, values, verbose] of [
    ["true", ["true"], true],
    ["yes", ["yes"], true],
    ["a number above 0", ["2"], true],
    ["0", ["0"], false],
    ["a negative number", ["-1"], false],
    ["false", ["false"], false],
    ["the last value set", ["true", "false"], false],
  ]) {
    it(`reads commit.verbose set to ${label} on both sides`, async () => {
      const cwd = repoWithCommentConfig(values.map((v) => ["commit.verbose", v]));
      const rust = probe(cwd);
      const node = await nodeReadTemplate(dev, cwd);
      expect(node).toEqual({ ok: true, value: { content: "Subject\n", commentPrefix: "#", cleanup: "strip", verbose } });
      expect(rust.ok, rust.error).toBe(true);
      expect(rust.value).toEqual(node.value);
    });
  }

  it("reads a commit.verbose key with no value as true, as git does", async () => {
    const cwd = repoWithCommentConfig([]);
    appendFileSync(join(cwd, ".git", "config"), "[commit]\n\tverbose\n");
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node).toEqual({ ok: true, value: { content: "Subject\n", commentPrefix: "#", cleanup: "strip", verbose: true } });
    expect(rust.value).toEqual(node.value);
  });

  it("refuses a commit.verbose git cannot read with git's message on both sides", async () => {
    const cwd = repoWithCommentConfig([["commit.verbose", "bogus"]]);
    const rust = probe(cwd);
    const node = await nodeReadTemplate(dev, cwd);
    expect(node.ok).toBe(false);
    expect(node.error).toMatch(/bad numeric config value 'bogus' for 'commit.verbose'/);
    expect(rust.ok).toBe(false);
    expect(rust.error).toBe(node.error);
  });

  for (const [label, edit, message] of [
    ["an empty value", (cwd) => execFileSync("git", ["-C", cwd, "config", "core.commentChar", ""]), "core.commentchar must have at least one character"],
    ["a value holding a newline", (cwd) => execFileSync("git", ["-C", cwd, "config", "core.commentString", "a\nb"]), "core.commentstring cannot contain newline"],
    ["a key with no value", (cwd) => appendFileSync(join(cwd, ".git", "config"), "[core]\n\tcommentChar\n"), "missing value for 'core.commentchar'"],
  ]) {
    // Git 2.45+ refuses these values as it reads any config (the template's
    // path already), with a `fatal:` line naming the file. An older git
    // words them otherwise ("should only be one character") and has no
    // `core.commentString`: the case is git 2.45+ only.
    it.skipIf(!gitHasCommentString)(`refuses ${label} with git's message on both sides`, async () => {
      const cwd = repoWithCommentConfig([]);
      edit(cwd);
      const rust = probe(cwd);
      const node = await nodeReadTemplate(dev, cwd);
      expect(node.ok).toBe(false);
      expect(node.error).toContain(message);
      expect(rust.ok).toBe(false);
      expect(rust.error).toBe(node.error);
    });
  }

  for (const [label, edit, message] of [
    ["an unknown commit.cleanup", (cwd) => execFileSync("git", ["-C", cwd, "config", "commit.cleanup", "bogus"]), "Invalid cleanup mode bogus"],
    ["a commit.cleanup in another case (git compares it exactly)", (cwd) => execFileSync("git", ["-C", cwd, "config", "commit.cleanup", "Strip"]), "Invalid cleanup mode Strip"],
    ["a commit.cleanup with no value", (cwd) => appendFileSync(join(cwd, ".git", "config"), "[commit]\n\tcleanup\n"), "missing value for 'commit.cleanup'"],
    // git commit checks every entry it reads, not only the last one.
    ["a commit.cleanup with no value before a valid one", (cwd) => appendFileSync(join(cwd, ".git", "config"), "[commit]\n\tcleanup\n\tcleanup = strip\n"), "missing value for 'commit.cleanup'"],
  ]) {
    it(`refuses ${label} as git commit does, on both sides`, async () => {
      const cwd = repoWithCommentConfig([]);
      edit(cwd);
      const rust = probe(cwd);
      const node = await nodeReadTemplate(dev, cwd);
      expect(node).toEqual({ ok: false, error: message });
      expect(rust.ok).toBe(false);
      expect(rust.error).toBe(message);
    });
  }
});
