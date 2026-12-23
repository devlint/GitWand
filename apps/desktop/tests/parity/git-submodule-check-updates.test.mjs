/**
 * `/api/git-submodule-check-updates`: the branch it fetches comes from
 * `.gitmodules`, which arrives with the clone. The Rust side is
 * `commands/submodule_branch_tests.rs`.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { commitFile, fixtureSubmodule } from "./fixtures.mjs";

let server;
let scratch;

beforeAll(async () => {
  scratch = realpathSync(mkdtempSync(join(tmpdir(), "gw-sub-branch-")));
  server = await startDevServer();
});
afterAll(async () => {
  await server?.stop();
  rmSync(scratch, { recursive: true, force: true });
});

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8" }).trim();

/** A parent whose submodule is one commit behind its origin, tracking `branch`. */
function behindByOne(branch) {
  const { cwd, subPath } = fixtureSubmodule();
  const sub = join(cwd, subPath);
  const origin = git(sub, "remote", "get-url", "origin");
  commitFile(origin, "lib.txt", "lib v2\n", "sub: second", 2);
  git(origin, "branch", "x");
  if (branch !== undefined) git(cwd, "config", "--file", ".gitmodules", `submodule.${subPath}.branch`, branch);
  return { cwd, sub, subPath };
}

async function updates(cwd) {
  const res = await server.fetch(`/api/git-submodule-check-updates?cwd=${encodeURIComponent(cwd)}`);
  expect(res.status).toBe(200);
  return res.json();
}

describe("git-submodule-check-updates", () => {
  it("counts an ordinary branch, and the default one", async () => {
    const named = behindByOne("main");
    expect(await updates(named.cwd)).toEqual([{ path: named.subPath, behind: 1, branch: "main" }]);
    const plain = behindByOne();
    expect(await updates(plain.cwd)).toEqual([{ path: plain.subPath, behind: 1, branch: null }]);
  });

  it.skipIf(process.platform === "win32")("never reads a branch as an option", async () => {
    const marker = join(scratch, "ran");
    const program = join(scratch, "program.sh");
    writeFileSync(program, `#!/bin/sh\ntouch '${marker}'\nexit 1\n`);
    chmodSync(program, 0o755);
    expect(await updates(behindByOne(`--upload-pack=${program}`).cwd)).toEqual([]);
    expect(existsSync(marker)).toBe(false);
  });

  it("never reads a branch as a refspec", async () => {
    const { cwd, sub } = behindByOne("+x:refs/heads/work");
    git(sub, "branch", "work");
    const before = git(sub, "rev-parse", "work");
    expect(await updates(cwd)).toEqual([]);
    expect(git(sub, "rev-parse", "work")).toBe(before);
  });

  it("gives no count for `.`", async () => {
    expect(await updates(behindByOne(".").cwd)).toEqual([]);
  });
});
