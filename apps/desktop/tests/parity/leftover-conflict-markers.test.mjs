/**
 * Parity tests — `leftover_conflict_markers` (Rust) vs
 * `/api/leftover-conflict-markers`: the markers git left in a conflict, looked
 * for in the bytes of the file.
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { mkTempRepo } from "./fixtures.mjs";
import { runProbe } from "./probe.mjs";

const latin1 = (s) => Buffer.from(s, "latin1");
const utf16 = (s) => Buffer.from(`\ufeff${s}`, "utf16le");
const ATTRIBUTES = `*.big conflict-marker-size=10
*.odd conflict-marker-size=no
*.snap -diff
*.u16 working-tree-encoding=UTF-16LE-BOM
`;

describe("parity: leftover-conflict-markers", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);
  afterAll(async () => {
    await dev?.stop();
  });

  /** What both answer: the paths, or `{ error }`. */
  async function check(cwd, paths, server = dev, env = undefined) {
    const rust = runProbe("command-parity", { command: "leftover_conflict_markers", args: { cwd, paths } }, env);
    const res = await server.fetch("/api/leftover-conflict-markers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd, paths }),
    });
    const node = await res.json();
    if (rust.ok) expect(node).toEqual(rust.value);
    else expect(node).toHaveProperty("error");
    expect(res.ok).toBe(rust.ok);
    return rust.ok ? rust.value : { error: rust.error };
  }

  /** `files`: name → its text on a side, as bytes. All in conflict. */
  function conflict(files) {
    const cwd = mkTempRepo("gw-markers-");
    const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf-8" });
    const commit = (side) => {
      for (const [name, bytes] of Object.entries(files)) {
        mkdirSync(dirname(join(cwd, name)), { recursive: true });
        writeFileSync(join(cwd, name), bytes(side));
      }
      git("add", "-A");
      git("commit", "-q", "-m", side);
    };
    writeFileSync(join(cwd, ".gitattributes"), ATTRIBUTES);
    commit("base");
    git("checkout", "-q", "-b", "topic");
    commit("theirs");
    git("checkout", "-q", "-");
    commit("ours");
    git("merge", "topic");
    expect(git("ls-files", "-u").stdout).not.toBe("");
    return cwd;
  }

  const TEXTS = {
    "a.txt": (s) => `${s}\n`,
    "crlf.txt": (s) => `${s}\r\n`,
    "latin1.txt": (s) => latin1(`é ${s}\n`),
    "wide.u16": (s) => utf16(`é ${s}\n`),
    "ten.big": (s) => `${s}\n`,
    "odd.odd": (s) => `${s}\n`,
    "lock.snap": (s) => `${s}\n`,
    "sub/été.txt": (s) => `${s}\n`,
  };
  const names = Object.keys(TEXTS);

  it("finds those git wrote, whatever the encoding, the length and the attributes", async () => {
    const cwd = conflict(TEXTS);
    expect(readFileSync(join(cwd, "ten.big"), "utf-8")).toContain("<<<<<<<<<< ");
    expect(readFileSync(join(cwd, "wide.u16"))[1]).toBe(0xfe);
    expect(await check(cwd, names)).toEqual(names);
    for (const name of names) writeFileSync(join(cwd, name), TEXTS[name]("rebuilt"));
    expect(await check(cwd, names)).toEqual([]);
  });

  it("only lines of a length git uses", async () => {
    const cwd = conflict(TEXTS);
    const none = "<<<<<< 6\n<<<<<<<<< 9\n<<<<<<<<<<<< 12\n>>>>>>>x\n <<<<<<< x\n=======\n";
    writeFileSync(join(cwd, "ten.big"), none);
    writeFileSync(join(cwd, "a.txt"), `${none}<<<<<<<<<< 10\n`);
    expect(await check(cwd, ["ten.big", "a.txt"])).toEqual([]);
    writeFileSync(join(cwd, "a.txt"), "kept\n>>>>>>> topic");
    expect(await check(cwd, ["a.txt"])).toEqual(["a.txt"]);
    for (const n of [7, 8, 10, 11]) {
      writeFileSync(join(cwd, "ten.big"), `kept\n${">".repeat(n)} topic\n`);
      expect(await check(cwd, ["ten.big"]), String(n)).toEqual(["ten.big"]);
    }
  });

  /** `ours` and `theirs`: run in the repository, on the file `f` of the base. */
  function merged(base, ours, theirs) {
    const cwd = mkTempRepo("gw-markers-");
    const git = (...args) => spawnSync("git", args, { cwd, encoding: "utf-8" });
    const commit = (change) => {
      change((name, text) => writeFileSync(join(cwd, name), text), git);
      git("add", "-A");
      git("commit", "-q", "-m", "side");
    };
    commit(base);
    git("checkout", "-q", "-b", "topic");
    commit(theirs);
    git("checkout", "-q", "-");
    commit(ours);
    git("merge", "topic");
    return cwd;
  }
  const LINES = Array.from({ length: 20 }, (_, i) => `line ${i}\n`).join("");

  it("the longer ones of a file renamed on both sides", async () => {
    const rename = (name, side) => (write, git) => {
      git("mv", "f.txt", name);
      write(name, `${LINES}${side}\n`);
    };
    const cwd = merged((write) => write("f.txt", `${LINES}base\n`), rename("ours.txt", "ours"), rename("theirs.txt", "theirs"));
    expect(readFileSync(join(cwd, "ours.txt"), "utf-8")).toMatch(/^<{8} HEAD:ours\.txt$/m);
    expect(await check(cwd, ["ours.txt", "theirs.txt"])).toEqual(["ours.txt", "theirs.txt"]);
  });

  it("those written before their side brought another length", async () => {
    const cwd = merged(
      (write) => write("f.big", "base\n"),
      (write) => write("f.big", "ours\n"),
      (write) => {
        write("f.big", "theirs\n");
        write(".gitattributes", ATTRIBUTES);
      },
    );
    expect(readFileSync(join(cwd, "f.big"), "utf-8")).toMatch(/^<{7} HEAD$/m);
    expect(readFileSync(join(cwd, ".gitattributes"), "utf-8")).toBe(ATTRIBUTES);
    expect(await check(cwd, ["f.big"])).toEqual(["f.big"]);
  });

  it("from a sub-folder: the names are those of git, from the root", async () => {
    const cwd = conflict(TEXTS);
    expect(await check(join(cwd, "sub"), names)).toEqual(names);
  });

  it("from a sub-folder opened alone: an error, not a file without markers", async () => {
    const sub = join(conflict(TEXTS), "sub");
    const env = { GITWAND_DEV_OPEN_REPOS: sub };
    const alone = await startDevServer({ env });
    try {
      expect(await check(sub, ["sub/été.txt"], alone, env)).toEqual({ error: expect.stringContaining("repo-not-opened") });
    } finally {
      await alone.stop();
    }
  });

  it("a binary, an absent file or folder, a folder and a link hold none", async () => {
    const cwd = conflict({ ...TEXTS, "bun.lockb": (s) => Buffer.from([0, 1, 2, s.length, 255, 10, 60]) });
    rmSync(join(cwd, "sub"), { recursive: true });
    rmSync(join(cwd, "a.txt"));
    const link = process.platform !== "win32";
    if (link) symlinkSync("latin1.txt", join(cwd, "a.txt"));
    expect(await check(cwd, ["bun.lockb", "a.txt", "sub/été.txt", "gone.txt"])).toEqual([]);
    mkdirSync(join(cwd, "sub"));
    expect(await check(cwd, ["sub"])).toEqual([]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a file that cannot be read is an error", async () => {
    const cwd = conflict(TEXTS);
    chmodSync(join(cwd, "a.txt"), 0o000);
    expect(await check(cwd, ["a.txt"])).toHaveProperty("error");
  });

  it("nothing outside the repository, nor in .git", async () => {
    const cwd = conflict(TEXTS);
    for (const path of ["../x", ".git/config", ".."]) expect(await check(cwd, [path]), path).toHaveProperty("error");
  });
});
