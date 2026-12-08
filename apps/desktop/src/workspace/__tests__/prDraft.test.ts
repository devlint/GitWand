/**
 * PR form prefill and merge confirmation. `readSubjects` runs against a real
 * temporary repository (real git through a node-side `exec`).
 */
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPrForms, formAvailability, mergeConfirmMessage, prBaseOf, prefill, readSubjects } from "../prDraft";
import type { PrStanding } from "../usePrStanding";
import { tw } from "../../utils/workspaceStrings";
import type { TerminalResult } from "../../utils/backend";

const GIT_TEST_TIMEOUT_MS = 60_000;
const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "GitWand Test", GIT_AUTHOR_EMAIL: "test@gitwand.test",
  GIT_COMMITTER_NAME: "GitWand Test", GIT_COMMITTER_EMAIL: "test@gitwand.test",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", GIT_EDITOR: "true",
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Runs real git, reporting like `gitExec` (never throws on a non-zero exit). */
async function exec(cwd: string, args: string[]): Promise<TerminalResult> {
  try {
    return { stdout: git(cwd, ...args) + "\n", stderr: "", exitCode: 0 };
  } catch (e) {
    const err = e as { stderr?: string; status?: number };
    return { stdout: "", stderr: String(err.stderr ?? ""), exitCode: err.status ?? 1 };
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function repo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "gw-prdraft-")));
  dirs.push(dir);
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "a.txt"), "a\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", "base");
  return dir;
}

function commit(dir: string, file: string, subject: string): void {
  writeFileSync(join(dir, file), subject + "\n");
  git(dir, "add", ".");
  git(dir, "commit", "-q", "-m", subject);
}

describe("prefill", () => {
  it("one commit gives its subject as title", () => {
    expect(prefill(["Add the thing"], "feat/x")).toEqual({ title: "Add the thing", body: "- Add the thing" });
  });
  it("several commits give the label and a bullet body", () => {
    expect(prefill(["first", "second"], "feat/x")).toEqual({ title: "feat/x", body: "- first\n- second" });
  });
  it("no commit gives the label and an empty body", () => {
    expect(prefill([], "feat/x")).toEqual({ title: "feat/x", body: "" });
  });
});

describe("readSubjects", () => {
  it("lists the subjects oldest first, merge commits left out", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const dir = repo();
    git(dir, "checkout", "-q", "-b", "feat");
    commit(dir, "f1.txt", "one");
    git(dir, "checkout", "-q", "-b", "side", "main");
    commit(dir, "s.txt", "side work");
    git(dir, "checkout", "-q", "feat");
    commit(dir, "f2.txt", "two");
    git(dir, "merge", "-q", "--no-ff", "-m", "Merge side", "side");
    expect(git(dir, "log", "--merges", "--format=%s", "main..HEAD")).toBe("Merge side");
    expect(await readSubjects(dir, "main", exec)).toEqual(["one", "side work", "two"]);
  });

  it("option-like base is refused", async () => {
    const calls: string[][] = [];
    const spy = async (_cwd: string, args: string[]) => {
      calls.push(args);
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    await expect(readSubjects("/nowhere", "--output=x", spy)).rejects.toThrow();
    expect(calls).toEqual([]);
  });

  it("a failing log is an error, not an empty list", { timeout: GIT_TEST_TIMEOUT_MS }, async () => {
    const dir = repo();
    await expect(readSubjects(dir, "nope", exec)).rejects.toThrow();
  });
});

describe("createPrForms", () => {
  it("form state survives switching tasks", () => {
    const forms = createPrForms();
    const a = forms.of("/w/a");
    a.title = "My title";
    a.edited = true;
    forms.of("/w/b").body = "other";
    expect(forms.of("/w/a")).toBe(a);
    expect(forms.of("/w/a").title).toBe("My title");
    expect(forms.of("/w/a").edited).toBe(true);
    expect(forms.of("/w/b").title).toBe("");
    expect(forms.of("/w/b").draft).toBe(false);
  });
});

describe("mergeConfirmMessage", () => {
  it("each method has its own phrasing, never the option label inside a sentence (C4)", () => {
    for (const method of ["merge", "squash", "rebase"] as const) {
      const m = mergeConfirmMessage({ number: 42, base: "release/1.0", method });
      expect(m.message).toBe(tw(`integration.mergeConfirmMessage.${method}`, 42, "release/1.0"));
      expect(m.message).not.toContain(tw(`integration.method.${method}`));
      expect(m.message).toContain("#42");
      expect(m.message).toContain("release/1.0");
    }
  });

  it("confirm message names base, number and method", () => {
    const m = mergeConfirmMessage({ number: 42, base: "main", method: "squash" });
    expect(m.message).toContain("#42");
    expect(m.message).toContain("main");
    expect(m.message.toLowerCase()).toContain("squash");
    expect(m.title).toBeTruthy();
    expect(m.confirmLabel).toBeTruthy();
  });
});

describe("prBaseOf", () => {
  it("a local branch is the base as is", () => {
    expect(prBaseOf({ ref: "feat/x", fetchRemote: null }, { localBranch: true, remote: null })).toBe("feat/x");
  });
  it("a remote-tracking ref loses its remote", () => {
    expect(prBaseOf({ ref: "origin/release/1.0", fetchRemote: "origin" }, { localBranch: false, remote: "origin" })).toBe("release/1.0");
  });
  it("a tag or an id is not a branch", () => {
    expect(prBaseOf({ ref: "v1.0", fetchRemote: null }, { localBranch: false, remote: null })).toBeNull();
  });
});

describe("formAvailability", () => {
  const none: PrStanding = { kind: "none", previous: null };
  const pr = (state: "open" | "draft" | "closed" | "merged"): PrStanding =>
    ({ kind: "pr", number: 1, url: "u", base: "main", headOid: "h", state, ci: null, merge: null });
  const up = { kind: "up-to-date" } as const;
  it("no PR, pushed, a branch target: the form", () => {
    expect(formAvailability({ pr: none, push: up, hasTarget: true, base: "main" })).toBe("form");
  });
  it("a closed PR offers the form too", () => {
    expect(formAvailability({ pr: pr("closed"), push: up, hasTarget: true, base: "main" })).toBe("form");
  });
  it("unpushed or unpublished: push first", () => {
    expect(formAvailability({ pr: none, push: { kind: "ahead", ahead: 1 }, hasTarget: true, base: "main" })).toBe("push-first");
    expect(formAvailability({ pr: none, push: { kind: "unpublished" }, hasTarget: true, base: "main" })).toBe("push-first");
  });
  it("a target that is no branch wins over push first", () => {
    expect(formAvailability({ pr: none, push: { kind: "ahead", ahead: 1 }, hasTarget: true, base: null })).toBe("not-branch");
  });
  it("nothing for an open, draft or merged PR, no target, or nothing read", () => {
    for (const s of ["open", "draft", "merged"] as const) {
      expect(formAvailability({ pr: pr(s), push: up, hasTarget: true, base: "main" })).toBeNull();
    }
    expect(formAvailability({ pr: none, push: up, hasTarget: false, base: null })).toBeNull();
    expect(formAvailability({ pr: none, push: null, hasTarget: true, base: "main" })).toBeNull();
    expect(formAvailability({ pr: { kind: "loading" }, push: up, hasTarget: true, base: "main" })).toBeNull();
  });
});
