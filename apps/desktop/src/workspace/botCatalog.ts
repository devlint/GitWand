/**
 * The Bots catalog, pure: each `.gitwand/bots` file with its state, joined with
 * the Actions catalog, the Action trust store and the Bot store.
 *
 * A Bot runs a repository Action or a built-in, never a personal Action: the
 * Actions catalog is built here with `personal: []`, so a personal Action of the
 * same key neither wins nor counts.
 *
 * States, first match wins: `error` (listing or parse error), `unsupported`
 * (a trigger this version cannot act on), `unknownAction` (no Action for the
 * key, enabled or not), `unsupported` again (an Action that passes text of
 * others a Bot may not pass: `blockedVariable`), `off`, `changed` (enabled, but
 * the Bot file, the Action or the trust is no longer what was enabled), `on`.
 *
 * Enabling a Bot consents to its CI output reaching the agent (decision 8), and
 * nothing else written by others: an Action using {prComments} (anyone can
 * comment on a public PR) waits for the review-comment slice and its
 * collaborator filter.
 */
import type { WorkspaceKey } from "../locales/workspace/en";
import type { RepoActionFileError, RepoActionListing } from "../utils/backend-actions";
import type { RunLevel } from "../utils/backend-runs";
import { actionErrorText, buildCatalog, entryForKey, type CatalogEntry, type CatalogError } from "./actionCatalog";
import { actionStem, markInvisible, type ActionFileErrorCode } from "./actionFile";
import { THIRD_PARTY_VARIABLES, usedVariables, type ActionVariable } from "./actionVariables";
import type { ActionTrust } from "./actionTrust";
import { PER_DAY_DEFAULT, SUPPORTED_TRIGGERS, parseBotFile, type BotFileError, type BotFileErrorCode, type BotTrigger } from "./botFile";
import type { BotStore } from "./botStore";

export type BotState = "off" | "on" | "changed" | "error" | "unsupported" | "unknownAction";
export type BotError = BotFileError | { code: RepoActionFileError };

export interface BotEntry {
  /** "<name>.md" */
  file: string;
  hash: string | null;
  /** Raw text, for the enable dialog. */
  text: string | null;
  name: string;
  description: string | null;
  on: BotTrigger | null;
  actionKey: string | null;
  perDay: number;
  /** The winner for `actionKey` among repository and built-in Actions. */
  action: CatalogEntry | null;
  actionId: string | null;
  state: BotState;
  /** The enabled level, when `on`. */
  level: RunLevel | null;
  error: BotError | null;
  runsToday: number;
  /** Why an `unsupported` Bot cannot run its Action: the third-party variable it uses. */
  blockedVariable: ActionVariable | null;
}

/** The only text of others a Bot may pass to an agent: the CI output its enable consented to. */
const BOT_THIRD_PARTY: readonly ActionVariable[] = ["failingChecks"];

/** The first variable of `instruction` whose text a Bot may not pass (today {prComments}); null when none. */
export function botBlockedVariable(instruction: string): ActionVariable | null {
  const used = usedVariables(instruction);
  return THIRD_PARTY_VARIABLES.find((v) => used.has(v) && !BOT_THIRD_PARTY.includes(v)) ?? null;
}

/** "file:<name>:<hash>" for a repository entry, "builtin:<key>" for a built-in; null otherwise. */
export function actionIdOf(e: CatalogEntry): string | null {
  if (e.source === "builtin") return `builtin:${e.key}`;
  if (e.source === "repository" && e.file) return `file:${e.file.name}:${e.file.hash}`;
  return null;
}

/** Where a Bot file lives in the task's worktree, as the list and the enable dialog show it. */
export const botFilePath = (file: string): string => `.gitwand/bots/${file}`;

/** The trust name of a Bot file in the Action trust store (D4). */
export const botTrustName = (file: string): string => `bots/${file}`;

export function buildBots(i: {
  repoRoot: string;
  bots: RepoActionListing | null;
  actions: RepoActionListing | null;
  trust: Pick<ActionTrust, "state">;
  store: Pick<BotStore, "enabled" | "runsToday">;
  builtinText(key: WorkspaceKey): string;
}): BotEntry[] {
  const files = i.bots?.files ?? [];
  if (files.length === 0) return [];
  const catalog = buildCatalog({ listing: i.actions, personal: [], trust: i.trust, builtinText: i.builtinText });

  return files.map((f): BotEntry => {
    const base: BotEntry = {
      file: f.name, hash: f.hash, text: f.text,
      name: markInvisible(actionStem(f.name), { keepBom: false }), description: null,
      on: null, actionKey: null, perDay: PER_DAY_DEFAULT, action: null, actionId: null,
      state: "error", level: null, error: null, runsToday: i.store.runsToday(i.repoRoot, f.name),
      blockedVariable: null,
    };
    if (f.error) return { ...base, error: { code: f.error } };
    if (f.text === null || f.hash === null) return { ...base, error: { code: "unreadable" } };
    const parsed = parseBotFile(f.name, f.text);
    if (!parsed.ok) return { ...base, error: parsed.error };

    const b = parsed.bot;
    const action = entryForKey(catalog, b.action);
    const entry: BotEntry = {
      ...base, name: b.name, description: b.description, on: b.on, actionKey: b.action, perDay: b.perDay,
      action, actionId: action ? actionIdOf(action) : null,
    };
    if (!SUPPORTED_TRIGGERS.includes(b.on)) return { ...entry, state: "unsupported" };
    if (!action) return { ...entry, state: "unknownAction" };
    const blocked = botBlockedVariable(action.instruction);
    if (blocked !== null) return { ...entry, state: "unsupported", blockedVariable: blocked };

    const enabled = i.store.enabled(i.repoRoot, f.name);
    if (!enabled) return { ...entry, state: "off" };
    const changed =
      f.hash !== enabled.botHash ||
      entry.actionId !== enabled.actionId ||
      i.trust.state(i.repoRoot, botTrustName(f.name), f.hash) !== "trusted" ||
      (action.source === "repository" && action.state !== "ready");
    return changed ? { ...entry, state: "changed" } : { ...entry, state: "on", level: enabled.level };
  });
}

/** The codes only a Bot file has; the others are Action codes and read with the Action sentences. */
type BotOnlyCode = Exclude<BotFileErrorCode, ActionFileErrorCode>;
/** A `Record`, so a Bot-only code added upstream does not compile until it has a sentence. */
const BOT_ERROR_KEYS: Record<BotOnlyCode, WorkspaceKey> = {
  noFrontMatter: "bot.fileError.noFrontMatter",
  missingOn: "bot.fileError.missingOn",
  badOn: "bot.fileError.badOn",
  missingAction: "bot.fileError.missingAction",
  badAction: "bot.fileError.badAction",
  badPerDay: "bot.fileError.badPerDay",
  noteTooLong: "bot.fileError.noteTooLong",
};

/** The sentence for a Bot error: `bot.fileError.*`, or `action.fileError.*` for a shared code. */
export function botErrorText(e: BotError, t: (key: WorkspaceKey, ...args: Array<string | number>) => string): string {
  if (Object.prototype.hasOwnProperty.call(BOT_ERROR_KEYS, e.code)) {
    const key = BOT_ERROR_KEYS[e.code as BotOnlyCode];
    const line = (e as BotFileError).line;
    // Only the keys with a line have a {0}: no argument for the others.
    return line === undefined ? t(key) : t(key, line);
  }
  // Every other code (shared front-matter reader, listing) is an Action error code.
  return actionErrorText(e as CatalogError, t);
}
