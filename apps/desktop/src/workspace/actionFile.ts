/**
 * The parser of an Action file (`.gitwand/actions/<name>.md`), pure.
 *
 * A file is optional front matter followed by the instruction. The front matter
 * is a strict subset of YAML read line by line, with no library: a library that
 * resolves tags or anchors is exactly what must not run on a cloned
 * repository's file. Anything it does not understand is an error for the file,
 * never a silent default.
 */
import type { RunAgentId, RunLevel } from "../utils/backend-runs";
import { isRunAgent } from "./runAgents";
import { BUDGET_MAX, BUDGET_MIN, TURNS_MAX, TURNS_MIN } from "./runLaunch";

export type ActionFileErrorCode =
  | "unclosedFrontMatter" | "badLine" | "unknownKey" | "duplicateKey" | "unsupportedValue"
  | "badDisplayName" | "badDescription" | "badAgent" | "badLevel" | "badTurns" | "badBudget"
  | "startWithoutAsking" | "emptyInstruction" | "instructionTooLong" | "invisibleChars";

export interface ActionFileError { code: ActionFileErrorCode; line?: number; key?: string }

export interface ParsedAction {
  name: string;
  description: string | null;
  agent: RunAgentId | null;
  level: RunLevel | null;
  maxTurns: number | null;
  maxBudgetUsd: number | null;
  instruction: string;
}

export const INSTRUCTION_FILE_MAX = 16_000;
export const FRONT_MATTER_MAX_LINES = 50;
export const NAME_MAX = 60;
const DESCRIPTION_MAX = 200;

/**
 * Characters that make the text shown differ from the text read, or that no
 * reader can see: the file is refused. Bidi embeddings, overrides and isolates;
 * U+061C; the Unicode tag block (the "ASCII smuggling" carrier); C0 controls
 * except tab, newline and carriage return; DEL and C1 controls; a carriage return not followed by a line feed
 * (the trust dialog shows the raw text, so parser and dialog must split lines alike).
 */
const REFUSED = /[\u202A-\u202E\u2066-\u2069\u061C\u{E0000}-\u{E007F}\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]|\r(?!\n)/u;
/**
 * Invisible but harmless in a body: shown as ⟨U+XXXX⟩ in the trust dialog, not
 * refused. Every default-ignorable code point (zero-width, Hangul fillers,
 * variation selectors including U+E0100..., U+034F, U+2065...), plus U+180E.
 */
const SHOWN = /[\p{Default_Ignorable_Code_Point}\u180E]/u;
const MARKED = new RegExp(`${REFUSED.source}|${SHOWN.source}`, "gu");

/** True when the text holds a character the parser refuses in a body (not one it only shows). */
export function hasRefusedChars(text: string): boolean {
  return REFUSED.test(text);
}

/** "fix-ci.md" -> "fix-ci". */
export function actionStem(fileName: string): string {
  return fileName.endsWith(".md") ? fileName.slice(0, -3) : fileName;
}

/** "write_tests-now.md" -> "Write tests now". */
export function defaultActionName(fileName: string): string {
  const s = actionStem(fileName).replace(/[-_]+/g, " ").trim();
  // Cut to the name limit, on a code point boundary.
  const cut = [...(s.charAt(0).toUpperCase() + s.slice(1))].slice(0, NAME_MAX).join("");
  return cut.trim();
}

/**
 * Text for a view of text somebody else wrote (the trust dialog, review
 * comments, CI logs): every invisible character, refused or only shown, as
 * ⟨U+XXXX⟩. A BOM in first position is left alone, as the parser does for a
 * whole file; pass `keepBom: false` for a value or any other text, where a
 * leading BOM is just one more hidden character.
 */
export function markInvisible(text: string, opts: { keepBom?: boolean } = {}): string {
  const keepBom = opts.keepBom ?? true;
  return text.replace(MARKED, (ch, offset: number) => {
    if (keepBom && offset === 0 && ch === "\uFEFF") return ch;
    const hex = ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return `⟨U+${hex}⟩`;
  });
}

const KEYS = ["name", "description", "agent", "level", "maxTurns", "maxBudgetUsd"] as const;
type Key = (typeof KEYS)[number];

