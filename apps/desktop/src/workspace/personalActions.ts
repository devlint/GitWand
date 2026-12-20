/**
 * Personal Actions (slice 5): a saved run form, stored in the settings
 * (`AppSettings.runActions`). The list is edited from the workspace, never from
 * the Settings panel. Every write goes loadSettings() -> new array ->
 * saveSettings(), so a field another writer saved meanwhile (identities, AI
 * templates) is never overwritten from a stale copy, and no array is mutated
 * in place (`defaultAppSettings.runActions` is shared).
 */
import { loadSettings, saveSettings, type AppSettings, type PersonalRunAction } from "../composables/useSettings";
import type { RunAgentId, RunLevel } from "../utils/backend-runs";
import { INSTRUCTION_FILE_MAX, NAME_MAX, hasRefusedChars, markInvisible } from "./actionFile";
import { BUDGET_MAX, BUDGET_MIN, TURNS_MAX, TURNS_MIN } from "./runLaunch";

export const PERSONAL_ACTIONS_MAX = 50;

export interface PersonalDraft {
  name: string;
  instruction: string;
  /** A run agent id, or the id an entry of a later version was stored with (kept until the user picks another). */
  agent: RunAgentId | string;
  level: RunLevel;
  maxTurns: number | string;
  maxBudgetUsd: number | string;
  startWithoutAsking: boolean;
}

export type PersonalRefusal = "badName" | "reservedName" | "nameTaken" | "badInstruction" | "badTurns" | "badBudget" | "tooMany";

const len = (s: string): number => [...s].length;
/** True when the text holds a character no reader can see (the parser's rule). */
const hasInvisible = (s: string): boolean => markInvisible(s, { keepBom: false }) !== s;

function nameOk(name: string): boolean {
  const n = len(name.trim());
  return n >= 1 && n <= NAME_MAX && !hasInvisible(name) && !/[\r\n]/.test(name);
}

function instructionOk(text: string): boolean {
  const n = len(text);
  return text.trim() !== "" && n <= INSTRUCTION_FILE_MAX && !hasRefusedChars(text);
}

/** An empty field is null (the default applies); anything else a number in range, or `undefined`. */
function readLimit(v: unknown, integer: boolean, min: number, max: number): number | null | undefined {
  if (v === null || v === undefined) return null;
  const raw = String(v).trim();
  if (raw === "") return null;
  if (!(integer ? /^\d+$/ : /^\d+(\.\d+)?$/).test(raw)) return undefined;
  const n = Number(raw);
  return n >= min && n <= max ? n : undefined;
}

/** The stored list, validated: an invalid entry is dropped (it is dropped from the list a save writes back, F12). */
export function readPersonalActions(s: Pick<AppSettings, "runActions">): PersonalRunAction[] {
  const list = Array.isArray(s.runActions) ? s.runActions : [];
  const out: PersonalRunAction[] = [];
  for (const e of list) {
    if (!e || typeof e !== "object") continue;
    const a = e as Partial<PersonalRunAction>;
    if (typeof a.id !== "string" || a.id === "") continue;
    if (typeof a.name !== "string" || !nameOk(a.name)) continue;
    if (typeof a.instruction !== "string" || !instructionOk(a.instruction)) continue;
    if (a.level !== "read" && a.level !== "write") continue;
    out.push({
      id: a.id,
      name: a.name.trim(),
      instruction: a.instruction,
      // An agent this version does not know (an entry of a later version) is kept as stored, so a save of
      // another Action does not rewrite it. The catalog shows it as not startable; it is never run as claude.
      agent: typeof a.agent === "string" && a.agent !== "" ? a.agent : "claude",
      level: a.level,
      maxTurns: readLimit(a.maxTurns, true, TURNS_MIN, TURNS_MAX) ?? null,
      maxBudgetUsd: readLimit(a.maxBudgetUsd, false, BUDGET_MIN, BUDGET_MAX) ?? null,
      startWithoutAsking: a.startWithoutAsking === true,
    });
    if (out.length >= PERSONAL_ACTIONS_MAX) break;
  }
  return out;
}

/** Why a draft cannot be saved, or null. `others` is the saved list; `editingId` the Action being edited. */
export function personalRefusal(
  d: PersonalDraft,
  others: readonly PersonalRunAction[],
  editingId: string | null,
): PersonalRefusal | null {
  if (!nameOk(d.name)) return "badName";
  // `personal-<id>` is the key of a personal Action with no slug: a slug of that shape would collide with it.
  if (slugOf(d.name).startsWith("personal-")) return "reservedName";
  const rest = others.filter((o) => o.id !== editingId);
  // Two names clash when they give the same key ("Fix CI", "Fix-CI").
  // A name with no slug (Chinese) has an id-based key, which never clashes.
  const slug = slugOf(d.name);
  if (rest.some((o) => o.name.trim().toLowerCase() === d.name.trim().toLowerCase() || (slug !== "" && slugOf(o.name) === slug))) return "nameTaken";
  if (!instructionOk(d.instruction)) return "badInstruction";
  if (readLimit(d.maxTurns, true, TURNS_MIN, TURNS_MAX) === undefined) return "badTurns";
  if (readLimit(d.maxBudgetUsd, false, BUDGET_MIN, BUDGET_MAX) === undefined) return "badBudget";
  // An edit of an Action deleted meanwhile is a new entry.
  const isEdit = editingId !== null && others.some((o) => o.id === editingId);
  if (!isEdit && rest.length >= PERSONAL_ACTIONS_MAX) return "tooMany";
  return null;
}

/** Saves (or edits, with `editingId`) and returns the saved Action. Throws the refusal's name when the draft is refused. */
export function savePersonalAction(d: PersonalDraft, editingId: string | null): PersonalRunAction {
  const s = loadSettings();
  const current = readPersonalActions(s);
  const refusal = personalRefusal(d, current, editingId);
  if (refusal) throw new Error(refusal);
  const saved: PersonalRunAction = {
    id: editingId ?? crypto.randomUUID(),
    name: d.name.trim(),
    instruction: d.instruction,
    agent: d.agent,
    level: d.level,
    maxTurns: readLimit(d.maxTurns, true, TURNS_MIN, TURNS_MAX) ?? null,
    maxBudgetUsd: readLimit(d.maxBudgetUsd, false, BUDGET_MIN, BUDGET_MAX) ?? null,
    startWithoutAsking: d.startWithoutAsking,
  };
  const exists = editingId !== null && current.some((a) => a.id === editingId);
  const next = exists ? current.map((a) => (a.id === saved.id ? saved : a)) : [...current, saved];
  saveSettings({ ...s, runActions: next });
  return saved;
}

export function deletePersonalAction(id: string): void {
  const s = loadSettings();
  saveSettings({ ...s, runActions: readPersonalActions(s).filter((a) => a.id !== id) });
}

function slugOf(name: string): string {
  return name
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The key of a personal Action (F14): its name slugged, or `personal-<id>` when nothing is left. */
export function personalKey(a: Pick<PersonalRunAction, "id" | "name">): string {
  const slug = slugOf(a.name);
  return slug === "" ? `personal-${a.id}` : slug;
}
