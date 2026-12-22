import { describe, it, expect } from "vitest";
import type { PrReviewComment } from "../../utils/backend-pr";
import type { TaskChangedFile } from "../../utils/backend-task-changes";
import { ciCheckLines, ciFailureText } from "../agentWorkText";
import { formatReviewForAgent } from "../agentReviewText";
import { BUILTIN_ACTIONS } from "../actionCatalog";
import {
  ACTION_VARIABLES,
  DIFF_FILES_MAX,
  FAILING_CHECKS_MAX,
  LOG_EXCERPT_MAX,
  PR_COMMENTS_MAX,
  THIRD_PARTY_VARIABLES,
  CONFLICTED_FILES_MAX,
  ciLogExcerpt,
  conflictsSection,
  diffSection,
  expandVariables,
  failingChecksSection,
  jobIdFromDetailsUrl,
  prCommentsSection,
  usedVariables,
} from "../actionVariables";

const len = (s: string) => [...s].length;

let seq = 0;
function c(o: Partial<PrReviewComment>): PrReviewComment {
  seq += 1;
  return {
    id: seq, body: "b", author: "devlint", created_at: `2026-12-09T10:00:${String(seq % 60).padStart(2, "0")}Z`,
    updated_at: "", path: "a.txt", line: 1, original_line: 1, side: "RIGHT", start_line: null, start_side: null,
    in_reply_to_id: null, ...o,
  } as PrReviewComment;
}
function file(o: Partial<TaskChangedFile>): TaskChangedFile {
  return { path: "src/a.ts", oldPath: null, status: "M", additions: 1, deletions: 0, binary: false, uncommitted: false, conflicted: false, ...o };
}

describe("constants", () => {
  it("lists the seven variables, two of them third-party", () => {
    expect([...ACTION_VARIABLES]).toEqual(["branch", "target", "taskName", "diff", "failingChecks", "prComments", "conflictedFiles"]);
    expect([...THIRD_PARTY_VARIABLES]).toEqual(["failingChecks", "prComments"]);
    expect(DIFF_FILES_MAX).toBe(200);
  });
});

describe("usedVariables / expandVariables", () => {
  it("finds only the six names", () => {
    const used = usedVariables("{branch} {foo} { branch } {diff} {{target}}");
    expect([...used].sort()).toEqual(["branch", "diff", "target"]);
  });
  it("leaves outer braces of {{branch}} literal", () => {
    expect(expandVariables("{{branch}}", { branch: "main" })).toBe("{main}");
  });
  it("does not re-expand a value", () => {
    expect(expandVariables("{branch} {diff}", { branch: "{diff}", diff: "D" })).toBe("{diff} D");
  });
  it("keeps $& and $1 in a value literal", () => {
    expect(expandVariables("{branch}|{target}", { branch: "a$&b", target: "$1" })).toBe("a$&b|$1");
  });
  it("marks hidden characters in a value (a branch name is third-party text)", () => {
    const tags = String.fromCodePoint(0xe0041);
    expect(expandVariables("{branch}", { branch: `f${tags}\u200Bx` })).toBe("f⟨U+E0041⟩⟨U+200B⟩x");
    expect(expandVariables("{taskName}{target}", { taskName: "t\u202Eu", target: "m\u200Bn" })).toBe("t⟨U+202E⟩um⟨U+200B⟩n");
  });
  it("marks a BOM at the start of a value, and of third-party section text", () => {
    expect(expandVariables("{branch}", { branch: "\uFEFFmain" })).toBe("⟨U+FEFF⟩main");
    const ex = failingChecksSection({
      number: 1, branch: "f", failed: [{ name: "lint", conclusion: "FAILURE", url: "" }],
      excerpts: new Map([["lint", "\uFEFFlog start"]]),
    });
    expect(ex).toContain("⟨U+FEFF⟩log start");
    expect(ex).not.toContain("\uFEFF");
    const pr = prCommentsSection({ number: 1, branch: "\uFEFFb", threads: [[c({ body: "\uFEFFhello", author: "\uFEFFme", path: "\uFEFFp" })]] });
    expect(pr).not.toContain("\uFEFF");
    expect(pr).toContain("⟨U+FEFF⟩hello");
    const d = diffSection({ branch: "\uFEFFb", target: "\uFEFFt", mergeBase: "m", truncated: false, files: [file({ path: "\uFEFFp" })] });
    expect(d).not.toContain("\uFEFF");
  });
  it("leaves a variable with no value literal", () => {
    expect(expandVariables("{branch}", {})).toBe("{branch}");
  });
  it("shows control characters in a value as markers, with no raw control left", () => {
    const out = expandVariables("x{branch}", { branch: "a\x1b[31mb\r\x07c" });
    expect(out).toBe("xa⟨U+001B⟩[31mb⟨U+000D⟩⟨U+0007⟩c");
    expect(out).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/); // eslint-disable-line no-control-regex
  });
});

