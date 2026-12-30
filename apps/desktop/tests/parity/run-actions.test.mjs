/**
 * Parity: the Actions listing, `run_actions_list` (Rust, through the probe) vs
 * `GET /api/run-actions-list` (`dev-actions.mjs`). Every case of the Rust unit
 * tests is built once in a linked worktree; both backends read the same one.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity` (needs the probe, see README.md).
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { runProbe } from "./probe.mjs";
import { commitFile, mkTempRepo } from "./fixtures.mjs";
import { devLogTail } from "../../dev-actions.mjs";

const posix = process.platform !== "win32";
const FOLDER_LINK = "The .gitwand/actions folder is a link: GitWand does not follow it.";

const git = (cwd, ...args) =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf-8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
  }).trim();

const call = (taskPath) => ({
  command: "run-actions-list",
  args: { taskPath },
  httpPath: `/api/run-actions-list?${new URLSearchParams({ taskPath })}`,
});

describe("parity: run-actions-list", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  const made = [];
  let main;

  /** A fresh linked worktree of the fixture repository. */
  const task = (label) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "gw-parity-actions-wt-")));
    made.push(base);
    const wt = join(base, label);
    git(main, "worktree", "add", "-q", "-b", label, wt);
    return wt;
  };
  const actionsDir = (wt) => {
    const d = join(wt, ".gitwand", "actions");
    mkdirSync(d, { recursive: true });
    return d;
  };
  const list = async (wt) => (await assertParity(dev, call(wt))).node;

  /** Both backends refuse with the same sentence. */
  async function sameError(wt) {
    const r = runProbe("run-actions-list", { taskPath: wt });
    expect(r.ok).toBe(false);
    const res = await dev.fetch(call(wt).httpPath);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe(r.error);
    return body.error;
  }

  beforeAll(async () => {
    main = mkTempRepo("gw-parity-actions-");
    made.push(main);
    commitFile(main, "README.md", "# base\n", "base", 0);
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
    for (const p of made) rmSync(p, { recursive: true, force: true });
  });

  it("no .gitwand folder: an empty list", async () => {
    const out = await list(task("none"));
    expect(out.files).toEqual([]);
    expect(out.truncated).toBe(false);
    expect(out.repoRoot).toBe(realpathSync(main));
  });

  it("valid, CRLF, bad names, 32 KiB edges, invalid UTF-8, a BOM, a subfolder, a .txt", async () => {
    const wt = task("mixed");
    const d = actionsDir(wt);
    writeFileSync(join(d, "a.md"), "hi\n");
    writeFileSync(join(d, "w.md"), "a\r\nb\r\n");
    writeFileSync(join(d, "unicode.md"), "é 日本 \u{1F600}\n");
    writeFileSync(join(d, "bom.md"), "\uFEFFwith a bom\n");
    writeFileSync(join(d, "empty.md"), "");
    for (const n of ["Bad Name.md", ".hidden.md", "a.b.md", "x.MD"]) writeFileSync(join(d, n), "secret");
    writeFileSync(join(d, "fits.md"), Buffer.alloc(32768, "a"));
    writeFileSync(join(d, "big.md"), Buffer.alloc(32769, "a"));
    writeFileSync(join(d, "bin.md"), Buffer.from([0xff, 0xfe, 0x00]));
    writeFileSync(join(d, "note.txt"), "x");
    mkdirSync(join(d, "sub.md"));
    mkdirSync(join(d, "sub"));
    const out = await list(wt);
    const byName = Object.fromEntries(out.files.map((f) => [f.name, f]));
    expect(byName["a.md"]).toMatchObject({ text: "hi\n", size: 3, error: null });
    expect(byName["w.md"].text).toBe("a\r\nb\r\n");
    expect(byName["bom.md"].text.startsWith("\uFEFF")).toBe(true);
    expect(byName["big.md"]).toMatchObject({ error: "tooLarge", size: 32769, text: null });
    expect(byName["bin.md"].error).toBe("notText");
    expect(byName["Bad Name.md"].error).toBe("badName");
    expect(byName["note.txt"]).toBeUndefined();
    expect(byName["sub.md"]).toBeUndefined();
  });

  it.runIf(posix)("a symlinked file is listed, never followed", async () => {
    const wt = task("symfile");
    const d = actionsDir(wt);
    writeFileSync(join(d, "real.md"), "real");
    symlinkSync("/etc/hosts", join(d, "hosts.md"));
    symlinkSync(join(d, "real.md"), join(d, "sib.md"));
    symlinkSync("nowhere", join(d, "dangling.md"));
    const out = await list(wt);
    for (const n of ["hosts.md", "sib.md", "dangling.md"]) {
      expect(out.files.find((f) => f.name === n)).toMatchObject({ error: "symlink", text: null, hash: null, size: 0 });
    }
  });

  it.runIf(posix)("a FIFO is skipped and never blocks", async () => {
    const wt = task("fifo");
    const d = actionsDir(wt);
    execFileSync("mkfifo", [join(d, "pipe.md")]);
    writeFileSync(join(d, "ok.md"), "x");
    const out = await list(wt);
    expect(out.files.map((f) => f.name)).toEqual(["ok.md"]);
  });

  it("names are ordered bytewise", async () => {
    const wt = task("order");
    const d = actionsDir(wt);
    for (const n of ["b.md", "A1.md", "a.md", "_x.md", "1.md", "z.md"]) writeFileSync(join(d, n), "x");
    const out = await list(wt);
    expect(out.files.map((f) => f.name)).toEqual(["1.md", "A1.md", "_x.md", "a.md", "b.md", "z.md"]);
  });

  it("51 files: 50 listed, truncated, the 51st never read", async () => {
    const wt = task("many");
    const d = actionsDir(wt);
    for (let i = 0; i < 50; i++) writeFileSync(join(d, `f${String(i).padStart(2, "0")}.md`), "x");
    writeFileSync(join(d, "zz.md"), Buffer.alloc(32769, "a"));
    const out = await list(wt);
    expect(out.files).toHaveLength(50);
    expect(out.truncated).toBe(true);
    expect(out.files.some((f) => f.name === "zz.md")).toBe(false);
  });

  it("exactly 50 files are not truncated", async () => {
    const wt = task("fifty");
    const d = actionsDir(wt);
    for (let i = 0; i < 50; i++) writeFileSync(join(d, `f${String(i).padStart(2, "0")}.md`), "x");
    const out = await list(wt);
    expect(out.files).toHaveLength(50);
    expect(out.truncated).toBe(false);
  });

  it("the main checkout is refused with the same sentence", async () => {
    const msg = await sameError(main);
    expect(msg).toContain("not in the main checkout");
  });

  it("a path that is not a worktree is refused with the same sentence", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "gw-parity-actions-plain-")));
    made.push(dir);
    await sameError(dir);
  });

  it.runIf(posix)("a symlinked actions folder, inside or outside the worktree, is the folder-link error", async () => {
    const wt = task("symdir");
    mkdirSync(join(wt, "docs"));
    writeFileSync(join(wt, "docs", "x.md"), "x");
    mkdirSync(join(wt, ".gitwand"));
    symlinkSync("../docs", join(wt, ".gitwand", "actions"));
    expect(await sameError(wt)).toBe(FOLDER_LINK);
    unlinkSync(join(wt, ".gitwand", "actions"));
    symlinkSync("/etc", join(wt, ".gitwand", "actions"));
    expect(await sameError(wt)).toBe(FOLDER_LINK);
  });

  it.runIf(posix)("a symlinked .gitwand folder is the folder-link error", async () => {
    const wt = task("symgw");
    mkdirSync(join(wt, "elsewhere", "actions"), { recursive: true });
    symlinkSync("elsewhere", join(wt, ".gitwand"));
    expect(await sameError(wt)).toBe(FOLDER_LINK);
  });

  it("an actions path that is a file is an error", async () => {
    const wt = task("actfile");
    mkdirSync(join(wt, ".gitwand"));
    writeFileSync(join(wt, ".gitwand", "actions"), "x");
    expect(await sameError(wt)).toBe("The .gitwand/actions path is not a folder.");
  });

  it("a .gitwand path that is a file names .gitwand", async () => {
    const wt = task("gwfile");
    writeFileSync(join(wt, ".gitwand"), "x");
    expect(await sameError(wt)).toBe("The .gitwand path is not a folder.");
  });
});

