/**
 * Staging a selection of lines, end to end: the backend's `git_diff`, the
 * frontend's `buildPatch`, then `git_stage_patch`, with the Rust backend and
 * with the dev-server. What the index holds is compared byte for byte, for
 * files whose line endings a rebuilt patch can lose: CRLF, mixed endings, no
 * newline at the end of the file.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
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
});
