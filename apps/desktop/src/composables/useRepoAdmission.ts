import { shallowReactive } from "vue";
import {
  repoAdmissionCheck,
  repoAdmitListed,
  repoOpenDialog,
  repoRegistryForget,
  type AdmissionReport,
} from "../utils/backend";
import { onRepoRefused } from "../utils/repoRefusal";
import { reportSessionOnly } from "../utils/sessionOnly";
import { useI18n } from "./useI18n";
import { forgetOrigin, lookInside } from "./useSubmoduleTabs";

/**
 * Whether the backend may work in the folders the interface shows. It keeps
 * the list of opened folders; this only mirrors its answers, shared by the
 * classic interface and the workspace. In the main chunk: keep it small.
 */
export type AdmissionState = AdmissionReport["state"] | InsideState | "no-answer" | "unknown";
/** A submodule or a nested repository opened from the one around it, where git would find another. */
type InsideState = "not-initialized" | "refused";
/** The states in which a repository is not loaded, and its folder says why. */
export type BlockedState = Exclude<AdmissionState, "admitted" | "unknown">;

/** The backend's answer, and what is there now when it was opened from the repository around it. */
async function reportOf(path: string): Promise<Report | undefined> {
  const [report] = await repoAdmissionCheck([path]);
  if (report?.state !== "admitted" && report?.state !== "not-opened") return report;
  const inside = await lookInside(path).catch((err) => {
    // Not looked at: never used, but a refusal keeps its reason.
    if (report.state === "admitted") throw err;
    return null;
  });
  return inside === null || inside === "ok" ? report : { state: inside };
}

/** The most folders the backend takes at once (`MAX_LISTED` in Rust). */
const MAX_LISTED = 25;
/** Between two tries while a question is already on screen. */
const RETRY_MS = 500;
/** Long enough for a sleeping disk to wake; a dead network one never answers. */
const CHECK_MS = 10_000;
/** A picker that closes gives the window its focus back: not a return to it. */
const PICK_ECHO_MS = 1_000;
/** The refusals that come this soon after one cause no look of their own. */
const BURST_MS = 1_000;

type Report = { state: AdmissionState; sessionOnly?: string | null };
/** The checks of one folder under way: the latest answers for all of them, one before it that hangs or not. */
interface Look {
  id: number;
  answer: Promise<Report>;
  settle(report: Report): void;
}

const states = shallowReactive(new Map<string, AdmissionState>());
const looks = shallowReactive(new Map<string, Look>());
let checks = 0;
/**
 * Folders picked in which there was nothing to open. The backend calls a
 * broken `.git` "not-opened"; offering to open it again would never end.
 * When it was picked: `recheck` offers it again later.
 */
const barren = new Map<string, number>();
let migration: Promise<void> | undefined;
let picking = false;

/** `unknown` until its first check ends, `no-answer` when the latest one failed or took too long. */
function stateOf(path: string): AdmissionState {
  return states.get(path) ?? "unknown";
}

/** Why the repository at `path` cannot be shown; `null` when it can, or before any check ended. */
function blockOf(path: string): BlockedState | null {
  const state = stateOf(path);
  return state === "admitted" || state === "unknown" ? null : state;
}

/** The backend let it in: background reads may go there. */
function isUsable(path: string): boolean {
  return stateOf(path) === "admitted";
}

/** Whether `path` is being checked now. */
function isLooking(path: string): boolean {
  return looks.has(path);
}

/**
 * Checks one folder: a disk that does not answer holds up its own check, not
 * those of the others. Ends with the answer of the latest check of `path`.
 * A call given up on that ends later (a network share after a sleep) says the
 * disk is back: the folder still without an answer is checked again, once.
 */
function check(path: string, again = true): Promise<Report> {
  const id = ++checks;
  let look = looks.get(path);
  if (!look) {
    let settle!: Look["settle"];
    const answer = new Promise<Report>((r) => (settle = r));
    looks.set(path, (look = { id, answer, settle }));
  }
  const mine = look;
  mine.id = id;
  const back = () => {
    if (!again || looks.has(path) || stateOf(path) !== "no-answer") return;
    again = false;
    void check(path, false);
  };
  const ask = () =>
    new Promise<Report>((resolve, reject) => {
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        reject(new Error("no answer"));
      }, CHECK_MS);
      reportOf(path)
        .then((report) => (report ? resolve(report) : reject(new Error("no answer"))), reject)
        .finally(() => {
          clearTimeout(timer);
          if (late) back();
        });
    });
  void ask()
    // Once more, unless a newer check answers in its place.
    .catch(() => (mine.id === id ? ask() : null))
    .catch(() => null)
    .then((answer) => {
      if (mine.id !== id) return;
      looks.delete(path);
      // Without an answer, a folder is never used.
      const report: Report = answer ?? { state: "no-answer" };
      if (report.state === "admitted") barren.delete(path);
      states.set(path, report.state === "not-opened" && barren.has(path) ? "not-a-repository" : report.state);
      mine.settle(report);
    });
  return mine.answer;
}