describe("parity: run-bots-list", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  const made = [];
  let main;
  const callBots = (taskPath) => ({
    command: "run-bots-list",
    args: { taskPath },
    httpPath: `/api/run-bots-list?${new URLSearchParams({ taskPath })}`,
  });
  const task = (label) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "gw-parity-bots-wt-")));
    made.push(base);
    const wt = join(base, label);
    git(main, "worktree", "add", "-q", "-b", label, wt);
    return wt;
  };
  const botsDir = (wt) => {
    const d = join(wt, ".gitwand", "bots");
    mkdirSync(d, { recursive: true });
    return d;
  };
  const list = async (wt) => (await assertParity(dev, callBots(wt))).node;
  async function sameError(wt) {
    const r = runProbe("run-bots-list", { taskPath: wt });
    expect(r.ok).toBe(false);
    const res = await dev.fetch(callBots(wt).httpPath);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toBe(r.error);
    return body.error;
  }

  beforeAll(async () => {
    main = mkTempRepo("gw-parity-bots-");
    made.push(main);
    commitFile(main, "README.md", "# base\n", "base", 0);
    dev = await startDevServer();
  }, 15_000);
  afterAll(async () => {
    await dev?.stop();
    for (const p of made) rmSync(p, { recursive: true, force: true });
  });

  it("valid, CRLF, bad name, 32 KiB edges, invalid UTF-8, a subfolder, a .txt", async () => {
    const wt = task("mixed");
    const d = botsDir(wt);
    writeFileSync(join(d, "a.md"), "hi\n");
    writeFileSync(join(d, "w.md"), "a\r\nb\r\n");
    writeFileSync(join(d, "Bad Name.md"), "secret");
    writeFileSync(join(d, "fits.md"), Buffer.alloc(32768, "a"));
    writeFileSync(join(d, "big.md"), Buffer.alloc(32769, "a"));
    writeFileSync(join(d, "bin.md"), Buffer.from([0xff, 0xfe, 0x00]));
    writeFileSync(join(d, "note.txt"), "x");
    mkdirSync(join(d, "sub.md"));
    const out = await list(wt);
    const byName = Object.fromEntries(out.files.map((f) => [f.name, f]));
    expect(byName["a.md"]).toMatchObject({ text: "hi\n", size: 3, error: null });
    expect(byName["w.md"].text).toBe("a\r\nb\r\n");
    expect(byName["big.md"]).toMatchObject({ error: "tooLarge", size: 32769 });
    expect(byName["bin.md"].error).toBe("notText");
    expect(byName["Bad Name.md"].error).toBe("badName");
    expect(byName["note.txt"]).toBeUndefined();
    expect(byName["sub.md"]).toBeUndefined();
  });

  it.runIf(posix)("a symlinked file is listed, never followed", async () => {
    const wt = task("symfile");
    const d = botsDir(wt);
    symlinkSync("/etc/hosts", join(d, "hosts.md"));
    const out = await list(wt);
    expect(out.files[0]).toMatchObject({ name: "hosts.md", error: "symlink", text: null, size: 0 });
  });

  it("51 files: 50 listed, truncated", async () => {
    const wt = task("many");
    const d = botsDir(wt);
    for (let i = 0; i < 50; i++) writeFileSync(join(d, `f${String(i).padStart(2, "0")}.md`), "x");
    writeFileSync(join(d, "zz.md"), "x");
    const out = await list(wt);
    expect(out.files).toHaveLength(50);
    expect(out.truncated).toBe(true);
  });

  it("the main checkout is refused with the run sentence", async () => {
    expect(await sameError(main)).toBe("Background runs work in a task's own worktree, not in the main checkout.");
  });

  it.runIf(posix)("a symlinked bots folder is the bots folder-link error", async () => {
    const wt = task("symdir");
    mkdirSync(join(wt, "docs"));
    mkdirSync(join(wt, ".gitwand"));
    symlinkSync("../docs", join(wt, ".gitwand", "bots"));
    expect(await sameError(wt)).toBe("The .gitwand/bots folder is a link: GitWand does not follow it.");
  });

  it("a bots path that is a file names .gitwand/bots", async () => {
    const wt = task("botsfile");
    mkdirSync(join(wt, ".gitwand"));
    writeFileSync(join(wt, ".gitwand", "bots"), "x");
    expect(await sameError(wt)).toBe("The .gitwand/bots path is not a folder.");
  });

  it.runIf(posix)("a symlinked .gitwand folder is the bots folder-link error", async () => {
    const wt = task("symgw");
    mkdirSync(join(wt, "elsewhere", "bots"), { recursive: true });
    symlinkSync("elsewhere", join(wt, ".gitwand"));
    expect(await sameError(wt)).toBe("The .gitwand/bots folder is a link: GitWand does not follow it.");
  });

  it("a .gitwand path that is a file names .gitwand", async () => {
    const wt = task("gwfile");
    writeFileSync(join(wt, ".gitwand"), "x");
    expect(await sameError(wt)).toBe("The .gitwand path is not a folder.");
  });
});

