/**
 * Parity tests — `get_conflicted_files` (Rust) vs `/api/conflicted-files`
 * (Node dev-server): the same paths, named as `git status` names them, not
 * C-quoted by `core.quotePath`.
 */

import { describe, it, beforeAll, afterAll, expect } from "vitest";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { assertParity } from "./harness.mjs";
import { fixtureClean, fixtureConflicted } from "./fixtures.mjs";

describe("parity: get-conflicted-files", () => {
  /** @type {Awaited<ReturnType<typeof startDevServer>>} */
  let dev;

  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);

  afterAll(async () => {
    await dev?.stop();
  });

  const check = (cwd) =>
    assertParity(dev, {
      command: "get-conflicted-files",
      args: { cwd },
      httpPath: `/api/conflicted-files?cwd=${encodeURIComponent(cwd)}`,
    });

  it("names a non-ASCII conflicted path unquoted", async () => {
    const { rust } = await check(fixtureConflicted(["café.txt", "plain.txt"]));
    expect(rust).toEqual(["café.txt", "plain.txt"]);
  });

  it.skipIf(process.platform === "win32")("names a path git would C-quote exactly", async () => {
    const { rust } = await check(fixtureConflicted(['a"b.txt', "sp ace.txt"]));
    expect(rust).toEqual(['a"b.txt', "sp ace.txt"]);
  });

  it("from a sub-folder: every conflict, named from the root", async () => {
    const cwd = fixtureConflicted(["café.txt", "sub/été.txt"]);
    const { rust } = await check(join(cwd, "sub"));
    expect(rust).toEqual(["café.txt", "sub/été.txt"]);
  });

  it("git status, as read under a scope, names them the same way", async () => {
    const cwd = fixtureConflicted(["café.txt", "sub/été.txt"]);
    const { rust } = await assertParity(dev, {
      command: "git-status",
      args: { cwd },
      httpPath: `/api/git-status?cwd=${encodeURIComponent(cwd)}`,
    });
    expect(rust.conflicted).toEqual(["café.txt", "sub/été.txt"]);
  });

  it("no merge in progress", async () => {
    const { rust } = await check(fixtureClean());
    expect(rust).toEqual([]);
  });
});
