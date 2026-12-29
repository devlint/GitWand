import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it, expect } from "vitest";
import {
  GITWAND_HOOK_MARKER,
  buildGitwandHookScript,
  parseGitwandHookSections,
  classifyPreCommitHook,
  type HookSections,
} from "../gitwandHook";
import { buildSecretsHookScript } from "../secretsHook";

describe("buildGitwandHookScript / parseGitwandHookSections — round-trip", () => {
  const combos: HookSections[] = [
    { secrets: false, review: false },
    { secrets: true, review: false },
    { secrets: false, review: true },
    { secrets: true, review: true },
  ];

  for (const sections of combos) {
    it(`round-trips secrets=${sections.secrets} review=${sections.review}`, () => {
      const script = buildGitwandHookScript(sections);
      expect(parseGitwandHookSections(script)).toEqual(sections);
    });
  }

  it("always starts with a bash shebang and carries the v2 marker", () => {
    const script = buildGitwandHookScript({ secrets: true, review: true });
    const lines = script.split("\n");
    expect(lines[0]).toBe("#!/usr/bin/env bash");
    expect(script).toContain(GITWAND_HOOK_MARKER);
  });
});

describe("parseGitwandHookSections — migration and foreign-hook detection", () => {
  it("parses a v1 secrets-only script as {secrets:true, review:false}", () => {
    const v1Script = buildSecretsHookScript();
    expect(parseGitwandHookSections(v1Script)).toEqual({ secrets: true, review: false });
  });

  it("returns null for a foreign/unrelated hook script", () => {
    expect(parseGitwandHookSections("#!/usr/bin/env bash\necho hello\n")).toBeNull();
  });

  it("returns null for an empty string", () => {
    expect(parseGitwandHookSections("")).toBeNull();
  });
});

describe("review section — warn-only contract", () => {
  it("never contains exit 1, in isolation or alongside the secrets section", () => {
    expect(buildGitwandHookScript({ secrets: false, review: true })).not.toContain("exit 1");
    expect(buildGitwandHookScript({ secrets: true, review: true })).not.toMatch(
      /gitwand:review[\s\S]*exit 1/,
    );
  });

  it("is absent entirely when review is off", () => {
    const script = buildGitwandHookScript({ secrets: true, review: false });
    expect(script).not.toContain("gitwand:review");
  });
});

describe("secrets section — run by a real git commit", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "gitwand-hook-"));
    mkdirSync(join(dir, "bin"));
    mkdirSync(join(dir, "repo"));
    git("init", "-q");
    git("config", "user.name", "Test");
    git("config", "user.email", "test@example.com");
    git("config", "commit.gpgsign", "false");
    git("config", "core.hooksPath", ".git/hooks");
    mkdirSync(join(dir, "repo/.git/hooks"), { recursive: true });
    writeFileSync(
      join(dir, "repo/.git/hooks/pre-commit"),
      buildGitwandHookScript({ secrets: true, review: false }),
      { mode: 0o755 },
    );
    writeFileSync(join(dir, "repo/a.txt"), "hello\n");
    git("add", "a.txt");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  function git(...args: string[]) {
    return spawnSync("git", args, {
      cwd: join(dir, "repo"),
      encoding: "utf-8",
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
    });
  }

  /** Puts an `npx` first on PATH that prints `stdout` and exits with `code`. */
  function commitWithNpx(stdout: string, code: number) {
    writeFileSync(
      join(dir, "bin/npx"),
      `#!/bin/sh\nprintf '%s\\n' "$*" > "${join(dir, "args")}"\ncat <<'OUT'\n${stdout}\nOUT\nexit ${code}\n`,
      { mode: 0o755 },
    );
    const res = git("commit", "-m", "x");
    return { status: res.status, output: res.stdout + res.stderr };
  }

  const FINDING = JSON.stringify({ findings: [{ file: "a.txt", patternId: "jwt" }] }, null, 2);
  const CLEAN = JSON.stringify({ findings: [] }, null, 2);

  it("lets a clean commit through, with the CLI's strict JSON scan", () => {
    expect(commitWithNpx(CLEAN, 0).status).toBe(0);
    expect(readFileSync(join(dir, "args"), "utf-8").trim()).toBe(
      "--no-install @gitwand/cli scan --staged --strict --json",
    );
  });

  it("blocks and announces secrets when the scan found some", () => {
    const { status, output } = commitWithNpx(FINDING, 1);
    expect(status).not.toBe(0);
    expect(output).toContain('"patternId": "jwt"');
    expect(output).toContain("potential secrets in staged changes");
    expect(output).not.toContain("could not run");
  });

  it("blocks without announcing secrets when npx cannot find the CLI", () => {
    const { status, output } = commitWithNpx("", 1);
    expect(status).not.toBe(0);
    expect(output).toContain("could not run");
    expect(output).toContain("npm install --save-dev @gitwand/cli");
    expect(output).toContain("--no-verify");
    expect(output).not.toContain("potential secrets");
  });

  it("blocks without announcing secrets when the CLI could not read the staged changes", () => {
    const { status, output } = commitWithNpx(JSON.stringify({ error: "no git", findings: [] }), 2);
    expect(status).not.toBe(0);
    expect(output).toContain("could not run");
    expect(output).not.toContain("potential secrets");
  });
});