describe("parity: job-log-tail-cut", () => {
  const long = Array.from({ length: 40 }, (_, i) => `line ${i} of the log`).join("\n") + "\n";
  const cases = {
    short: { text: "a\nb\n", cap: 100 },
    "exactly the cap": { text: "abcd", cap: 4 },
    long: { text: long, cap: 100 },
    "cut on a line start": { text: "aa\nbbb\ncc\n", cap: 7 },
    "cut inside a multi-byte char, no newline": { text: "é".repeat(10), cap: 5 },
    "cut inside a multi-byte char, then a newline": { text: "日本語のログ\n日本語\n", cap: 14 },
    "no newline in the tail": { text: "x".repeat(50), cap: 10 },
    "only a trailing newline": { text: "abcdefgh\n", cap: 4 },
    crlf: { text: "one\r\ntwo\r\nthree\r\nfour\r\n", cap: 14 },
    "a BOM": { text: "\uFEFFhello\n", cap: 100 },
  };
  for (const [name, { text, cap }] of Object.entries(cases)) {
    it(name, () => {
      const r = runProbe("job-log-tail-cut", { text, cap });
      expect(r.ok).toBe(true);
      expect(devLogTail(Buffer.from(text, "utf-8"), cap)).toEqual(r.value);
    });
  }
});

