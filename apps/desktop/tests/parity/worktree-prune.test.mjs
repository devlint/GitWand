/**
 * Parity tests — `git_worktree_prune` (Rust) vs `/api/git-worktree-prune`
 * (Node dev-server), and through it `worktree/forget.rs` vs
 * `dev-worktree-forget.mjs`: both forget the worktrees they are given once
 * their folder is gone, and no other. Each side gets its own repository.
 */

import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";
import { fixtureClean } from "./fixtures.mjs";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf-8", stdio: "pipe" }).trim();

describe("parity: git-worktree-prune", () => {
  const sides = {
    rust: async ({ env }, cwd, paths) => {
      const r = runProbe("command-parity", { command: "git_worktree_prune", args: { cwd, paths } }, env);
      return r.ok ? null : r.error;
    },
    node: async ({ dev }, cwd, paths) => {
      const res = await dev.fetch("/api/git-worktree-prune", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cwd, paths }),
      });
      return res.ok ? null : (await res.json()).error;
    },
  };

  /** The same steps on each side; returns the branches still held by a worktree, once equal. */
  async function both(steps) {
    const held = {};
    for (const [side, prune] of Object.entries(sides)) {
      const cwd = fixtureClean();
      // Only this repository is opened: the harness opens the temporary folder.
      const env = { GITWAND_DEV_OPEN_REPOS: cwd };
      const at = { env, dev: side === "node" ? await startDevServer({ env }) : null };
      const trees = `${cwd}.wt`;
      const add = (name) => {
        const path = join(trees, name);
        git(cwd, "worktree", "add", "-q", "-b", name, path);
        return path;
      };
      const from = (dir, ...paths) => prune(at, dir, paths);
      try {
        await steps({ cwd, trees, add, from, prune: (...paths) => from(cwd, ...paths) });
      } finally {
        await at.dev?.stop();
      }
      const list = git(cwd, "worktree", "list", "--porcelain");
      held[side] = [...list.matchAll(/^branch refs\/heads\/(.*)$/gm)].map((m) => m[1]).sort();
    }
    expect(held.node).toEqual(held.rust);
    return held.rust;
  }

  it("forgets what it is given, folder deleted or left without its .git, and no other", async () => {
    const held = await both(async ({ trees, add, prune }) => {
      const [gone, half, away] = ["gone", "half", "away"].map(add);
      rmSync(gone, { recursive: true });
      rmSync(join(half, ".git"));
      renameSync(away, join(trees, "disk"));
      expect(await prune(gone, half)).toBeNull();
      expect(existsSync(half)).toBe(true);
      renameSync(join(trees, "disk"), away);
      expect(git(away, "status", "--porcelain")).toBe("");
    });
    expect(held).toEqual(["away", "main"]);
  });

  it("keeps one that is there, locked, or of another repository", async () => {
    const other = fixtureClean();
    const held = await both(async ({ cwd, trees, add, prune }) => {
      const [there, locked] = ["there", "locked"].map(add);
      git(cwd, "worktree", "lock", locked);
      rmSync(locked, { recursive: true });
      expect(await prune(there, locked, cwd, other, join(trees, "nowhere"))).toBeNull();
      expect(existsSync(join(there, ".git"))).toBe(true);
    });
    expect(held).toEqual(["locked", "main", "there"]);
  });

  it.skipIf(process.platform === "win32")("knows it through a link, even one that leads nowhere any more", async () => {
    const held = await both(async ({ cwd, trees, add, prune }) => {
      const link = `${cwd}.link`;
      mkdirSync(trees);
      symlinkSync(trees, link);
      rmSync(add("one"), { recursive: true });
      expect(await prune(join(link, "one"))).toBeNull();
      add("two");
      rmSync(trees, { recursive: true });
      expect(await prune(join(link, "two"))).toBeNull();
    });
    expect(held).toEqual(["main"]);
  });

  it.skipIf(process.platform === "win32")("forgets one registered through what is now a broken link", async () => {
    const held = await both(async ({ trees, add, prune }) => {
      const path = add("one");
      renameSync(trees, `${trees}.elsewhere`);
      symlinkSync(join(trees, "..", "nowhere"), trees);
      expect(await prune(path)).toBeNull();
      expect(existsSync(join(`${trees}.elsewhere`, "one", ".git"))).toBe(true);
    });
    expect(held).toEqual(["main"]);
  });

  it("forgets both of two registered at one place, unless one is locked", async () => {
    const held = await both(async ({ cwd, add, prune }) => {
      const [one, two] = ["one", "two"].map(add);
      for (const path of [one, two]) rmSync(path, { recursive: true });
      const entry = join(cwd, ".git", "worktrees", "two");
      writeFileSync(join(entry, "gitdir"), `${one}/.git\n`);
      writeFileSync(join(entry, "locked"), "");
      expect(await prune(one)).toBe(`registered twice, and locked: ${one}`);
      expect(existsSync(join(cwd, ".git", "worktrees", "one"))).toBe(true);
      rmSync(join(entry, "locked"));
      expect(await prune(one, one)).toBeNull();
    });
    expect(held).toEqual(["main"]);
  });

  it("finds a relative registration", async () => {
    const held = await both(async ({ cwd, add, prune }) => {
      for (const name of ["gone", "half"]) {
        const path = add(name);
        const back = `../../../../${cwd.split("/").pop()}.wt/${name}/.git\n`;
        writeFileSync(join(cwd, ".git", "worktrees", name, "gitdir"), back);
        rmSync(name === "gone" ? path : join(path, ".git"), { recursive: true });
        expect(await prune(path)).toBeNull();
      }
    });
    expect(held).toEqual(["main"]);
  });

  it("refuses a folder inside the repository and a relative path, and forgets nothing", async () => {
    const held = await both(async ({ cwd, add, prune, from }) => {
      const gone = add("gone");
      rmSync(gone, { recursive: true });
      const inside = join(cwd, "inside");
      mkdirSync(inside);
      expect(await from(inside, gone)).toBe(
        `worktrees are forgotten from the repository or one of its worktrees, not from a folder in it: ${inside}`,
      );
      expect(await prune(gone, "gone")).toBe("the worktree path must be absolute: gone");
    });
    expect(held).toEqual(["gone", "main"]);
  });

  it("works from another worktree of the repository", async () => {
    const held = await both(async ({ add, from }) => {
      const [there, gone] = ["there", "gone"].map(add);
      rmSync(gone, { recursive: true });
      expect(await from(there, gone)).toBeNull();
    });
    expect(held).toEqual(["main", "there"]);
  });
});