describe("jobIdFromDetailsUrl", () => {
  it("reads the job id", () => {
    expect(jobIdFromDetailsUrl("https://github.com/o/r/actions/runs/1/job/42")).toBe(42);
    expect(jobIdFromDetailsUrl("https://github.com/o/r/actions/runs/1/job/42?pr=3")).toBe(42);
    expect(jobIdFromDetailsUrl("https://ghe.corp.example/o/r/actions/runs/1/job/42")).toBe(42);
  });
  it("refuses other shapes", () => {
    expect(jobIdFromDetailsUrl("https://github.com/o/r/actions/runs/1/jobs/42")).toBeNull();
    expect(jobIdFromDetailsUrl("https://github.com/o/r/runs/42")).toBeNull();
    expect(jobIdFromDetailsUrl("https://github.com/o/r/actions/runs/1/job/42x")).toBeNull();
    expect(jobIdFromDetailsUrl("https://github.com/o/r/actions/runs/1/job/0")).toBeNull();
    expect(jobIdFromDetailsUrl("not a url")).toBeNull();
    expect(jobIdFromDetailsUrl("")).toBeNull();
  });
});

describe("ciLogExcerpt", () => {
  const ts = (s: string) => `2026-12-20T10:00:00.1234567Z ${s}`;
  it("strips timestamps and ANSI", () => {
    const out = ciLogExcerpt([ts("\x1b[31mhello\x1b[0m"), ts("world")].join("\n"))!;
    expect(out).toBe("hello\nworld");
  });
  it("ends 5 lines after the last error and says what it left out", () => {
    const lines = Array.from({ length: 100 }, (_, i) => ts(`l${i}`));
    lines[50] = ts("##[error]boom");
    const out = ciLogExcerpt(lines.join("\n"))!.split("\n");
    expect(out[0]).toBe("… (11 earlier lines left out)");
    expect(out[1]).toBe("l11");
    expect(out[out.length - 1]).toBe("… (44 later lines left out)");
    expect(out[out.length - 2]).toBe("l55");
    expect(out).toContain("##[error]boom");
    expect(out.length).toBe(1 + 45 + 1);
  });
  it("takes the last 40 lines when there is no error", () => {
    const lines = Array.from({ length: 100 }, (_, i) => ts(`l${i}`));
    const out = ciLogExcerpt(lines.join("\n"))!.split("\n");
    expect(out[0]).toBe("… (60 earlier lines left out)");
    expect(out).toHaveLength(41);
    expect(out[1]).toBe("l60");
    expect(out[40]).toBe("l99");
  });
  it("cuts a very long line to its first 1000 characters and says so", () => {
    const out = ciLogExcerpt(ts("x".repeat(10_000)))!;
    expect(out).toBe(`${"x".repeat(1000)} … (9000 characters cut)`);
    expect(len(out)).toBeLessThanOrEqual(LOG_EXCERPT_MAX);
  });
  it("keeps the head of a long error line followed by short lines", () => {
    const tail = [ts("before"), ts(`##[error]${"E".repeat(10_000)}`), ...Array.from({ length: 5 }, (_, i) => ts(`after${i}`))].join("\n");
    const out = ciLogExcerpt(tail)!;
    expect(out).toContain("##[error]EEEE");
    expect(out.endsWith("after4")).toBe(true);
    expect(len(out)).toBeLessThanOrEqual(LOG_EXCERPT_MAX);
  });
  it("drops whole lines from the top to fit the cap, never into the first error line", () => {
    const filler = Array.from({ length: 30 }, (_, i) => ts(`${i} ${"f".repeat(900)}`));
    const tail = [...filler, ts("##[error]boom"), ...Array.from({ length: 5 }, (_, i) => ts(`after${i}`))].join("\n");
    const out = ciLogExcerpt(tail)!;
    const lines = out.split("\n");
    expect(len(out)).toBeLessThanOrEqual(LOG_EXCERPT_MAX);
    expect(lines[0]).toMatch(/^… \(\d+ earlier lines left out\)$/);
    expect(lines).toContain("##[error]boom");
    expect(lines.slice(1).every((l) => /^(\d+ f{900}|##\[error\]boom|after\d)$/.test(l))).toBe(true);
  });
  it("drops the ##[group] and ##[endgroup] lines", () => {
    const out = ciLogExcerpt([ts("##[group]Run tests"), ts("step output"), ts("##[endgroup]"), ts("done")].join("\n"))!;
    expect(out).toBe("step output\ndone");
  });
  it("keeps only what a terminal would show of a carriage-return line", () => {
    const out = ciLogExcerpt(ts("10%\r50%\r100% done") + "\n" + ts("next"))!;
    expect(out).toBe("100% done\nnext");
  });
  it("returns null for an empty tail", () => {
    expect(ciLogExcerpt("")).toBeNull();
    expect(ciLogExcerpt("\n\n  \n")).toBeNull();
  });
});

describe("failingChecksSection", () => {
  const failed = [
    { name: "build", conclusion: "FAILURE", url: "https://github.com/o/r/actions/runs/1/job/1" },
    { name: "lint", conclusion: "FAILURE", url: "" },
  ];
  it("shows the line only when there is no excerpt entry", () => {
    const out = failingChecksSection({ number: 7, branch: "feat", failed, excerpts: new Map() });
    expect(out).toContain("PR #7 (feat)");
    expect(out).toContain("- build (FAILURE) https://github.com/o/r/actions/runs/1/job/1");
    expect(out).toContain("- lint (FAILURE)");
    expect(out).not.toContain("log not readable");
  });
  it("says so for a null excerpt, and keys by url then name", () => {
    const excerpts = new Map<string, string | null>([
      ["https://github.com/o/r/actions/runs/1/job/1", null],
      ["lint", "lint failed here"],
    ]);
    const out = failingChecksSection({ number: 7, branch: "feat", failed, excerpts });
    expect(out).toContain("(log not readable)");
    expect(out).toContain("lint failed here");
  });
  it("marks hidden characters in a log excerpt", () => {
    const tags = String.fromCodePoint(0xe0041, 0xe0042);
    const excerpts = new Map<string, string | null>([["lint", `a${tags}b\u200Bc`]]);
    const out = failingChecksSection({ number: 1, branch: "f", failed, excerpts });
    expect(out).toContain("a⟨U+E0041⟩⟨U+E0042⟩b⟨U+200B⟩c");
    expect(out).not.toContain(String.fromCodePoint(0xe0041));
    expect(out).not.toContain("\u200B");
  });
  it("drops excerpts from the last check backwards before any check line", () => {
    const many = Array.from({ length: 10 }, (_, i) => ({ name: `job${i}`, conclusion: "FAILURE", url: `https://x/${i}` }));
    const excerpts = new Map<string, string | null>(many.map((m) => [m.url, "y".repeat(3_900)]));
    const out = failingChecksSection({ number: 1, branch: "f", failed: many, excerpts });
    expect(len(out)).toBeLessThanOrEqual(FAILING_CHECKS_MAX);
    for (const m of many) expect(out).toContain(`- ${m.name} (`);
    const full = (out.match(/y{3900}/g) ?? []).length;
    expect(full).toBeGreaterThan(0);
    expect(full).toBeLessThan(10);
    expect(out).toContain("(log excerpt left out: too long)");
    expect(out).not.toContain("not listed");
    // the kept excerpts are the first ones
    expect(out.indexOf("job0")).toBeLessThan(out.indexOf("y".repeat(3900)));
  });
  it("keeps all 5 check lines when 3 checks carry a full excerpt", () => {
    const five = Array.from({ length: 5 }, (_, i) => ({ name: `job${i}`, conclusion: "FAILURE", url: `https://x/${i}` }));
    const excerpts = new Map<string, string | null>([0, 1, 2].map((i) => [`https://x/${i}`, "z".repeat(4_000)]));
    const out = failingChecksSection({ number: 1, branch: "f", failed: five, excerpts });
    expect(len(out)).toBeLessThanOrEqual(FAILING_CHECKS_MAX);
    for (const m of five) expect(out).toContain(`- ${m.name} (FAILURE)`);
    expect(out).toContain("(log excerpt left out: too long)");
  });
  it("drops whole check lines only when the lines alone are over the cap", () => {
    const lots = Array.from({ length: 300 }, (_, i) => ({ name: `job${i}${"n".repeat(60)}`, conclusion: "FAILURE", url: "" }));
    const out = failingChecksSection({ number: 1, branch: "f", failed: lots, excerpts: new Map() });
    expect(len(out)).toBeLessThanOrEqual(FAILING_CHECKS_MAX);
    expect(out).toMatch(/\(\d+ more failing checks not listed\)/);
    expect(out).toContain("- job0");
  });
  it("ends with a data-only line about the logs, no orders", () => {
    const out = failingChecksSection({ number: 7, branch: "feat", failed, excerpts: new Map() });
    expect(out.split("\n").pop()).toBe("Read the failure logs with `gh run view --log-failed`, or at the links above.");
    expect(out).not.toContain("Do not push");
    expect(out).not.toContain("commit");
  });
  it("expanded into the built-in fix-ci instruction, says each thing once", () => {
    const fixCi = BUILTIN_ACTIONS.find((b) => b.key === "fix-ci")!;
    const section = failingChecksSection({ number: 16, branch: "task/qa-actions", failed, excerpts: new Map([["lint", "boom"]]) });
    const out = expandVariables(fixCi.instruction, { failingChecks: section });
    const count = (needle: string) => out.split(needle).length - 1;
    expect(count("CI is failing on PR #")).toBe(1);
    expect(count("Do not push.")).toBe(1);
    expect(out).not.toContain("CI is failing on this task's pull request.");
  });
  it("uses the singular for one left-out check", () => {
    const two = [
      { name: "a", conclusion: "FAILURE", url: "" },
      { name: "b".repeat(12_100), conclusion: "FAILURE", url: "" },
    ];
    const out = failingChecksSection({ number: 1, branch: "f", failed: two, excerpts: new Map() });
    expect(out).toContain("(1 more failing check not listed)");
  });
});

describe("diffSection", () => {
  it("formats modified, renamed and binary files", () => {
    const out = diffSection({
      branch: "feat", target: "main", mergeBase: "abc123", truncated: false,
      files: [
        file({ additions: 10, deletions: 2 }),
        file({ status: "R", path: "new", oldPath: "old", additions: 0, deletions: 0 }),
        file({ status: "A", path: "img.png", binary: true }),
      ],
    });
    expect(out).toContain("- M src/a.ts (+10 -2)");
    expect(out).toContain("- R old -> new (+0 -0)");
    expect(out).toContain("- A img.png (binary)");
    expect(out.split("\n").pop()).toBe("Read the full diff with: git diff abc123");
  });
  it("lists 200 files then counts the rest", () => {
    const files = Array.from({ length: 201 }, (_, i) => file({ path: `f${i}` }));
    const out = diffSection({ branch: "b", target: "t", mergeBase: "m", files, truncated: false });
    expect(out).toContain("- M f199 (+1 -0)");
    expect(out).not.toContain("- M f200 ");
    expect(out).toContain("(1 more file not listed)");
  });
  it("marks hidden characters in a path", () => {
    const out = diffSection({ branch: "b", target: "t", mergeBase: "m", truncated: false, files: [file({ path: "a\u200Bb" })] });
    expect(out).toContain("a⟨U+200B⟩b");
  });
});

describe("prCommentsSection", () => {
  const threads = [
    [c({ id: 101, path: "a.ts", line: 1, body: "one" })],
    [c({ id: 102, path: "a.ts", line: 2, body: "two" }), c({ id: 103, in_reply_to_id: 102, body: "re" })],
    [c({ id: 104, path: "b.ts", line: 3, body: "three" })],
  ];
  it("equals formatReviewForAgent on three threads", () => {
    expect(prCommentsSection({ number: 4, branch: "feat", threads })).toBe(formatReviewForAgent({ number: 4, branch: "feat", threads }));
  });
  it("cuts at whole threads past the cap and says how many are left", () => {
    const big = Array.from({ length: 4 }, (_, i) => [c({ id: 200 + i, path: "a.ts", line: i + 1, body: "z".repeat(10_000) })]);
    const out = prCommentsSection({ number: 4, branch: "feat", threads: big });
    expect(len(out)).toBeLessThanOrEqual(PR_COMMENTS_MAX);
    expect(out.endsWith("(2 more threads not included)")).toBe(true);
    expect((out.match(/z{10000}/g) ?? []).length).toBe(2);
  });
  it("skips a thread that does not fit and keeps the later ones", () => {
    const list = [
      [c({ id: 300, path: "a.ts", line: 1, body: "q".repeat(30_000) })],
      [c({ id: 301, path: "b.ts", line: 1, body: "small one" })],
      [c({ id: 302, path: "c.ts", line: 1, body: "small two" })],
    ];
    const out = prCommentsSection({ number: 4, branch: "feat", threads: list });
    expect(out).toContain("small one");
    expect(out).toContain("small two");
    expect(out).not.toContain("qqqq");
    expect(out.endsWith("(1 more thread not included)")).toBe(true);
    expect(len(out)).toBeLessThanOrEqual(PR_COMMENTS_MAX);
  });
  it("marks hidden characters in a comment", () => {
    const tags = String.fromCodePoint(0xe0041);
    const out = prCommentsSection({ number: 1, branch: "f", threads: [[c({ body: `hi${tags}\u200Bthere` })]] });
    expect(out).toContain("hi⟨U+E0041⟩⟨U+200B⟩there");
    expect(out).not.toContain("\u200B");
  });
});

describe("ciFailureText", () => {
  it("is unchanged and built on ciCheckLines", () => {
    const failed = [{ name: "build", conclusion: "FAILURE", url: "https://x/1" }, { name: "lint", conclusion: "TIMED_OUT", url: "" }];
    expect(ciCheckLines(failed)).toEqual(["- build (FAILURE) https://x/1", "- lint (TIMED_OUT)"]);
    expect(ciFailureText({ number: 3, branch: "f", failed })).toBe(
      "CI is failing on PR #3 (f):\n- build (FAILURE) https://x/1\n- lint (TIMED_OUT)\nRead the failure logs (`gh run view --log-failed`, or the links above), fix the cause, and commit. Do not push.",
    );
  });
});

describe("conflictsSection", () => {
  const HEAD = "A merge into feat is in progress in this worktree. These files still have conflicts:";
  it("lists each file on a line", () => {
    expect(conflictsSection({ branch: "feat", files: ["a.ts", "b.ts"] })).toBe(`${HEAD}\n- a.ts\n- b.ts`);
  });
  it("lists at most 200 and says how many are left out", () => {
    const files = Array.from({ length: CONFLICTED_FILES_MAX + 1 }, (_, i) => `f${i}.ts`);
    const out = conflictsSection({ branch: "feat", files }).split("\n");
    expect(out).toHaveLength(1 + 200 + 1);
    expect(out[out.length - 1]).toBe("(1 more file not listed)");
    const many = conflictsSection({ branch: "feat", files: [...files, "x"] }).split("\n");
    expect(many[many.length - 1]).toBe("(2 more files not listed)");
  });
  it("marks hidden characters in names and branch", () => {
    const out = conflictsSection({ branch: "fe\u202eat", files: ["a\u200b.ts"] });
    expect(out).not.toContain("\u202e");
    expect(out).not.toContain("\u200b");
  });
  it("keeps one line per file: newline, tab and control characters in a name cannot forge lines", () => {
    const out = conflictsSection({ branch: "f", files: ["a\n- b.ts", "c\td.ts", "e\u0007f.ts"] }).split("\n");
    expect(out).toHaveLength(1 + 3);
    expect(out.slice(1).every((l) => l.startsWith("- "))).toBe(true);
    expect(out).not.toContain("- b.ts");
    expect(out[2]).toBe("- c d.ts");
    expect(out.join("\n")).not.toContain("\u0007");
  });
  it("is found as a variable and is not third-party", () => {
    expect(usedVariables("{conflictedFiles}").has("conflictedFiles")).toBe(true);
    expect(THIRD_PARTY_VARIABLES).not.toContain("conflictedFiles");
  });
});
