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

export const ACTION_VARIABLES = ["branch", "target", "taskName", "diff", "failingChecks", "prComments", "conflictedFiles"] as const;
export type ActionVariable = (typeof ACTION_VARIABLES)[number];
/** Variables whose value is text written by others: the trust dialog flags them. */
export const THIRD_PARTY_VARIABLES: readonly ActionVariable[] = ["failingChecks", "prComments"];

export const INSTRUCTION_MAX = 64_000;
export const DIFF_FILES_MAX = 200;
export const FAILING_CHECKS_MAX = 12_000;
export const LOG_EXCERPT_MAX = 4_000;
export const LOGS_MAX = 3;
export const PR_COMMENTS_MAX = 24_000;
export const CONFLICTED_FILES_MAX = 200;

const VARIABLE_RE = new RegExp(`\\{(${ACTION_VARIABLES.join("|")})\\}`, "g");

export function usedVariables(text: string): Set<ActionVariable> {
  const out = new Set<ActionVariable>();
  for (const m of text.matchAll(VARIABLE_RE)) out.add(m[1] as ActionVariable);
  return out;
}

/**
 * One pass: a value that looks like a variable is not expanded again. Every
 * value is marked as well as sanitised: a branch name can come from a fork's
 * PR, so a hidden character in it must show. Marking is idempotent, so the
 * sections (already marked) pass through unchanged.
 */
export function expandVariables(text: string, values: Partial<Record<ActionVariable, string>>): string {
  return text.replace(VARIABLE_RE, (whole, name: ActionVariable) => {
    const v = values[name];
    return v === undefined ? whole : sanitizeForPaste(markInvisible(v, NO_BOM_SPARED));
  });
}

/** Values and third-party text are not files: a leading BOM is marked like any hidden character. */
const NO_BOM_SPARED = { keepBom: false } as const;

const cps = (s: string) => [...s];

/** Text of a third party on one line: hidden characters marked, controls and newlines gone. */
function inlineMarked(s: string): string {
  return sanitizeForPaste(markInvisible(s.replace(/\r\n/g, "\n"), NO_BOM_SPARED)).replace(/[\n\t]/g, " ");
}

/** Multi-line text of a third party: hidden characters marked, CRLF folded. */
function blockMarked(s: string): string {
  return sanitizeForPaste(markInvisible(s.replace(/\r\n/g, "\n"), NO_BOM_SPARED));
}

/**
 * The job id of a GitHub Actions job URL (`.../actions/runs/<run>/job/<id>`), on
 * any host. The owner/repo of the URL is NOT checked here (this function is
 * pure and only reads the id). The T9 caller MUST compare the URL's owner/repo
 * with the base repository before reading a log, and skip the check's excerpt
 * when they differ: otherwise a crafted details URL could attach another job's
 * log of that repository under a check's name.
 */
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
  return id > 0 && Number.isSafeInteger(id) ? id : null;
}

const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]/g; // eslint-disable-line no-control-regex
const LOG_TIMESTAMP = /^\uFEFF?\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z ?/;
const GROUP_LINE = /^##\[(end)?group\]/;
/** Lines before the last error, the error line included; and lines kept after it. */
const EXCERPT_LINES = 40;
const AFTER_ERROR_LINES = 5;
/** A line longer than this keeps its head (the error class, `file:line`) and says what was cut. */
export const LOG_LINE_MAX = 1_000;

function lineText(raw: string): string {
  // A progress line overwritten with \r shows its last segment, as in a terminal.
  const segs = raw.split("\r");
  let l = "";
  for (let i = segs.length - 1; i >= 0; i--) {
    if (segs[i] !== "") {
      l = segs[i];
      break;
    }
  }
  l = l.replace(ANSI, "").replace(LOG_TIMESTAMP, "").trimEnd();
  const c = cps(l);
  return c.length > LOG_LINE_MAX ? `${c.slice(0, LOG_LINE_MAX).join("")} … (${c.length - LOG_LINE_MAX} characters cut)` : l;
}

/**
 * The part of a job log tail worth showing: the lines up to the last
 * `##[error]` and 5 after it, or the last 40 lines. Whole lines only: when the
 * 4,000-code-point cap is hit (counted on this text, before marking and
 * indentation) lines go from the top, never past the first error line of the
 * window, then from the bottom. Dropped lines are said at the top or bottom.
 */