async function refresh(paths: string[]): Promise<void> {
  await Promise.all(paths.map((p) => check(p)));
}

/**
 * Looks again at blocked folders: one repaired since it was picked in vain may
 * be opened again. Not while a picker is open, nor at a folder being looked at.
 */
async function recheck(paths: string[]): Promise<void> {
  if (picking) return;
  for (const p of paths) if (Date.now() - (barren.get(p) ?? 0) > PICK_ECHO_MS) barren.delete(p);
  await refresh(paths.filter((p) => !isLooking(p)));
}

const known = () => [...new Set([...states.keys(), ...looks.keys()])];

/** Every folder asked about so far; waits for `awaited` only. */
async function refreshKnown(awaited: string[]): Promise<void> {
  void refresh(known().filter((p) => !awaited.includes(p)));
  await refresh([...new Set(awaited)]);
}

/** The folders refused since the latest look a refusal caused, its own first; null once it is old. */
let burst: Set<string> | null = null;

/**
 * A refusal names the canonical path, which a tab may spell otherwise: all are
 * read again, once for a burst. A folder refused after that look, which found
 * it open, is not lost: one more look, at the end of the burst.
 */
function onRefusal(path: string): void {
  if (burst) return void burst.add(path);
  const told = (burst = new Set([path]));
  void refresh(known().filter((p) => !isLooking(p)));
  setTimeout(() => {
    burst = null;
    const missed = [...told].slice(1).find((p) => !blockOf(p));
    if (missed !== undefined) onRefusal(missed);
  }, BURST_MS);
}
onRepoRefused(onRefusal);

/**
 * Before a repository is loaded: waits for the answer to the start's question
 * (nothing to wait for when it was not asked), then says why it is blocked,
 * as the latest check of `path` says. Joins a check under way.
 */
async function enter(path: string): Promise<BlockedState | null> {
  await migration;
  await (looks.get(path)?.answer ?? check(path));
  return blockOf(path);
}

/** A clone or a fork just ended at `path`. Reports an access that could not be saved. */
async function confirmClone(path: string): Promise<void> {
  reportSessionOnly((await check(path)).sessionOnly ?? null);
}

async function ask(paths: string[]): Promise<void> {
  for (;;) {
    try {
      const answer = await repoAdmitListed({ reason: "migration", paths }, useI18n().locale.value);
      for (const path of answer.noAnswer) states.set(path, "no-answer");
      return reportSessionOnly(answer.sessionOnly);
    } catch (err) {
      // The window was reloaded with the question on screen: its answer still counts.
      if (!/already on screen/.test(String(err))) return console.info("[repo access]", err);
      await new Promise((r) => setTimeout(r, RETRY_MS));
    }
  }
}

/**
 * Asks to keep access to the folders known before the registry existed (the
 * first ones first). Sent at every start, an empty list included: the backend
 * remembers that it was asked and refuses afterwards. Never rejects; `enter`
 * waits for it. A folder left out keeps its tab.
 */
function migrateOnce(paths: string[]): Promise<void> {
  try {
    // The last folder of the workspace panel, which is gone.
    localStorage.removeItem("gitwand-workspace-dir");
  } catch {
    // No storage: nothing was kept.
  }
  const known = [...new Set(paths)].filter((p) => p && typeof p === "string").slice(0, MAX_LISTED);
  return (migration ??= ask(known));
}

/**
 * Opens the picker, at `startDir` when given, and the repository picked: maybe
 * another folder than `startDir`. `null` when cancelled, or when a picker is
 * already open; throws when it failed.
 */
async function pickRepo(startDir?: string): Promise<string | null> {
  if (picking) return null;
  picking = true;
  try {
    const picked = await repoOpenDialog("repo", useI18n().locale.value, startDir);
    if (!picked) return null;
    reportSessionOnly(picked.sessionOnly);
    forgetOrigin(picked.path);
    if (picked.registered) barren.delete(picked.path);
    else barren.set(picked.path, Date.now());
    await refreshKnown(startDir ? [picked.path, startDir] : [picked.path]);
    return picked.path;
  } finally {
    picking = false;
  }
}

/**
 * Removes the access to a folder, then has the known ones looked at again;
 * waits for `awaited` only. Throws when the removal could not be saved.
 */
async function forget(path: string, awaited: string[] = []): Promise<boolean> {
  try {
    return await repoRegistryForget(path);
  } finally {
    await refreshKnown(awaited);
  }
}

export function useRepoAdmission() {
  return { stateOf, blockOf, isUsable, isLooking, enter, refresh, recheck, confirmClone, migrateOnce, pickRepo, forget };
}
