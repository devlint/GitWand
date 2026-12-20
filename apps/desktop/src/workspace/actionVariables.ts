/**
 * actionVariables.ts: the variables of an action's instruction ({branch},
 * {diff}, ...), the sections some of them expand to, and their size caps.
 * Pure. Text written by others (review comments, CI names and logs, file
 * paths) goes through `markInvisible` before it is placed in the instruction,
 * so a hidden character shows as a visible marker and never reaches the agent
 * unseen. Inserted values are `sanitizeForPaste`d.
 */
import type { PrReviewComment } from "../utils/backend-pr";
import type { TaskChangedFile } from "../utils/backend-task-changes";
import { markInvisible } from "./actionFile";
import { formatReviewForAgent, sanitizeForPaste } from "./agentReviewText";
import { ciCheckLines } from "./agentWorkText";
import type { FailedCheck } from "./usePrStanding";

export const ACTION_VARIABLES = ["branch", "target", "taskName", "diff", "failingChecks", "prComments"] as const;
export type ActionVariable = (typeof ACTION_VARIABLES)[number];
/** Variables whose value is text written by others: the trust dialog flags them. */
export const THIRD_PARTY_VARIABLES: readonly ActionVariable[] = ["failingChecks", "prComments"];

export const INSTRUCTION_MAX = 64_000;
export const DIFF_FILES_MAX = 200;
export const FAILING_CHECKS_MAX = 12_000;
export const LOG_EXCERPT_MAX = 4_000;
export const LOGS_MAX = 3;
export const PR_COMMENTS_MAX = 24_000;

const VARIABLE_RE = new RegExp(`\\{(${ACTION_VARIABLES.join("|")})\\}`, "g");

export function usedVariables(text: string): Set<ActionVariable> {
  const out = new Set<ActionVariable>();
  for (const m of text.matchAll(VARIABLE_RE)) out.add(m[1] as ActionVariable);
  return out;
}

/** One pass: a value that looks like a variable is not expanded again. */
export function expandVariables(text: string, values: Partial<Record<ActionVariable, string>>): string {
  return text.replace(VARIABLE_RE, (whole, name: ActionVariable) => {
    const v = values[name];
    return v === undefined ? whole : sanitizeForPaste(v);
  });
}

const cps = (s: string) => [...s];

/** Text of a third party on one line: hidden characters marked, controls and newlines gone. */
function inlineMarked(s: string): string {
  return sanitizeForPaste(markInvisible(s.replace(/\r\n/g, "\n"))).replace(/[\n\t]/g, " ");
}

/** Multi-line text of a third party: hidden characters marked, CRLF folded. */
function blockMarked(s: string): string {
  return sanitizeForPaste(markInvisible(s.replace(/\r\n/g, "\n")));
}

/** The job id of a GitHub Actions job URL (`.../actions/runs/<run>/job/<id>`), on any host. */
export function jobIdFromDetailsUrl(url: string): number | null {
  let path: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    path = u.pathname;
  } catch {
    return null;
  }
  const m = /\/actions\/runs\/\d+\/job\/(\d+)\/?$/.exec(path);
  if (!m) return null;
  const id = Number(m[1]);
  return Number.isSafeInteger(id) ? id : null;
}

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
const LOG_TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
const EXCERPT_LINES = 40;
const AFTER_ERROR_LINES = 5;

/** The part of a job log tail worth showing: around the last `##[error]`, or its last lines. */
export function ciLogExcerpt(tail: string): string | null {
  const lines = tail
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.replace(ANSI, "").replace(LOG_TIMESTAMP, "").trimEnd());
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  while (lines.length > 0 && lines[0].trim() === "") lines.shift();
  if (lines.length === 0) return null;
  let lastError = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].includes("##[error]")) {
      lastError = i;
      break;
    }
  }
  const end = lastError >= 0 ? Math.min(lines.length, lastError + AFTER_ERROR_LINES + 1) : lines.length;
  const window = lines.slice(Math.max(0, end - EXCERPT_LINES), end).map((l) => {
    const c = cps(l);
    return c.length > LOG_EXCERPT_MAX ? c.slice(0, LOG_EXCERPT_MAX).join("") : l;
  });
  let text = window.join("\n");
  const all = cps(text);
  if (all.length > LOG_EXCERPT_MAX) text = all.slice(all.length - LOG_EXCERPT_MAX).join("");
  return text.trim() === "" ? null : text;
}