describe("secrets section — toggling", () => {
  it("is absent entirely when secrets is off", () => {
    const script = buildGitwandHookScript({ secrets: false, review: true });
    expect(script).not.toContain("@gitwand/cli scan");
  });
});

describe("neither section — an empty composable script still carries the v2 marker", () => {
  it("is still recognized as a GitWand-managed script with no sections installed", () => {
    const script = buildGitwandHookScript({ secrets: false, review: false });
    expect(parseGitwandHookSections(script)).toEqual({ secrets: false, review: false });
  });
});

// v3.7.0 review-round fix (finding #7): a foreign (non-GitWand) pre-commit
// hook collapsed to the exact same "none" state as no hook at all, so the UI
// showed no warning that Install would OVERWRITE the user's own script.
describe("classifyPreCommitHook", () => {
  it("null (unreadable or absent) classifies as none, with both sections false", () => {
    expect(classifyPreCommitHook(null)).toEqual({
      kind: "none",
      sections: { secrets: false, review: false },
    });
  });

  it("an empty string classifies as none", () => {
    expect(classifyPreCommitHook("")).toEqual({
      kind: "none",
      sections: { secrets: false, review: false },
    });
  });

  it("a whitespace-only string classifies as none", () => {
    expect(classifyPreCommitHook("   \n\t  \n")).toEqual({
      kind: "none",
      sections: { secrets: false, review: false },
    });
  });

  const combos: HookSections[] = [
    { secrets: false, review: false },
    { secrets: true, review: false },
    { secrets: false, review: true },
    { secrets: true, review: true },
  ];
  for (const sections of combos) {
    it(`a v2 GitWand script (secrets=${sections.secrets} review=${sections.review}) classifies as gitwand with the right sections`, () => {
      const script = buildGitwandHookScript(sections);
      expect(classifyPreCommitHook(script)).toEqual({ kind: "gitwand", sections });
    });
  }

  it("a v1 secrets-only script classifies as gitwand with {secrets:true, review:false} (migration regression guard)", () => {
    const v1Script = buildSecretsHookScript();
    expect(classifyPreCommitHook(v1Script)).toEqual({
      kind: "gitwand",
      sections: { secrets: true, review: false },
    });
  });

  it("a hand-written, unrelated script classifies as foreign", () => {
    expect(classifyPreCommitHook("#!/bin/sh\nnpm test\n")).toEqual({
      kind: "foreign",
      sections: { secrets: false, review: false },
    });
  });

  it("a script that merely mentions 'gitwand' in a comment (no marker) still classifies as foreign: no fuzzy matching", () => {
    expect(classifyPreCommitHook("#!/bin/sh\n# note: unrelated to gitwand\nnpm test\n")).toEqual({
      kind: "foreign",
      sections: { secrets: false, review: false },
    });
  });
});
