/**
 * Parity: `gh_task_prs` and POST /api/gh-task-prs, both driving the same fake
 * `gh` (fixtures/fake-gh.mjs): the answers, and the `gh` calls.
 */
import { afterEach, describe, expect, it } from "vitest";
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { startDevServer } from "./dev-server-runner.mjs";
import { isolatedEnv, runProbe } from "./probe.mjs";
import { mkTempRepo } from "./fixtures.mjs";

const FAKE_GH = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-gh.mjs");

const made = [];
let dev;

afterEach(async () => {
  await dev?.stop();
  dev = undefined;
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function repoOf(origin) {
  const repo = mkTempRepo("gw-task-prs-");
  made.push(repo);
  if (origin) execFileSync("git", ["remote", "add", "origin", origin], { cwd: repo });
  return repo;
}
const widgets = () => repoOf("https://github.com/acme/widgets.git");

/** Both sides, each recording its own `gh` calls; an error is `{ error }`. */
async function both(cwd, branches, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "gw-fake-gh-"));
  made.push(root);
  const gh = join(root, "gh");
  copyFileSync(FAKE_GH, gh);
  chmodSync(gh, 0o755);
  const env = (argvFile) =>
    isolatedEnv({
      HOME: root,
      GITWAND_DEV_OPEN_REPOS: cwd,
      PATH: `${root}${delimiter}${process.env.PATH}`,
      FAKE_GH_ARGV: argvFile,
      ...extra,
    });
  const files = ["rust", "node"].map((side) => join(root, `${side}.jsonl`));
  const probe = runProbe("command-parity", { command: "gh_task_prs", args: { cwd, branches } }, env(files[0]), { inherit: false });
  dev = await startDevServer({ env: { ...env(files[1]), GITWAND_GH_BIN: gh }, inherit: false });
  const res = await dev.fetch("/api/gh-task-prs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ cwd, branches }),
  });
  const node = await res.json();
  const [rustCalls, nodeCalls] = files.map((f) =>
    existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).sort() : [],
  );
  return { rust: probe.error === undefined ? probe.value : { error: probe.error }, node, rustCalls, nodeCalls };
}

const queries = (calls) => calls.map((c) => JSON.parse(c)).filter((a) => a[1] === "graphql");

describe.skipIf(process.platform === "win32")("parity: gh-task-prs", () => {
  it("gives the same rows from the same single query, branches as variables only", async () => {
    const odd = 'x"){evil}';
    const { rust, node, rustCalls, nodeCalls } = await both(widgets(), ["task/none", "task/fix", odd]);
    expect(node).toEqual(rust);
    expect(rust.map((p) => [p.number, p.state, p.head_ref_oid, p.checks_rollup])).toEqual([
      [12, "OPEN", "abc", "FAILURE"],
      [9, "MERGED", "abc", ""],
    ]);
    expect(nodeCalls).toEqual(rustCalls);
    const [argv, ...more] = queries(rustCalls);
    expect(more).toEqual([]);
    expect(argv).toContain(`b2=${odd}`);
    expect(argv.at(-1)).not.toContain("evil");
  });

  it("splits past 50 branches", async () => {
    const branches = [...Array.from({ length: 50 }, (_, i) => `b${i}`), "last"];
    const { rust, node, rustCalls, nodeCalls } = await both(widgets(), branches);
    expect(node).toEqual(rust);
    expect(rust.map((p) => p.number)).toEqual([60]);
    expect(nodeCalls).toEqual(rustCalls);
    expect(queries(rustCalls)).toHaveLength(2);
  });

  it("no branch, no call", async () => {
    const { rust, node, rustCalls, nodeCalls } = await both(widgets(), []);
    expect([rust, node, rustCalls, nodeCalls]).toEqual([[], [], [], []]);
  });

  it.each([
    ["a query that fails", widgets, ["task/fix"], { FAKE_GH_FAIL: "graphql" }, "gh api graphql failed: boom graphql"],
    ["a branch that reads as an option", widgets, ["-x"], {}, "invalid branch name: -x"],
    ["no GitHub origin", () => repoOf(null), ["task/fix"], {}, "No GitHub origin"],
  ])("%s: the same error", async (_name, repo, branches, extra, error) => {
    const { rust, node } = await both(repo(), branches, extra);
    expect(rust).toEqual({ error });
    expect(node).toEqual({ error });
  });
});
