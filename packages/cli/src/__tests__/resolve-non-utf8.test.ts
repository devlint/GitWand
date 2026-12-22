/**
 * A conflicted file that is not valid UTF-8 (Latin-1 here): decoding it
 * replaces each invalid byte with U+FFFD, and writing it back loses the
 * accents. `gitwand resolve` must leave it as it is, and say so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cmdResolve } from "../commands/resolve.js";

const latin1 = (text: string) => Buffer.from(text, "latin1");
let cwd: string;
let previous: string;

beforeEach(() => {
  previous = process.cwd();
  cwd = realpathSync(mkdtempSync(join(tmpdir(), "gitwand-cli-latin1-")));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@t.test", "-c", "merge.conflictStyle=diff3", ...args], {
      cwd,
      stdio: "pipe",
    });
  const commit = (first: string, msg: string) => {
    writeFileSync(join(cwd, "f.txt"), latin1(`${first}\n1\n2\n3\né\n`));
    git("add", "-A");
    git("commit", "-q", "-m", msg);
  };
  git("init", "-q", "-b", "main");
  commit("a", "base");
  git("checkout", "-q", "-b", "side");
  commit("a  ", "theirs");
  git("checkout", "-q", "main");
  commit("a ", "ours");
  try {
    git("merge", "side");
  } catch {
    /* conflict, as wanted */
  }
  process.chdir(cwd);
});

afterEach(() => {
  process.chdir(previous);
  rmSync(cwd, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe("gitwand resolve on a file that is not UTF-8", () => {
  it("leaves it byte for byte and names it", async () => {
    const before = readFileSync(join(cwd, "f.txt"));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    await cmdResolve(["f.txt"], {});
    expect(readFileSync(join(cwd, "f.txt")).equals(before)).toBe(true);
    expect(log.mock.calls.flat().join("\n")).toMatch(/f\.txt.*UTF-8/);
  });

  it("does not report success in CI mode", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    await expect(cmdResolve(["f.txt"], { ci: true })).rejects.toThrow("exit 1");
    expect(exit).toHaveBeenCalled();
    expect(JSON.parse(log.mock.calls.flat().join("")).summary.allResolved).toBe(false);
    expect(err.mock.calls.flat().join("\n")).toMatch(/f\.txt.*UTF-8/);
  });
});
