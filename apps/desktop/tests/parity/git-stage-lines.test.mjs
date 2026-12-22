/**
 * Staging a selection of lines, end to end: the backend's `git_diff`, the
 * frontend's `buildPatch`, then `git_stage_patch`, with the Rust backend and
 * with the dev-server. What the index holds is compared byte for byte, for
 * files whose line endings a rebuilt patch can lose: CRLF, mixed endings, no
 * newline at the end of the file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildPatch, selectWholeHunk } from "../../src/utils/patchBuilder.ts";
import { startDevServer } from "./dev-server-runner.mjs";
import { mkTempRepo } from "./fixtures.mjs";
import { assertParity } from "./harness.mjs";
import { runProbe } from "./probe.mjs";

const git = (cwd, args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf-8", stdio: "pipe" });

const CASES = {
  "CRLF": ["a\r\nb\r\nc\r\n", "a\r\nB\r\nc\r\nd\r\n"],
  "mixed endings": ["a\nb\r\nc\n", "a\nB\r\nc\nd\r\n"],
  "line endings only": ["a\nb\nc\n", "a\r\nb\r\nc\n"],
  "no final newline, before and after": ["a\nb", "a\nB"],
  "final newline added": ["a\nb", "a\nb\nc\n"],
  "final newline removed": ["a\nb\n", "a\nb"],
  "CRLF, no final newline, a line added": ["a\r\nb", "a\r\nb\r\nc"],
  "last line unchanged, no final newline": ["a\nb\nc", "A\nb\nc"],
};

/** What the file must hold with only `selected` changes of the hunk applied. */
function expected(lines, selected) {
  const kept = lines.filter((l, i) =>
    l.type === "context" ? true : l.type === "add" ? selected.has(i) : !selected.has(i),
  );
  return kept
    .map((l, i) => {
      const last = i === kept.length - 1;
      if (l.noNewline && last) return l.content + (l.cr ? "\r" : "");
      return l.content + (l.cr || (l.noNewline && kept[i + 1]?.cr) ? "\r\n" : "\n");
    })
    .join("");
}

