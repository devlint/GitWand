/**
 * v3.7.0 (Task 6) — Single, composable GitWand-managed pre-commit hook script.
 *
 * `.git/hooks/pre-commit` can hold exactly one script. Before this module, the v3.5.0 secrets
 * hook (`utils/secretsHook.ts`) unconditionally OWNED that path via
 * `gitHookCreate(cwd, "pre-commit", buildSecretsHookScript())`, which overwrites whatever is
 * there. A second, independent "Commit Review" reminder hook cannot coexist at the same path
 * without one clobbering the other — so this module builds ONE script that can carry either or
 * both sections, each marked by parseable boundary comments.
 *
 * The secrets section keeps the v3.5.0 invocation (`npx --no-install @gitwand/cli scan --staged
 * --strict --json`) and reads its JSON output: do not change either without updating the CLI's
 * `scan` command in lockstep.
 *
 * The review section is WARN-ONLY: review state lives in the app's `localStorage` (the
 * established per-repo client-state pattern — see `usePrCache`/`useAiTasks`), which a shell hook
 * has no way to read. It always exits 0; it only prints a reminder that GitWand's Commit Review
 * did not run for a commit made from the terminal. Making this enforcing would need either an
 * on-disk state file (a new Tauri command — `.git/…` writes must go through `safe_repo_path`,
 * which rejects a linked worktree's real gitdir) or a real `@gitwand/cli review` subcommand — both
 * explicitly out of scope for this PR (plan decision D10).
 */
import { SECRETS_HOOK_MARKER, isSecretsHookScript } from "./secretsHook";

export const GITWAND_HOOK_MARKER = "# gitwand-hook v2";

export interface HookSections {
  secrets: boolean;
  review: boolean;
}

const SECRETS_SECTION_START = "# >>> gitwand:secrets";
const SECRETS_SECTION_END = "# <<< gitwand:secrets";
const REVIEW_SECTION_START = "# >>> gitwand:review";
const REVIEW_SECTION_END = "# <<< gitwand:review";

/**
 * Blocks on any failure, but announces secrets only when the scan reported some. The exit code
 * cannot tell the two apart: `npx` exits 1 when the CLI is not installed, as `--strict` does on
 * findings. A finding always carries `"patternId"` in the CLI's JSON output.
 */
function secretsSectionLines(): string[] {
  return [
    SECRETS_SECTION_START,
    'gitwand_scan="$(npx --no-install @gitwand/cli scan --staged --strict --json)" || {',
    "  printf '%s\\n' \"$gitwand_scan\"",
    '  case "$gitwand_scan" in',
    "    *'\"patternId\"'*)",
    '      echo "GitWand: potential secrets in staged changes (see above). Commit blocked." ;;',
    "    *)",
    '      echo "GitWand: the secrets scan could not run, so nothing was checked. Commit blocked."',
    '      echo "If the GitWand CLI is missing: npm install --save-dev @gitwand/cli (or npm install -g @gitwand/cli)" ;;',
    "  esac",
    '  echo "Bypass once with: git commit --no-verify"',
    "  exit 1",
    "}",
    SECRETS_SECTION_END,
  ];
}

/**
 * Warn-only, never exits non-zero, so a commit is never blocked by this section. LOW fix
 * (PR3 verifier pass): the reminder used to claim "this commit was made from the terminal",
 * but the hook fires for any `git commit` that reaches this script, including a commit made
 * from GitWand's own GUI without `--no-verify` (harmless there since a successful GUI commit
 * discards hook stdout, but the wording was still factually wrong). Worded generically instead
 * of assuming the commit's origin.
 */
function reviewSectionLines(): string[] {
  return [
    REVIEW_SECTION_START,
    "# GitWand Commit Review is warn-only: review state lives in the app's local storage,",
    "# which a shell hook cannot read. This section never blocks the commit.",
    'echo "GitWand: commit review did not run for this commit."',
    REVIEW_SECTION_END,
  ];
}

/** Builds the composable pre-commit hook script installed via `gitHookCreate(cwd, "pre-commit", ...)`. */
export function buildGitwandHookScript(sections: HookSections): string {
  const lines: string[] = ["#!/usr/bin/env bash", `${GITWAND_HOOK_MARKER} — do not edit; managed by GitWand`];
  if (sections.secrets) lines.push(...secretsSectionLines());
  if (sections.review) lines.push(...reviewSectionLines());
  lines.push("");
  return lines.join("\n");
}

/**
 * Detects which GitWand-managed sections are installed in `content`.
 *
 * - A v2 composable script (has `GITWAND_HOOK_MARKER`): sections reported per the presence of
 *   their boundary comments.
 * - A v1 secrets-only script (`SECRETS_HOOK_MARKER`, no v2 marker) — migration detection only:
 *   reported as `{ secrets: true, review: false }`.
 * - Anything else (a foreign/unrelated hook, or no hook at all): `null`.
 */
export function parseGitwandHookSections(content: string): HookSections | null {
  if (content.includes(GITWAND_HOOK_MARKER)) {
    return {
      secrets: content.includes(SECRETS_SECTION_START) && content.includes(SECRETS_SECTION_END),
      review: content.includes(REVIEW_SECTION_START) && content.includes(REVIEW_SECTION_END),
    };
  }

  // Migration detection only — see `secretsHook.ts`'s deprecation note. An installed v1 script
  // must still be recognized as "secrets on, review off" until it's reinstalled as v2.
  if (isSecretsHookScript(content)) {
    return { secrets: true, review: false };
  }

  return null;
}

// Re-exported so call sites that only need to detect a legacy v1 script don't have to import
// from both modules.
export { SECRETS_HOOK_MARKER };

/**
 * v3.7.0 review-round fix (finding #7): classifies WHAT is installed at
 * `.git/hooks/pre-commit`, distinguishing a foreign (non-GitWand) script from
 * no hook at all. Before this, `parseGitwandHookSections` returning `null`
 * for both cases meant a hand-written pre-commit hook looked identical to an
 * empty hooks directory in the UI, and `writeGitwandHook` would silently
 * OVERWRITE that foreign script on Install with no distinct warning.
 */
export type PreCommitHookKind = "none" | "gitwand" | "foreign";

export interface PreCommitHookState {
  kind: PreCommitHookKind;
  sections: HookSections;
}

/**
 * `content === null` means "unreadable or absent". A non-empty script that
 * `parseGitwandHookSections` does not recognize is "foreign": GitWand would
 * OVERWRITE it on install, so the UI must say so specifically rather than
 * showing the same "nothing installed" state as an empty hooks dir.
 */
export function classifyPreCommitHook(content: string | null): PreCommitHookState {
  const NO_SECTIONS: HookSections = { secrets: false, review: false };

  if (content === null || content.trim() === "") {
    return { kind: "none", sections: NO_SECTIONS };
  }

  const parsed = parseGitwandHookSections(content);
  if (parsed !== null) {
    return { kind: "gitwand", sections: parsed };
  }

  return { kind: "foreign", sections: NO_SECTIONS };
}
