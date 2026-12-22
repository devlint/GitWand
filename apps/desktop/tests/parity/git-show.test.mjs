/**
 * Parity tests: `git_show` (Rust) vs `/api/git-show` (Node dev-server).
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity`
 *
 * Prerequisite: the Rust probe must be built at least once
 *   cargo build --example parity-probe
 * (see README.md in this folder).
 *
 * `git show` parses a multi-file diff, so it is where a hunk line that looks
 * like a file header hurts most: a removed `-- x` is the diff line `--- x`,
 * an added `++x` is `+++x`. Both parsers used to drop them as `---`/`+++`
 * headers; the next file's real headers must still parse.
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { commitFile, mkTempRepo } from "./fixtures.mjs";

/** No line-ending conversion, whatever the user's or system config (Git for Windows sets `core.autocrlf`). */
function noEolConversion(cwd) {
  mkdirSync(join(cwd, ".git", "info"), { recursive: true });
  writeFileSync(join(cwd, ".git", "info", "attributes"), "* -text\n");
}

describe("parity: git-show", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  it("a multi-file commit keeps hunk lines starting with -- or ++, and every file header", async () => {
    const cwd = mkTempRepo("gw-parity-show-dashdash-");
    commitFile(cwd, "a.txt", "a\n", "a", 0);
    commitFile(cwd, "q.sql", "SELECT 1;\n-- old comment\nSELECT 2;\n--- x\nSELECT 3;\n", "q", 1);
    commitFile(cwd, "z.txt", "one\ntwo\n", "z", 2);
    writeFileSync(join(cwd, "a.txt"), "a\n--- not a header\n");
    writeFileSync(join(cwd, "q.sql"), "SELECT 1;\n++x\nSELECT 2;\n+++ y\nSELECT 3;\n");
    writeFileSync(join(cwd, "z.txt"), "one\n++ two\n");
    writeFileSync(join(cwd, "new.sql"), "-- created\n++ too\n");
    execFileSync("git", ["-C", cwd, "add", "-A"]);
    execFileSync("git", ["-C", cwd, "commit", "-q", "-m", "edit"]);

    const { rust, node } = await assertParity(dev, {
      command: "git-show",
      args: { cwd, hash: "HEAD" },
      httpPath: `/api/git-show?cwd=${encodeURIComponent(cwd)}&hash=HEAD`,
    });

    for (const side of [rust, node]) {
      const byPath = Object.fromEntries(side.map((d) => [d.path, d]));
      expect(Object.keys(byPath).sort()).toEqual(["a.txt", "new.sql", "q.sql", "z.txt"]);
      const shape = (p) => byPath[p].hunks.flatMap((h) => h.lines.map((l) => [l.type, l.content]));
      expect(shape("a.txt")).toEqual([["context", "a"], ["add", "--- not a header"]]);
      expect(shape("q.sql")).toEqual([
        ["context", "SELECT 1;"],
        ["delete", "-- old comment"],
        ["add", "++x"],
        ["context", "SELECT 2;"],
        ["delete", "--- x"],
        ["add", "+++ y"],
        ["context", "SELECT 3;"],
      ]);
      expect(shape("z.txt")).toEqual([["context", "one"], ["delete", "two"], ["add", "++ two"]]);
      expect(byPath["new.sql"].status).toBe("added");
      expect(shape("new.sql")).toEqual([["add", "-- created"], ["add", "++ too"]]);
    }
  });

  // `Binary files … differ` sets `binary: true` on that file only.
  it("flags a binary file, and only it", async () => {
    const cwd = mkTempRepo("gw-parity-show-binary-");
    commitFile(cwd, "t.txt", "t\n", "t", 0);
    writeFileSync(join(cwd, "bin.dat"), Buffer.from([0, 1, 2, 3, 0, 255]));
    writeFileSync(join(cwd, "t.txt"), "t2\n");
    execFileSync("git", ["-C", cwd, "add", "-A"]);
    execFileSync("git", ["-C", cwd, "commit", "-q", "-m", "bin"]);

    const { rust, node } = await assertParity(dev, {
      command: "git-show",
      args: { cwd, hash: "HEAD" },
      httpPath: `/api/git-show?cwd=${encodeURIComponent(cwd)}&hash=HEAD`,
    });
    for (const side of [rust, node]) {
      expect(side.filter((d) => d.binary === true).map((d) => d.path)).toEqual(["bin.dat"]);
      expect(side.find((d) => d.path === "t.txt").binary).toBeUndefined();
    }
  });

  // Both backends split git's output like Rust's `str::lines()`: a CRLF
  // file's lines lose their `\r`, on both sides, and are flagged `cr`.
  it("a CRLF file parses like Rust's lines()", async () => {
    const cwd = mkTempRepo("gw-parity-show-crlf-");
    noEolConversion(cwd);
    commitFile(cwd, "w.txt", "a\r\nb\r\n", "w", 0);
    writeFileSync(join(cwd, "w.txt"), "a\r\nB\r\n");
    execFileSync("git", ["-C", cwd, "commit", "-q", "-am", "edit"]);

    const { rust, node } = await assertParity(dev, {
      command: "git-show",
      args: { cwd, hash: "HEAD" },
      httpPath: `/api/git-show?cwd=${encodeURIComponent(cwd)}&hash=HEAD`,
    });
    for (const side of [rust, node]) {
      expect(side[0].hunks[0].lines.map((l) => [l.type, l.content, l.cr])).toEqual([
        ["context", "a", true],
        ["delete", "b", true],
        ["add", "B", true],
      ]);
    }
  });

  // A file section is parsed again once joined: its last line has no `\n`, and
  // Rust's `lines()` keeps the `\r` of an unterminated line (content `x\r\r`).
  it("the last line of a file section keeps a second \\r, like Rust", async () => {
    const cwd = mkTempRepo("gw-parity-show-crcr-");
    noEolConversion(cwd);
    commitFile(cwd, "README.md", "# r\n", "base", 0);
    writeFileSync(join(cwd, "a.txt"), "x\r\r\n");
    writeFileSync(join(cwd, "b.txt"), "y\n");
    // No user or system config: a global gpgsign or hooksPath cannot reach the commit.
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
    execFileSync("git", ["-C", cwd, "add", "a.txt", "b.txt"], { env });
    execFileSync("git", ["-C", cwd, "commit", "-q", "-m", "two"], { env });

    const { rust, node } = await assertParity(dev, {
      command: "git-show",
      args: { cwd, hash: "HEAD" },
      httpPath: `/api/git-show?cwd=${encodeURIComponent(cwd)}&hash=HEAD`,
    });
    for (const side of [rust, node]) {
      expect(side.find((d) => d.path === "a.txt").hunks[0].lines.map((l) => l.content)).toEqual(["x\r"]);
    }
  });

  // `diff.suppressBlankEmpty=true` prints a blank context line as "": inside
  // a hunk (counts left on both sides) it is a context line.
  it("counts a suppressed blank context line, and the next file still parses", async () => {
    const cwd = mkTempRepo("gw-parity-show-blank-");
    execFileSync("git", ["-C", cwd, "config", "diff.suppressBlankEmpty", "true"]);
    commitFile(cwd, "f.txt", "a\n\nb\n", "f", 0);
    commitFile(cwd, "g.txt", "x\n", "g", 1);
    writeFileSync(join(cwd, "f.txt"), "a\n\nB\n");
    writeFileSync(join(cwd, "g.txt"), "y\n");
    execFileSync("git", ["-C", cwd, "commit", "-q", "-am", "edit"]);

    const { rust, node } = await assertParity(dev, {
      command: "git-show",
      args: { cwd, hash: "HEAD" },
      httpPath: `/api/git-show?cwd=${encodeURIComponent(cwd)}&hash=HEAD`,
    });
    for (const side of [rust, node]) {
      expect(side.map((d) => d.path)).toEqual(["f.txt", "g.txt"]);
      expect(side[0].hunks[0].lines.map((l) => [l.type, l.content, l.oldLineNo, l.newLineNo])).toEqual([
        ["context", "a", 1, 1],
        ["context", "", 2, 2],
        ["delete", "b", 3, null],
        ["add", "B", null, 3],
      ]);
      expect(side[1].hunks[0].lines.map((l) => [l.type, l.content])).toEqual([["delete", "x"], ["add", "y"]]);
    }
  });

  // Repo config that changes how git prints a patch (no or other prefixes,
  // forced colour, an external diff tool, quoted names, signatures) changes
  // neither backend's result: both pin it away (git/cmd.rs `PATCH_CONFIG`).
  it("ignores the user's patch config", async () => {
    const cwd = mkTempRepo("gw-parity-show-hostile-");
    commitFile(cwd, "é t.txt", "1\n", "a", 0);
    commitFile(cwd, "plain.txt", "a\n", "b", 1);
    writeFileSync(join(cwd, "é t.txt"), "2\n");
    writeFileSync(join(cwd, "plain.txt"), "b\n");
    execFileSync("git", ["-C", cwd, "commit", "-q", "-am", "edit"]);
    const show = () =>
      assertParity(dev, {
        command: "git-show",
        args: { cwd, hash: "HEAD" },
        httpPath: `/api/git-show?cwd=${encodeURIComponent(cwd)}&hash=HEAD`,
      });
    const clean = await show();
    for (const [k, v] of [
      ["diff.noprefix", "true"],
      ["diff.mnemonicPrefix", "true"],
      ["diff.srcPrefix", "SRC/"],
      ["diff.dstPrefix", "DST/"],
      ["color.ui", "always"],
      ["core.quotePath", "true"],
      ["diff.external", "echo EXTERNAL"],
      ["log.showSignature", "true"],
    ]) {
      execFileSync("git", ["-C", cwd, "config", k, v]);
    }
    const hostile = await show();
    expect(hostile.rust).toEqual(clean.rust);
    expect(clean.rust.map((d) => d.path)).toEqual(["plain.txt", "é t.txt"]);
  });

  // A name holding ` b/` and names git C-quotes (`"`, `\\`, a tab, non-ASCII
  // with the default core.quotePath=true) come out exactly as git stores them.
  it.skipIf(process.platform === "win32")("names files with ` b/`, quotes, escapes and non-ASCII exactly", async () => {
    const cwd = mkTempRepo("gw-parity-show-names-");
    const names = ["plan b/f.txt", 'we"ird.txt', "ta\tb.txt", "back\\slash.txt", "é.txt"];
    names.forEach((n, i) => commitFile(cwd, n, "1\n", n, i));
    for (const n of names.slice(0, 4)) writeFileSync(join(cwd, n), "2\n");
    mkdirSync(join(cwd, "è b"));
    execFileSync("git", ["-C", cwd, "mv", "é.txt", "è b/é.txt"]);
    execFileSync("git", ["-C", cwd, "commit", "-q", "-am", "edit"]);

    const { rust, node } = await assertParity(dev, {
      command: "git-show",
      args: { cwd, hash: "HEAD" },
      httpPath: `/api/git-show?cwd=${encodeURIComponent(cwd)}&hash=HEAD`,
    });
    for (const side of [rust, node]) {
      expect(side.map((d) => [d.path, d.oldPath ?? null]).sort()).toEqual(
        [
          ["back\\slash.txt", null],
          ["plan b/f.txt", null],
          ["ta\tb.txt", null],
          ["we\"ird.txt", null],
          ["è b/é.txt", "é.txt"],
        ].sort(),
      );
    }
  });
});
