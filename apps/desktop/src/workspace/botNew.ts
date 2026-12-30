/**
 * botNew.ts: a new Bot file from the "Create a Bot" form, pure.
 *
 * The form asks for a name, the Action to start and the daily limit; the trigger
 * is the one this version supports. The text written here is read back by
 * `parseBotFile`, as any Bot file, and the Bot starts off.
 */
import type { WorkspaceKey } from "../locales/workspace/en";
import type { RepoActionListing } from "../utils/backend-actions";
import { buildCatalog, entryForKey } from "./actionCatalog";
import { checkDisplayValue, hasRefusedChars } from "./actionFile";
import type { ActionTrust } from "./actionTrust";
import { usedVariables } from "./actionVariables";
import { botBlockedVariable } from "./botCatalog";
import { PER_DAY_DEFAULT, PER_DAY_MAX, PER_DAY_MIN, parseBotFile } from "./botFile";

export interface NewBot {
  name: string;
  /** The Action's key. */
  action: string;
  /** As the number field gives it: "" when empty. */
  perDay: number | string;
}
export type NewBotRefusal = "badName" | "badAction" | "badPerDay";

/** An Action a Bot can start. */
export interface BotActionChoice {
  key: string;
  name: string;
  description: string | null;
  source: "repository" | "builtin";
}

/**
 * The repository and built-in Actions a new Bot can start when the CI fails. Left
 * out: a personal Action (a Bot never runs one), a file in error or covered by
 * another, an Action a Bot may not feed (`botBlockedVariable`), and one that needs
 * conflicted files, which a failing CI does not leave. The ones reading the CI
 * output come first: they are what a Bot is for.
 */
export function botActionChoices(i: {
  listing: RepoActionListing | null;
  trust: Pick<ActionTrust, "state">;
  builtinText(key: WorkspaceKey): string;
}): BotActionChoice[] {
  const catalog = buildCatalog({ ...i, personal: [] });
  const readsCi = (text: string) => usedVariables(text).has("failingChecks");
  return catalog
    .filter(
      (e) =>
        e.source !== "personal" &&
        entryForKey(catalog, e.key) === e &&
        botBlockedVariable(e.instruction) === null &&
        !usedVariables(e.instruction).has("conflictedFiles"),
    )
    .sort((a, b) => Number(readsCi(b.instruction)) - Number(readsCi(a.instruction)))
    .map((e) => ({ key: e.key, name: e.name, description: e.description, source: e.source as BotActionChoice["source"] }));
}

/** Why the form cannot be written; null when it can. */
export function newBotRefusal(d: NewBot, choices: readonly BotActionChoice[]): NewBotRefusal | null {
  if (/[\r\n]/.test(d.name) || hasRefusedChars(d.name) || checkDisplayValue("name", d.name) !== null) return "badName";
  if (!choices.some((c) => c.key === d.action)) return "badAction";
  const n = Number(d.perDay);
  if (String(d.perDay).trim() === "" || !Number.isInteger(n) || n < PER_DAY_MIN || n > PER_DAY_MAX) return "badPerDay";
  // Last net: what is written must read back as what was asked.
  const parsed = parseBotFile("x.md", newBotText(d));
  return parsed.ok && parsed.bot.name === d.name.trim() ? null : "badName";
}

/** 60 leaves room for a "-NN" within the 64 characters a file name may have. */
const STEM_MAX = 60;

/** "Réparer la CI" -> "reparer-la-ci.md", then "-2", "-3"… past the names taken (letter case aside: macOS and Windows ignore it). */
export function newBotFileName(d: Pick<NewBot, "name" | "action">, taken: readonly string[]): string {
  const slug = (s: string) =>
    s
      .normalize("NFKD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .slice(0, STEM_MAX)
      .replace(/^-+|-+$/g, "");
  // A name with no Latin letter or digit: the Action's key names the file.
  const stem = slug(d.name) || slug(d.action) || "bot";
  const used = new Set(taken.map((f) => f.toLowerCase()));
  let file = `${stem}.md`;
  for (let n = 2; used.has(file); n++) file = `${stem}-${n}.md`;
  return file;
}

/** The file's text. Quotes only around a name the front-matter reader would not take as it is. */
export function newBotText(d: NewBot): string {
  const name = d.name.trim();
  const shown = /^[!&*[{|>"']/.test(name) ? `"${name}"` : name;
  return `---\nname: ${shown}\non: ci-failed\naction: ${d.action}\nperDay: ${Number(d.perDay)}\n---\n`;
}

export { PER_DAY_DEFAULT, PER_DAY_MAX, PER_DAY_MIN };