describe("dev route: /api/gh-job-log-tail", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  // An opened folder, so that the answer is the route's and not the gate's.
  const cwd = encodeURIComponent(realpathSync(tmpdir()));
  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);
  afterAll(async () => {
    await dev?.stop();
  });

  it("refuses a cross-origin request, before looking at the parameters", async () => {
    const res = await dev.fetch("/api/gh-job-log-tail?cwd=%2Ftmp&jobId=1", {
      headers: { origin: "http://evil.example", "sec-fetch-site": "cross-site" },
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("Cross-origin request refused");
  });

  it("a same-origin request with no job id gets past the guard to the 400", async () => {
    const res = await dev.fetch(`/api/gh-job-log-tail?cwd=${cwd}`);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Missing cwd or jobId");
  });

  it("refuses an invalid job id with the Rust sentence", async () => {
    const res = await dev.fetch(`/api/gh-job-log-tail?cwd=${cwd}&jobId=0`);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("Invalid job id.");
  });
});

describe("parity: run-bot-create", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;
  const made = [];
  let main;
  const TEXT = "---\nname: Réparer\non: ci-failed\naction: fix-ci\n---\n";
  const task = (label) => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "gw-parity-botnew-wt-")));
    made.push(base);
    const wt = join(base, label);
    git(main, "worktree", "add", "-q", "-b", label, wt);
    return wt;
  };
  const viaNode = async (taskPath, name, text) => {
    const res = await dev.fetch("/api/run-bot-create", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ taskPath, name, text }),
    });
    const body = await res.json();
    return res.ok ? { ok: true, value: body } : { ok: false, error: body.error };
  };
  const viaRust = (taskPath, name, text) => {
    const r = runProbe("run-bot-create", { taskPath, name, text });
    return r.ok ? { ok: true, value: r.value } : { ok: false, error: r.error };
  };
  /** The same call on two worktrees set up alike, one per backend. */
  async function both(label, name, text, prepare = () => {}) {
    const [a, b] = [task(`${label}-rust`), task(`${label}-node`)];
    prepare(a);
    prepare(b);
    const rust = viaRust(a, name, text);
    expect(await viaNode(b, name, text)).toEqual(rust);
    return { result: rust, trees: [a, b] };
  }

  beforeAll(async () => {
    main = mkTempRepo("gw-parity-botnew-");
    made.push(main);
    commitFile(main, "README.md", "# base\n", "base", 0);
    dev = await startDevServer();
  }, 15_000);
  afterAll(async () => {
    await dev?.stop();
    for (const p of made) rmSync(p, { recursive: true, force: true });
  });

  it("makes the folders and the file, byte for byte", async () => {
    const { result, trees } = await both("new", "fix-ci.md", TEXT);
    expect(result).toEqual({ ok: true, value: true });
    for (const wt of trees) expect(readFileSync(join(wt, ".gitwand/bots/fix-ci.md"), "utf-8")).toBe(TEXT);
  });

  it("answers false and leaves an existing file as it is", async () => {
    const { result, trees } = await both("exists", "fix-ci.md", TEXT, (wt) => {
      mkdirSync(join(wt, ".gitwand/bots"), { recursive: true });
      writeFileSync(join(wt, ".gitwand/bots/fix-ci.md"), "mine");
    });
    expect(result).toEqual({ ok: true, value: false });
    for (const wt of trees) expect(readFileSync(join(wt, ".gitwand/bots/fix-ci.md"), "utf-8")).toBe("mine");
  });

  it("refuses a bad name and a text over 32 KiB, and makes no folder", async () => {
    for (const [i, [name, text]] of [["../x.md", "x"], ["a b.md", "x"], ["big.md", "a".repeat(32769)]].entries()) {
      const { result, trees } = await both(`bad${i}`, name, text);
      expect(result.ok).toBe(false);
      for (const wt of trees) expect(existsSync(join(wt, ".gitwand"))).toBe(false);
    }
  });

  it("refuses the main checkout", async () => {
    const rust = viaRust(main, "x.md", TEXT);
    expect(rust.ok).toBe(false);
    expect(await viaNode(main, "x.md", TEXT)).toEqual(rust);
    expect(existsSync(join(main, ".gitwand"))).toBe(false);
  });

  it.runIf(posix)("never writes through a linked folder or a dangling link", async () => {
    const folder = await both("linkdir", "x.md", TEXT, (wt) => {
      mkdirSync(join(wt, "docs"));
      mkdirSync(join(wt, ".gitwand"));
      symlinkSync("../docs", join(wt, ".gitwand/bots"));
    });
    expect(folder.result.ok).toBe(false);
    const dangling = await both("linkfile", "x.md", TEXT, (wt) => {
      mkdirSync(join(wt, "docs"));
      mkdirSync(join(wt, ".gitwand/bots"), { recursive: true });
      symlinkSync("../../docs/target.md", join(wt, ".gitwand/bots/x.md"));
    });
    expect(dangling.result).toEqual({ ok: true, value: false });
    for (const wt of [...folder.trees, ...dangling.trees]) expect(readdirSync(join(wt, "docs"))).toEqual([]);
  });
});
