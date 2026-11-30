/**
 * useCommitTemplates — named commit message templates (v2.12).
 *
 * Templates are stored in AppSettings.commitTemplates. They can be applied
 * from a picker button in the commit panel, or via the "/" autocomplete in the
 * subject field.
 *
 * The subject field supports a ${cursor} placeholder — when a template is
 * applied, the caller positions the input caret at that offset.
 */

import { computed } from "vue";
import { loadSettings, saveSettings, type CommitTemplate } from "./useSettings";
import { readCommitTemplate } from "../utils/backend";
import { t } from "./useI18n";

// ─── helpers ─────────────────────────────────────────────────────────────────

function uuid(): string {
  return crypto.randomUUID();
}

// ─── read ─────────────────────────────────────────────────────────────────────

export function allTemplates(): CommitTemplate[] {
  return loadSettings().commitTemplates;
}

export function findTemplate(id: string): CommitTemplate | undefined {
  return loadSettings().commitTemplates.find((t) => t.id === id);
}

// ─── write ────────────────────────────────────────────────────────────────────

/** Add a new template. Returns the generated id. */
export function addTemplate(template: Omit<CommitTemplate, "id">): string {
  const id = uuid();
  const s = loadSettings();
  s.commitTemplates = [...s.commitTemplates, { ...template, id }];
  saveSettings(s);
  return id;
}

/** Update fields on an existing template. */
export function updateTemplate(id: string, patch: Partial<Omit<CommitTemplate, "id">>): void {
  const s = loadSettings();
  s.commitTemplates = s.commitTemplates.map((t) => (t.id === id ? { ...t, ...patch } : t));
  saveSettings(s);
}

/** Remove a template by id. */
export function removeTemplate(id: string): void {
  const s = loadSettings();
  s.commitTemplates = s.commitTemplates.filter((t) => t.id !== id);
  saveSettings(s);
}

/**
 * Where `git commit --cleanup=scissors` cuts `content` (git's
 * `wt_status_locate_end`): at the first line that is exactly the scissors
 * line, its line ending included; the whole length when there is none.
 */
function scissorsEnd(content: string, prefix: string): number {
  const line = `\n${prefix} ------------------------ >8 ------------------------\n`;
  if (content.startsWith(line.slice(1))) return 0;
  const at = content.indexOf(line);
  return at < 0 ? content.length : at + 1;
}

/**
 * Import the repo's git commit.template file as a new GitWand template.
 * The backend resolves the path from git config and reads the file.
 * No-op if commit.template is not configured.
 * Throws if the file cannot be read.
 */
export async function importFromGitMessage(cwd: string): Promise<string | null> {
  const template = await readCommitTemplate(cwd);
  if (template === null) return null;

  // Parse: first non-comment, non-empty line = subject; rest = body
  // CRLF too (a template saved on Windows). As `git commit` cleans an
  // edited template: `scissors` (or `commit.verbose`) cuts at the scissors
  // line, `strip` drops the lines starting with the repo's comment prefix
  // (`#` unless `core.commentChar` says otherwise); `whitespace` and
  // `verbatim` keep them, and so does `auto` (no prefix).
  const { commentPrefix: prefix, cleanup, verbose } = template;
  const content =
    (cleanup === "scissors" || verbose) && prefix !== null
      ? template.content.slice(0, scissorsEnd(template.content, prefix))
      : template.content;
  const lines = content
    .split(/\r?\n/)
    .filter((l) => cleanup !== "strip" || prefix === null || !l.startsWith(prefix));
  // Whitespace as git's cleanup counts it: space, tab, CR, LF only (a no-break
  // space or a vertical tab is text it keeps).
  const isBlank = (l: string) => /^[ \t\r\n]*$/.test(l);
  const trimEndGit = (l: string) => l.replace(/[ \t\r\n]+$/, "");
  const nonEmpty = lines.findIndex((l) => !isBlank(l));
  // `verbatim` keeps trailing whitespace, on the subject too.
  const subject = nonEmpty < 0 ? "" : cleanup === "verbatim" ? lines[nonEmpty] : trimEndGit(lines[nonEmpty]);
  // The body as git's cleanup leaves it: except in `verbatim`, trailing
  // whitespace goes and runs of blank lines become one; indentation stays.
  // Blank lines around it go in every mode: it fills a field of its own.
  let bodyLines = lines.slice(nonEmpty + 1);
  if (cleanup !== "verbatim") {
    bodyLines = bodyLines
      .map(trimEndGit)
      .filter((l, i, all) => l !== "" || i === 0 || all[i - 1] !== "");
  }
  while (bodyLines.length > 0 && isBlank(bodyLines[0])) bodyLines.shift();
  while (bodyLines.length > 0 && isBlank(bodyLines[bodyLines.length - 1])) bodyLines.pop();
  const body = bodyLines.join("\n");

  const id = addTemplate({
    name: t("settings.git.templateImportedName"),
    subject,
    body,
  });
  return id;
}

// ─── composable ──────────────────────────────────────────────────────────────

export function useCommitTemplates() {
  const templates = computed(() => allTemplates());

  return {
    templates,
    add:            addTemplate,
    update:         updateTemplate,
    remove:         removeTemplate,
    importFromGit:  importFromGitMessage,
  };
}