export function diffSection(i: {
  branch: string;
  target: string;
  mergeBase: string;
  files: readonly TaskChangedFile[];
  truncated: boolean;
}): string {
  const out = [`Changes on ${inlineMarked(i.branch)} against ${inlineMarked(i.target)}:`];
  if (i.files.length === 0) out.push("(no changed files)");
  for (const f of i.files.slice(0, DIFF_FILES_MAX)) {
    const name = f.status === "R" && f.oldPath ? `${inlineMarked(f.oldPath)} -> ${inlineMarked(f.path)}` : inlineMarked(f.path);
    out.push(`- ${f.status} ${name} ${f.binary ? "(binary)" : `(+${f.additions} -${f.deletions})`}`);
  }
  if (i.files.length > DIFF_FILES_MAX) out.push(`(${i.files.length - DIFF_FILES_MAX} more files not listed)`);
  if (i.truncated) out.push("(the file list is truncated)");
  out.push(`Read the full diff with: git diff ${sanitizeForPaste(i.mergeBase)}`);
  return out.join("\n");
}

/** `excerpts` is keyed by the check's details url, or its name when it has none. */
export function failingChecksSection(i: {
  number: number;
  branch: string;
  failed: readonly FailedCheck[];
  excerpts: ReadonlyMap<string, string | null>;
}): string {
  const head = `CI is failing on PR #${i.number} (${inlineMarked(i.branch)}):`;
  const foot = "Read the failure logs (`gh run view --log-failed`, or the links above), fix the cause, and commit. Do not push.";
  const blocks = i.failed.map((c) => {
    const marked: FailedCheck = { name: inlineMarked(c.name), conclusion: inlineMarked(c.conclusion), url: inlineMarked(c.url) };
    const block = [ciCheckLines([marked])[0]];
    const key = c.url || c.name;
    if (i.excerpts.has(key)) {
      const ex = i.excerpts.get(key);
      if (ex == null) block.push("  (log not readable)");
      else block.push("  Log excerpt:", ...blockMarked(ex).split("\n").map((l) => (l === "" ? "" : `    ${l}`)));
    }
    return block.join("\n");
  });
  const build = (n: number) => {
    const rest = blocks.length - n;
    return [head, ...blocks.slice(0, n), ...(rest > 0 ? [`(${rest} more failing checks not listed)`] : []), foot].join("\n");
  };
  let n = blocks.length;
  while (n > 0 && cps(build(n)).length > FAILING_CHECKS_MAX) n--;
  return build(n);
}

/** `formatReviewForAgent`, cut at whole threads. */
export function prCommentsSection(i: { number: number; branch: string; threads: PrReviewComment[][] }): string {
  const mark = (r: PrReviewComment): PrReviewComment => ({
    ...r,
    body: blockMarked(r.body),
    author: inlineMarked(r.author),
    path: inlineMarked(r.path),
  });
  const threads = i.threads.map((t) => t.map(mark));
  const branch = inlineMarked(i.branch);
  const build = (n: number) => {
    const rest = threads.length - n;
    const text = formatReviewForAgent({ number: i.number, branch, threads: threads.slice(0, n) });
    return rest > 0 ? `${text}\n(${rest} more thread${rest === 1 ? "" : "s"} not included)` : text;
  };
  let n = threads.length;
  while (n > 0 && cps(build(n)).length > PR_COMMENTS_MAX) n--;
  return build(n);
}
