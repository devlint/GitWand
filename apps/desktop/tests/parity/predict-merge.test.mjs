/**
 * Parity tests — `predict_merge` (Rust, `commands/merge_prediction.rs`) vs
 * `/api/predict-merge` (`dev-merge-prediction.mjs`). The scenarios are those of the Rust
 * unit tests; the conflicted list is also compared with a real `git merge`.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity predict-merge`
 * (needs `cargo build --example parity-probe` first, see README.md).
 */
import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { runProbe } from "./probe.mjs";
import { mkTempRepo } from "./fixtures.mjs";

const CONFIG_FREE = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" };
function git(cwd, ...args) {
  const r = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf-8", env: CONFIG_FREE });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

describe("parity: predict-merge", () => {
  let dev;
  const made = [];

  beforeAll(async () => {
    dev = await startDevServer();
  });
  afterAll(async () => {
    await dev?.stop();
    for (const cwd of made) rmSync(cwd, { recursive: true, force: true });
  });

  /** `base` committed on `main`, then `task` and `main` each change it. */
  function diverged(base, task, main) {
    const cwd = mkTempRepo("gw-parity-predict-");
    made.push(cwd);
    const write = (name, content) => {
      mkdirSync(dirname(join(cwd, name)), { recursive: true });
      writeFileSync(join(cwd, name), content);
    };
    const tools = {
      cwd,
      write,
      rm: (n) => unlinkSync(join(cwd, n)),
      git: (...a) => git(cwd, ...a),
      link: (to, n) => symlinkSync(to, join(cwd, n)),
    };
    const commit = (msg) => {
      git(cwd, "add", "-A");
      git(cwd, "commit", "-q", "--allow-empty", "-m", msg);
    };
    base(tools);
    commit("base");
    git(cwd, "checkout", "-q", "-b", "task");
    task(tools);
    commit("task");
    git(cwd, "checkout", "-q", "main");
    main(tools);
    commit("main");
    return { ...tools, ours: git(cwd, "rev-parse", "task"), theirs: git(cwd, "rev-parse", "main") };
  }
  const oneLine = (name) =>
    diverged((r) => r.write(name, "a\nb\nc\n"), (r) => r.write(name, "a\nT\nc\n"), (r) => r.write(name, "a\nM\nc\n"));

  const call = ({ cwd, ours, theirs }) => ({
    command: "predict-merge",
    args: { cwd, ours, theirs },
    httpPath: `/api/predict-merge?${new URLSearchParams({ cwd, ours, theirs })}`,
  });
  const kinds = async (r) => {
    const { node } = await assertParity(dev, call(r));
    expect(node.state).toBe("ok");
    return node.files.map((f) => [f.path, f.kind]);
  };
  async function refused(r) {
    const rust = runProbe("predict-merge", call(r).args);
    const res = await dev.fetch(call(r).httpPath);
    const { error } = await res.json();
    expect(rust.ok).toBe(false);
    expect(error).toBe(rust.error);
    return error;
  }

  it("names every conflicted file a real merge leaves, with its kind", async () => {
    const r = diverged(
      (r) => {
        r.write("text", "a\nb\nc\nd\ne\n");
        r.write("moved", "1\n2\n3\n4\n5\n6\n7\n");
        r.write("gone", "k\n");
        r.write("é b", "x\n");
        r.write("bin", Buffer.from([0, 1]));
        r.write("latin", Buffer.from([0x62, 0x0a]));
        r.link("a", "ln");
      },
      (r) => {
        r.write("text", "a\nT\nc\nd\ne\n");
        r.git("mv", "moved", "moved2");
        r.write("moved2", "1\n2\n3\nT\n5\n6\n7\n");
        r.write("gone", "k2\n");
        r.write("é b", "t\n");
        r.write("both", "t\r\n");
        r.write("bin", Buffer.from([0, 2]));
        r.write("latin", Buffer.from([0xe9, 0x0a]));
        r.rm("ln");
        r.link("b", "ln");
      },
      (r) => {
        r.write("text", "a\nM\nc\nd\ne\n");
        r.write("moved", "1\n2\n3\nM\n5\n6\n7\n");
        r.rm("gone");
        r.write("é b", "m\n");
        r.write("both", "\ufeffm\n");
        r.write("bin", Buffer.from([0, 3]));
        r.write("latin", Buffer.from([0xe8, 0x0a]));
        r.rm("ln");
        r.link("c", "ln");
      },
    );
    const got = await kinds(r);
    expect(got).toEqual([
      ["bin", "whole"], ["both", "text"], ["gone", "whole"], ["latin", "whole"],
      ["ln", "whole"], ["moved2", "text"], ["text", "text"], ["é b", "text"],
    ]);
    r.git("checkout", "-q", "task");
    spawnSync("git", ["-C", r.cwd, "merge", "main"], { env: CONFIG_FREE });
    const real = r.git("diff", "--name-only", "--diff-filter=U", "-z").split("\0").filter(Boolean);
    expect(got.map(([p]) => p)).toEqual(real);
  });

  it("a file that meets a folder keeps its name", async () => {
    const r = diverged((r) => r.write("x", "x\n"), (r) => r.write("df", "f\n"), (r) => r.write("df/in", "d\n"));
    expect(await kinds(r)).toEqual([["df", "whole"]]);
  });

  it("a clean merge has no file, a file too large no content", async () => {
    expect(await kinds(diverged(() => {}, (r) => r.write("t", "t\n"), (r) => r.write("m", "m\n")))).toEqual([]);
    const big = (l) => `${l}\n${"0123456789\n".repeat(110_000)}`;
    const r = diverged((r) => r.write("big", big("b")), (r) => r.write("big", big("t")), (r) => r.write("big", big("m")));
    expect(await kinds(r)).toEqual([["big", "too-large"]]);
  });

  it("refuses what is not a full commit id, and unrelated histories", async () => {
    const r = oneLine("f");
    for (const ours of ["", "HEAD", "--output=x", r.ours.slice(0, 12)]) {
      expect(await refused({ ...r, ours })).toBe("invalid commit id");
    }
    r.git("checkout", "-q", "--orphan", "alone");
    r.git("commit", "-q", "-m", "alone");
    expect(await refused({ ...r, ours: r.git("rev-parse", "alone") })).toContain("unrelated histories");
  });

  it("never starts a merge driver, and leaves the repository as it was", async () => {
    const r = oneLine("f");
    const state = () => [r.git("count-objects", "-v"), r.git("status", "--porcelain"), r.git("for-each-ref")];
    const before = state();
    expect(await kinds(r)).toEqual([["f", "text"]]);
    expect(state()).toEqual(before);
    const ran = join(r.cwd, "ran");
    writeFileSync(join(r.cwd, ".git/info/attributes"), "* merge=mine\n");
    r.git("config", "merge.mine.driver", `touch '${ran}'; false`);
    const { node } = await assertParity(dev, call(r));
    expect(node).toEqual({ state: "merge-driver", files: [] });
    expect(existsSync(ran)).toBe(false);
  });
});
