/**
 * The parser of a Bot file (`.gitwand/bots/<name>.md`), pure.
 *
 * Same strict front matter as an Action file (shared reader). A Bot names the
 * Action it runs; every run setting lives in that Action, so `agent`, `level`,
 * `maxTurns` and `startWithoutAsking` are unknown keys here. The body is a
 * note shown to the user, never sent to an agent.
 */
import { checkDisplayValue, defaultActionName, readFrontMatter } from "./actionFile";

export type BotTrigger = "ci-failed" | "review-comment";
/** `review-comment` parses but is listed as "not supported yet" and cannot be enabled. */
export const SUPPORTED_TRIGGERS: readonly BotTrigger[] = ["ci-failed"];
export const PER_DAY_MIN = 1;
export const PER_DAY_MAX = 10;
export const PER_DAY_DEFAULT = 3;
export const BOT_NOTE_MAX = 16_000;

export type BotFileErrorCode =
  | "unclosedFrontMatter" | "badLine" | "unknownKey" | "duplicateKey" | "unsupportedValue"
  | "badDisplayName" | "badDescription" | "invisibleChars"
  | "noFrontMatter" | "missingOn" | "badOn" | "missingAction" | "badAction" | "badPerDay" | "noteTooLong";

export interface BotFileError { code: BotFileErrorCode; line?: number; key?: string }

export interface ParsedBot {
  name: string;
  description: string | null;
  on: BotTrigger;
  action: string;
  perDay: number;
  note: string;
}

const KEYS = ["name", "description", "on", "action", "perDay"] as const;
const ACTION_KEY = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function checkValue(key: string, value: string): string | null {
  switch (key) {
    case "name":
    case "description":
      return checkDisplayValue(key, value);
    case "on":
      return value === "ci-failed" || value === "review-comment" ? null : "badOn";
    case "action":
      return ACTION_KEY.test(value) ? null : "badAction";
    case "perDay": {
      if (!/^\d+$/.test(value)) return "badPerDay";
      const n = Number(value);
      return n < PER_DAY_MIN || n > PER_DAY_MAX ? "badPerDay" : null;
    }
    default:
      return null;
  }
}

export function parseBotFile(
  fileName: string,
  text: string,
): { ok: true; bot: ParsedBot } | { ok: false; error: BotFileError } {
  const r = readFrontMatter(text, { keys: KEYS, check: checkValue });
  if (!r.ok) return { ok: false, error: r.error as BotFileError };
  if (!r.fm) return { ok: false, error: { code: "noFrontMatter" } };
  const { found, lines, bodyStart } = r.fm;

  if (found.on === undefined) return { ok: false, error: { code: "missingOn" } };
  if (found.action === undefined) return { ok: false, error: { code: "missingAction" } };

  const note = lines.slice(bodyStart).join("\n").trim();
  if ([...note].length > BOT_NOTE_MAX) return { ok: false, error: { code: "noteTooLong" } };

  return {
    ok: true,
    bot: {
      name: found.name !== undefined ? found.name.trim() : defaultActionName(fileName),
      description: found.description ? found.description : null,
      on: found.on as BotTrigger,
      action: found.action,
      perDay: found.perDay !== undefined ? Number(found.perDay) : PER_DAY_DEFAULT,
      note,
    },
  };
}