export function ciLogExcerpt(tail: string): string | null {
  const lines = tail
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((l) => !GROUP_LINE.test(l.replace(ANSI, "").replace(LOG_TIMESTAMP, "")))
    .map(lineText);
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
  let end = lastError >= 0 ? Math.min(lines.length, lastError + AFTER_ERROR_LINES + 1) : lines.length;
  let start = Math.max(0, (lastError >= 0 ? lastError + 1 : end) - EXCERPT_LINES);
  const render = () => {
    const out: string[] = [];
    if (start > 0) out.push(`… (${start} earlier lines left out)`);
    out.push(...lines.slice(start, end));
    if (end < lines.length) out.push(`… (${lines.length - end} later lines left out)`);
    return out.join("\n");
  };
  // Never drop the first error line of the window.
  let anchor = -1;
  for (let i = start; i < end; i++) {
    if (lines[i].includes("##[error]")) {
      anchor = i;
      break;
    }
  }
  const floor = anchor >= 0 ? anchor : end - 1;
  while (cps(render()).length > LOG_EXCERPT_MAX && start < floor) start++;
  while (cps(render()).length > LOG_EXCERPT_MAX && end - 1 > floor) end--;
  const text = render();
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
  if (i.files.length > DIFF_FILES_MAX) {
    const rest = i.files.length - DIFF_FILES_MAX;
    out.push(`(${rest} more file${rest === 1 ? "" : "s"} not listed)`);
  }
  if (i.truncated) out.push("(the file list is truncated)");
  out.push(`Read the full diff with: git diff ${sanitizeForPaste(i.mergeBase)}`);
  return out.join("\n");
}

const EXCERPT_LEFT_OUT = "  (log excerpt left out: too long)";

/**
 * `excerpts` is keyed by the check's details url, or its name when it has none.
 * Over the cap, excerpts go first (from the last check backwards), and only
 * then check lines, so the cheap lines survive.
 */
export function failingChecksSection(i: {
  number: number;
  branch: string;
  failed: readonly FailedCheck[];
  excerpts: ReadonlyMap<string, string | null>;
}): string {
  const head = `CI is failing on PR #${i.number} (${inlineMarked(i.branch)}):`;
  // Data only: the Action's instruction gives the orders (the agent-work text, agentWorkText.ts, keeps its own).
  const foot = "Read the failure logs with `gh run view --log-failed`, or at the links above.";
  const blocks = i.failed.map((c) => {
    const marked: FailedCheck = { name: inlineMarked(c.name), conclusion: inlineMarked(c.conclusion), url: inlineMarked(c.url) };
    const key = c.url || c.name;
    const ex = i.excerpts.has(key) ? i.excerpts.get(key) : undefined;
    return {
      line: ciCheckLines([marked])[0],
      ex,
      keep: typeof ex === "string",
    };
  });
  const render = (b: (typeof blocks)[number]) => {
    const out = [b.line];
    if (b.ex === null) out.push("  (log not readable)");
    else if (typeof b.ex === "string") {
      if (b.keep) out.push("  Log excerpt:", ...blockMarked(b.ex).split("\n").map((l) => (l === "" ? "" : `    ${l}`)));
      else out.push(EXCERPT_LEFT_OUT);
    }
    return out.join("\n");
  };
  const build = (n: number) => {
    const rest = blocks.length - n;
    return [
      head,
      ...blocks.slice(0, n).map(render),
      ...(rest > 0 ? [`(${rest} more failing check${rest === 1 ? "" : "s"} not listed)`] : []),
      foot,
    ].join("\n");
  };
  let n = blocks.length;
  while (cps(build(n)).length > FAILING_CHECKS_MAX) {
    let last = -1;
    for (let k = n - 1; k >= 0; k--) {
      if (blocks[k].keep) {
        last = k;
        break;
      }
    }
    if (last >= 0) blocks[last].keep = false;
    else if (n > 0) n--;
    else break;
  }
  return build(n);
}

/** The files a merge left in conflict: names are text from git, so each is marked; at most 200 are listed. */
export function conflictsSection(i: { branch: string; files: readonly string[] }): string {
  const out = [`A merge into ${inlineMarked(i.branch)} is in progress in this worktree. These files still have conflicts:`];
  for (const f of i.files.slice(0, CONFLICTED_FILES_MAX)) out.push(`- ${inlineMarked(f)}`);
  if (i.files.length > CONFLICTED_FILES_MAX) {
    const rest = i.files.length - CONFLICTED_FILES_MAX;
    out.push(`(${rest} more file${rest === 1 ? "" : "s"} not listed)`);
  }
  return out.join("\n");
}

/** `formatReviewForAgent`, cut at whole threads: a thread that does not fit is skipped and later ones are tried. */
export function prCommentsSection(i: { number: number; branch: string; threads: PrReviewComment[][] }): string {
  const mark = (r: PrReviewComment): PrReviewComment => ({
    ...r,
    body: blockMarked(r.body),
    author: inlineMarked(r.author),
    path: inlineMarked(r.path),
  });
  const threads = i.threads.map((t) => t.map(mark));
  const branch = inlineMarked(i.branch);
  const note = (rest: number) => `\n(${rest} more thread${rest === 1 ? "" : "s"} not included)`;
  const text = (chosen: PrReviewComment[][]) => formatReviewForAgent({ number: i.number, branch, threads: chosen });
  const all = text(threads);
  if (cps(all).length <= PR_COMMENTS_MAX) return all;
  const reserve = cps(note(threads.length)).length;
  const chosen: PrReviewComment[][] = [];
  for (const t of threads) {
    if (cps(text([...chosen, t])).length + reserve <= PR_COMMENTS_MAX) chosen.push(t);
  }
  return text(chosen) + note(threads.length - chosen.length);
}