describe("staging lines keeps line endings", () => {
  let dev;
  beforeAll(async () => {
    dev = await startDevServer();
  }, 15_000);
  afterAll(async () => {
    await dev?.stop();
  });

  const stage = {
    rust: async (cwd, patch) => {
      const r = runProbe("command-parity", { command: "git_stage_patch", args: { cwd, patch } });
      if (!r.ok) throw new Error(r.error);
    },
    node: async (cwd, patch) => {
      const res = await dev.fetch("/api/git-stage-patch", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, patch }),
      });
      if (!res.ok) throw new Error(await res.text());
    },
  };

  for (const [name, [before, after]] of Object.entries(CASES)) {
    it(`${name}: every selection of lines`, { timeout: 60_000 }, async () => {
      const cwd = mkTempRepo("gw-parity-stage-lines-");
      git(cwd, ["config", "core.autocrlf", "false"]);
      // A user setting that would rewrite the `\r` as a whitespace error.
      git(cwd, ["config", "apply.whitespace", "fix"]);
      writeFileSync(join(cwd, "f.txt"), before);
      git(cwd, ["add", "-A"]);
      git(cwd, ["commit", "-q", "-m", "base"]);
      writeFileSync(join(cwd, "f.txt"), after);

      const { node: diff } = await assertParity(dev, {
        command: "git-diff",
        args: { cwd, path: "f.txt", staged: false },
        httpPath: `/api/git-diff?cwd=${encodeURIComponent(cwd)}&path=f.txt&staged=false`,
      });
      expect(diff.hunks).toHaveLength(1);
      const { lines } = diff.hunks[0];
      const changes = lines.flatMap((l, i) => (l.type === "context" ? [] : [i]));

      for (let mask = 1; mask < 1 << changes.length; mask++) {
        const selected = new Set(changes.filter((_, bit) => mask & (1 << bit)));
        const patch = buildPatch(diff, new Map([[0, selected]]));
        // Both backends for the whole hunk, the fast one for the rest.
        const whole = selected.size === changes.length;
        for (const side of whole ? ["rust", "node"] : ["node"]) {
          git(cwd, ["reset", "-q"]);
          await stage[side](cwd, patch);
          expect(git(cwd, ["show", ":f.txt"]), `${side}, lines ${[...selected]}`).toBe(
            whole ? after : expected(lines, selected),
          );
        }
      }
    });
  }

  // useSplitCommit: one patch per file from `git show`, joined with "\n".
  it("splitting a commit: the joined patch of several files applies", async () => {
    const cwd = mkTempRepo("gw-parity-split-lines-");
    git(cwd, ["config", "core.autocrlf", "false"]);
    const files = { "a.txt": ["a\nb", "a\nB"], "b.txt": ["x\r\ny\r\n", "x\r\nY\r\n"], "c.txt": ["1", "1\n2"] };
    for (const step of [0, 1]) {
      for (const [f, versions] of Object.entries(files)) writeFileSync(join(cwd, f), versions[step]);
      git(cwd, ["add", "-A"]);
      git(cwd, ["commit", "-q", "-m", `v${step}`]);
    }
    const { node: diffs } = await assertParity(dev, {
      command: "git-show",
      args: { cwd, hash: "HEAD" },
      httpPath: `/api/git-show?cwd=${encodeURIComponent(cwd)}&hash=HEAD`,
    });
    const patch = diffs.map((d) => buildPatch(d, selectWholeHunk(d.hunks[0], 0))).join("\n");
    for (const side of ["rust", "node"]) {
      git(cwd, ["reset", "-q", "HEAD^"]);
      await stage[side](cwd, patch);
      for (const [f, [, after]] of Object.entries(files)) expect(git(cwd, ["show", `:${f}`]), `${side} ${f}`).toBe(after);
      git(cwd, ["commit", "-q", "-m", side]);
    }
  });

  // The diff is text: a byte that is not UTF-8 shows as U+FFFD, and a patch
  // rebuilt from it would write that character to the index.
  describe("a file that is not UTF-8 (Latin-1)", () => {
    const latin1Repo = () => {
      const cwd = mkTempRepo("gw-parity-latin1-");
      git(cwd, ["config", "core.autocrlf", "false"]);
      const write = (text) => writeFileSync(join(cwd, "f.txt"), Buffer.from(text, "latin1"));
      write("a\nb\nc\n");
      git(cwd, ["add", "-A"]);
      git(cwd, ["commit", "-q", "-m", "base"]);
      return { cwd, write };
    };
    const indexBytes = (cwd) => execFileSync("git", ["-C", cwd, "show", ":f.txt"]).toString("latin1");
    const diffOf = async (cwd, staged) => {
      const res = await dev.fetch(`/api/git-diff?cwd=${encodeURIComponent(cwd)}&path=f.txt&staged=${staged}`);
      return res.json();
    };
    const run = {
      rust: async (cwd, command, args) => {
        const r = runProbe("command-parity", { command, args: { cwd, ...args } });
        if (!r.ok) throw new Error(r.error);
      },
      node: async (cwd, command, args) => {
        const res = await dev.fetch(`/api/${command.replaceAll("_", "-")}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cwd, ...args }),
        });
        if (!res.ok) throw new Error((await res.json()).error);
      },
    };

    for (const side of ["rust", "node"]) {
      it(`${side}: refuses to stage an accented line, stages the others`, async () => {
        const { cwd, write } = latin1Repo();
        write("a\nB\nc\n\u00e9t\u00e9\n");
        const diff = await diffOf(cwd, false);
        const at = (content) => diff.hunks[0].lines.findIndex((l) => l.type === "add" && l.content === content);
        const pick = (i) => buildPatch(diff, new Map([[0, new Set([i])]]));
        const accented = diff.hunks[0].lines.findIndex((l) => l.content.includes("\ufffd"));
        await expect(run[side](cwd, "git_stage_patch", { patch: pick(accented) })).rejects.toThrow(/UTF-8/);
        expect(indexBytes(cwd)).toBe("a\nb\nc\n");
        await run[side](cwd, "git_stage_patch", { patch: pick(at("B")) });
        expect(indexBytes(cwd)).toBe("a\nb\nB\nc\n");
      });

      it(`${side}: refuses to unstage the removal of an accented line`, async () => {
        const { cwd, write } = latin1Repo();
        write("a\n\u00e9\nc\n");
        git(cwd, ["commit", "-q", "-am", "accent"]);
        write("a\nc\n");
        git(cwd, ["add", "-A"]);
        const diff = await diffOf(cwd, true);
        const patch = buildPatch(diff, selectWholeHunk(diff.hunks[0], 0));
        await expect(run[side](cwd, "git_unstage_patch", { patch })).rejects.toThrow(/UTF-8/);
        expect(indexBytes(cwd)).toBe("a\nc\n");
      });

      it(`${side}: refuses to split a commit on an accented line, and leaves the commit alone`, async () => {
        const { cwd, write } = latin1Repo();
        write("a\n\u00e9\nc\n");
        git(cwd, ["commit", "-q", "-am", "accent"]);
        const head = git(cwd, ["rev-parse", "HEAD"]);
        const patch = "diff --git a/f.txt b/f.txt\n--- a/f.txt\n+++ b/f.txt\n@@ -1,3 +1,3 @@\n a\n-b\n+\ufffd\n c\n";
        await expect(
          run[side](cwd, "git_split_commit", { firstPatch: patch, firstMessage: "1", secondMessage: "2" }),
        ).rejects.toThrow(/UTF-8/);
        expect(git(cwd, ["rev-parse", "HEAD"])).toBe(head);
        expect(indexBytes(cwd)).toBe("a\n\u00e9\nc\n");
      });

      it(`${side}: adding to a Latin-1 .gitignore keeps what it holds`, async () => {
        const { cwd } = latin1Repo();
        const file = join(cwd, ".gitignore");
        writeFileSync(file, Buffer.from("# g\u00e9n\u00e9r\u00e9\r\ndist/\r\n", "latin1"));
        const command = side === "rust" ? "git_add_to_gitignore" : "git_gitignore";
        await run[side](cwd, command, { path: "dist/" });
        await run[side](cwd, command, { path: "\u00e9t\u00e9/" });
        expect(readFileSync(file).equals(Buffer.concat([
          Buffer.from("# g\u00e9n\u00e9r\u00e9\r\ndist/\r\n", "latin1"),
          Buffer.from("\u00e9t\u00e9/\n", "utf-8"),
        ]))).toBe(true);
      });
    }
  });
});
