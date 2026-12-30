/**
 * Parity: `gh_my_prs` and POST /api/gh-my-prs, both driving the same fake `gh`
 * (fixtures/fake-gh.mjs). The only committed coverage of the Rust
 * orchestration, so it compares the answers and the `gh` calls.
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

function widgetsRepo() {
  const repo = mkTempRepo("gw-my-prs-");
  made.push(repo);
  execFileSync("git", ["remote", "add", "origin", "https://github.com/acme/widgets.git"], { cwd: repo });
  return repo;
}

/** Both sides over the same repositories, each recording its own `gh` calls. */
async function both(repos, taskRepos, extra = {}) {
  const root = mkdtempSync(join(tmpdir(), "gw-fake-gh-"));
  made.push(root);
  const gh = join(root, "gh");
  copyFileSync(FAKE_GH, gh);
  chmodSync(gh, 0o755);
  // No token and no real HOME: a real `gh` reached by mistake is signed out.
  const env = (argvFile) =>
    isolatedEnv({
      HOME: root,
      // The harness opens the temporary folder, home-level here: it contains HOME.
      GITWAND_DEV_OPEN_REPOS: [...new Set([...repos, ...taskRepos])].join(delimiter),
      PATH: `${root}${delimiter}${process.env.PATH}`,
      FAKE_GH_ARGV: argvFile,
      ...extra,
    });
  const rustArgv = join(root, "rust.jsonl");
  const nodeArgv = join(root, "node.jsonl");

  const probe = runProbe("gh-my-prs", { repos, taskRepos }, env(rustArgv), { inherit: false });
  expect(probe.error).toBeUndefined();

  // GITWAND_GH_BIN: the dev-server otherwise prefers a Homebrew `gh` to PATH's.
  dev = await startDevServer({ env: { ...env(nodeArgv), GITWAND_GH_BIN: gh }, inherit: false });
  const res = await dev.fetch("/api/gh-my-prs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repos, taskRepos }),
  });
  expect(res.status).toBe(200);

  const calls = (file) =>
    existsSync(file) ? [...new Set(readFileSync(file, "utf8").split("\n").filter(Boolean))].sort() : [];
  return { rust: probe.value, node: await res.json(), rustCalls: calls(rustArgv), nodeCalls: calls(nodeArgv) };
}

/** The `pr list` filters among recorded calls: `--author`, `--search`, `--assignee`. */
const lists = (calls) =>
  calls.map((c) => JSON.parse(c)).filter((a) => a[0] === "pr").map((a) => a[4]).sort();

describe.skipIf(process.platform === "win32")("parity: gh-my-prs", () => {
  it("gives the same answer from the same gh calls", async () => {
    const repo = widgetsRepo();
    const { rust, node, rustCalls, nodeCalls } = await both([repo], [repo]);

    expect(node).toEqual(rust);
    const [row] = rust;
    expect(row.authored[0].branch).toBe("task/fix");
    expect(row.authored[0].checks_rollup).toBe("FAILURE");
    expect(row.reviewRequested).toHaveLength(1);
    expect(row.reviewRequested[0].number).toBe(812);
    expect(row.reviewRequested[0].branch).toBe("feature/colleague");
    expect(row.detailed).toBe(true);
    expect(row.error).toBe(null);

    expect(nodeCalls).toEqual(rustCalls);
    // No assigned hit: that kind is not listed.
    expect(lists(rustCalls)).toEqual(["--author", "--search"]);
  });

  it("reads no list for a kind with no hit", async () => {
    const repo = widgetsRepo();
    const { rust, node, rustCalls, nodeCalls } = await both([repo], [repo], { FAKE_GH_NO_REVIEW: "1" });

    expect(node).toEqual(rust);
    expect(rust[0].detailed).toBe(true);
    expect(nodeCalls).toEqual(rustCalls);
    expect(lists(rustCalls)).toEqual(["--author"]);
  });

  it("keeps the light hits of a repository without a task", async () => {
    const repo = widgetsRepo();
    const { rust, node, rustCalls, nodeCalls } = await both([repo], []);

    expect(node).toEqual(rust);
    expect(rust[0].detailed).toBe(false);
    expect(rust[0].authored).toEqual([]);
    expect(rust[0].reviewRequested[0].branch).toBe("");
    expect(nodeCalls).toEqual(rustCalls);
    expect(lists(rustCalls)).toEqual([]);
  });

  it("applies the lists that succeeded when one fails", async () => {
    const repo = widgetsRepo();
    const { rust, node, rustCalls, nodeCalls } = await both([repo], [repo], { FAKE_GH_FAIL: "list-review" });

    expect(node).toEqual(rust);
    expect(rust[0].detailed).toBe(false);
    expect(rust[0].error).toContain("boom list-review");
    expect(rust[0].authored[0].branch).toBe("task/fix");
    expect(rust[0].reviewRequested[0].branch).toBe("");
    expect(nodeCalls).toEqual(rustCalls);
  });

  it("reports the authored list's error first", async () => {
    const repo = widgetsRepo();
    const { rust, node } = await both([repo], [repo], { FAKE_GH_FAIL: "list-review,list-authored" });

    expect(node).toEqual(rust);
    expect(rust[0].error).toContain("boom list-authored");
  });

  it("keeps the other search's rows and reads no list when a search fails", async () => {
    const repo = widgetsRepo();
    const { rust, node, rustCalls, nodeCalls } = await both([repo], [repo], { FAKE_GH_FAIL: "search-assigned" });

    expect(node).toEqual(rust);
    expect(rust[0].error).toContain("boom search-assigned");
    expect(rust[0].reviewRequested[0].number).toBe(812);
    expect(nodeCalls).toEqual(rustCalls);
    expect(lists(rustCalls)).toEqual([]);
  });

  it("errors only the repository without a GitHub origin", async () => {
    const repo = widgetsRepo();
    const bare = mkTempRepo("gw-my-prs-none-");
    made.push(bare);
    const { rust, node } = await both([bare, repo], []);

    for (const rows of [rust, node]) {
      expect(rows.map((r) => r.repoPath)).toEqual([bare, repo]);
      expect(rows[0].error).not.toBe(null);
      expect(rows[1].error).toBe(null);
    }
  });
});