function fail(code: ActionFileErrorCode, line?: number, key?: string): { ok: false; error: ActionFileError } {
  const error: ActionFileError = { code };
  if (line !== undefined) error.line = line;
  if (key !== undefined) error.key = key;
  return { ok: false, error };
}

/** The value of a line: matching quotes unwrapped, no escapes; null when it is not plain text. */
function readValue(raw: string): string | null {
  if (raw.length >= 2) {
    const q = raw[0];
    if ((q === '"' || q === "'") && raw[raw.length - 1] === q) return raw.slice(1, -1);
  }
  if (raw !== "" && "!&*[{|>".includes(raw[0])) return null;
  return raw;
}

/** Lengths count code points, not UTF-16 units. */
function len(s: string): number {
  return [...s].length;
}

function checkValue(key: Key, value: string): ActionFileErrorCode | null {
  // What the picker shows must be what the user reads: no invisible character.
  if ((key === "name" || key === "description") && SHOWN.test(value)) return "invisibleChars";
  switch (key) {
    case "name": {
      const n = len(value.trim());
      return n < 1 || n > NAME_MAX ? "badDisplayName" : null;
    }
    case "description":
      return len(value) > DESCRIPTION_MAX ? "badDescription" : null;
    case "agent":
      return isRunAgent(value) ? null : "badAgent";
    case "level":
      return value === "read" || value === "write" ? null : "badLevel";
    case "maxTurns": {
      if (!/^\d+$/.test(value)) return "badTurns";
      const n = Number(value);
      return n < TURNS_MIN || n > TURNS_MAX ? "badTurns" : null;
    }
    case "maxBudgetUsd": {
      if (!/^\d+(\.\d+)?$/.test(value)) return "badBudget";
      const n = Number(value);
      return n < BUDGET_MIN || n > BUDGET_MAX ? "badBudget" : null;
    }
  }
}

export function parseActionFile(
  fileName: string,
  text: string,
): { ok: true; action: ParsedAction } | { ok: false; error: ActionFileError } {
  const m = REFUSED.exec(text);
  if (m) return fail("invisibleChars", text.slice(0, m.index).split(/\r\n|\n/).length);

  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n/g, "\n").split("\n");

  const found: Partial<Record<Key, string>> = {};
  let bodyStart = 0;

  if (lines[0] === "---") {
    let close = -1;
    for (let i = 1; i < Math.min(lines.length, FRONT_MATTER_MAX_LINES); i++) {
      if (lines[i] === "---") { close = i; break; }
    }
    if (close < 0) return fail("unclosedFrontMatter");
    for (let i = 1; i < close; i++) {
      const lineNo = i + 1;
      const line = lines[i];
      if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
      const mm = /^([A-Za-z][A-Za-z0-9]*):(?: (.*))?$/.exec(line);
      if (!mm) return fail("badLine", lineNo);
      const key = mm[1];
      if (key === "startWithoutAsking") return fail("startWithoutAsking", lineNo, key);
      if (!(KEYS as readonly string[]).includes(key)) return fail("unknownKey", lineNo, key);
      if (key in found) return fail("duplicateKey", lineNo, key);
      const value = readValue((mm[2] ?? "").trim());
      if (value === null) return fail("unsupportedValue", lineNo, key);
      const bad = checkValue(key as Key, value);
      if (bad) return fail(bad, lineNo, key);
      found[key as Key] = value;
    }
    bodyStart = close + 1;
  }

  const instruction = lines.slice(bodyStart).join("\n").trim();
  if (instruction === "") return fail("emptyInstruction");
  if (len(instruction) > INSTRUCTION_FILE_MAX) return fail("instructionTooLong");

  return {
    ok: true,
    action: {
      name: found.name !== undefined ? found.name.trim() : defaultActionName(fileName),
      description: found.description ? found.description : null,
      agent: found.agent !== undefined ? (found.agent as RunAgentId) : null,
      level: found.level !== undefined ? (found.level as RunLevel) : null,
      maxTurns: found.maxTurns !== undefined ? Number(found.maxTurns) : null,
      maxBudgetUsd: found.maxBudgetUsd !== undefined ? Number(found.maxBudgetUsd) : null,
      instruction,
    },
  };
}
