/**
 * agentWorkText.ts: the fixed English texts the workspace pastes to a task's
 * agent (failing CI, secrets to remove, open the PR). Pure. No trailing
 * newline: the send service trims and sanitises. The secrets text carries file,
 * line and pattern id only, never the excerpt.
 */
import type { SecretFinding } from "../utils/backend";
import type { FailedCheck } from "./usePrStanding";

/** The `- name (conclusion) url` line of each failed check. */
export function ciCheckLines(failed: readonly FailedCheck[]): string[] {
  return failed.map((c) => `- ${c.name} (${c.conclusion})${c.url ? ` ${c.url}` : ""}`);
}

export function ciFailureText(i: { number: number; branch: string; failed: readonly FailedCheck[] }): string {
  const lines = ciCheckLines(i.failed);
  return [
    `CI is failing on PR #${i.number} (${i.branch}):`,
    ...lines,
    "Read the failure logs (`gh run view --log-failed`, or the links above), fix the cause, and commit. Do not push.",
  ].join("\n");
}

export function secretsFixText(findings: readonly Pick<SecretFinding, "file" | "line" | "patternId">[]): string {
  return [
    "The secrets scan found secrets in the staged changes:",
    ...findings.map((f) => `- ${f.file}:${f.line} (${f.patternId})`),
    "Remove each secret from the code (read it from the environment or a secrets store instead), unstage nothing else, and do not commit.",
  ].join("\n");
}

export function openPrText(i: { branch: string; base: string; draft: boolean }): string {
  return `Open a pull request for branch ${i.branch} into ${i.base}${i.draft ? " as a draft" : ""}: push the branch first if needed, use the repository's pull request template if it has one, and write the title and body from the branch's commits. Use \`gh pr create\`.`;
}
