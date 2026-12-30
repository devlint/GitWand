import { describe, expect, it } from "vitest";
import { ciFailureText, openPrText, secretsFixText } from "../agentWorkText";

const failed = [
  { name: "build", conclusion: "TIMED_OUT", url: "" },
  { name: "lint", conclusion: "FAILURE", url: "https://x/1" },
];

describe("agentWorkText", () => {
  it("ciFailureText lists the failed checks", () => {
    const t = ciFailureText({ number: 14, branch: "task/x", failed });
    expect(t).toBe(
      [
        "CI is failing on PR #14 (task/x):",
        "- build (TIMED_OUT)",
        "- lint (FAILURE) https://x/1",
        "Read the failure logs (`gh run view --log-failed`, or the links above), fix the cause, and commit. Do not push.",
      ].join("\n"),
    );
    expect(t.endsWith("\n")).toBe(false);
  });

  it("secretsFixText names file, line and pattern only", () => {
    const finding = { file: "a.ts", line: 3, patternId: "aws_access_key_id", severity: "high", redactedExcerpt: "AKI…NOP" };
    const t = secretsFixText([finding]);
    expect(t).toBe(
      [
        "The secrets scan found secrets in the staged changes:",
        "- a.ts:3 (aws_access_key_id)",
        "Remove each secret from the code (read it from the environment or a secrets store instead), unstage nothing else, and do not commit.",
      ].join("\n"),
    );
    expect(t).not.toContain("AKI");
  });

  it("secretsFixText keeps the given order", () => {
    expect(
      secretsFixText([
        { file: "z.ts", line: 9, patternId: "p2" },
        { file: "a.ts", line: 1, patternId: "p1" },
      ]),
    ).toBe(
      [
        "The secrets scan found secrets in the staged changes:",
        "- z.ts:9 (p2)",
        "- a.ts:1 (p1)",
        "Remove each secret from the code (read it from the environment or a secrets store instead), unstage nothing else, and do not commit.",
      ].join("\n"),
    );
  });

  it("ciFailureText with no failed check is the header and the instruction", () => {
    expect(ciFailureText({ number: 3, branch: "b", failed: [] })).toBe(
      "CI is failing on PR #3 (b):\nRead the failure logs (`gh run view --log-failed`, or the links above), fix the cause, and commit. Do not push.",
    );
  });

  it("openPrText, ready and draft", () => {
    expect(openPrText({ branch: "task/x", base: "main", draft: false })).toBe(
      "Open a pull request for branch task/x into main: push the branch first if needed, use the repository's pull request template if it has one, and write the title and body from the branch's commits. Use `gh pr create`.",
    );
    expect(openPrText({ branch: "task/x", base: "main", draft: true })).toContain("into main as a draft:");
  });
});
