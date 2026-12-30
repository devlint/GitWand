import { shallowReactive } from "vue";
import {
  repoAdmissionCheck,
  repoAdmitListed,
  repoOpenDialog,
  repoRegistryForget,
  type AdmissionReport,
} from "../utils/backend";
import { onRepoRefused, repoNotOpenedPath } from "../utils/repoRefusal";
import { reportSessionOnly } from "../utils/sessionOnly";
import { useI18n } from "./useI18n";
import { forgetOrigin, hasOrigin, lookInside } from "./useSubmoduleTabs";
import { folderKey } from "../workspace/paths";

/**
 * Whether the backend may work in the folders the interface shows. It keeps
 * the list of opened folders; this only mirrors its answers, shared by the
 * classic interface and the workspace. In the main chunk: keep it small.
 */
export type AdmissionState = AdmissionReport["state"] | InsideState | "no-answer" | "unknown";
/**
 * Of a submodule or a nested repository opened from the one around it: it has
 * no repository, git would find another, the one around it is no longer opened
 * and so cannot tell, or is busy.
 */
type InsideState = "not-initialized" | "refused" | "unchecked" | "busy";
/** The states in which a repository is not loaded, and its folder says why. */
export type BlockedState = Exclude<AdmissionState, "admitted" | "unknown">;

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

type Report = { state: AdmissionState; sessionOnly?: string | null; isRoot?: boolean };
/** The checks of one folder under way: the latest answers for all of them, one before it that hangs or not. */
interface Look {
  id: number;
  answer: Promise<Report>;
  settle(report: Report): void;
}

const states = shallowReactive(new Map<string, AdmissionState>());
/** The folder each one leads to, as a refusal names it. */
const folders = new Map<string, string>();
const looks = shallowReactive(new Map<string, Look>());
let checks = 0;
type Inside = "ok" | InsideState | "no-answer";
/** The looks that last longer than a check, by folder: one at a time, each holds a thread of the backend. */
const lateLooks = new Map<string, Promise<Inside>>();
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

/** `null` once `ms` have passed. */
function within<T>(ms: number, promise: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), ms)));
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
}

/**
 * `report`, and what is there now when `path` was opened from the repository
 * around it: its place is checked from there. Opened for itself, it does
 * without that repository when it is closed or busy, but not without a look:
 * another folder may have taken its place since.
 */
async function lookedAt(path: string, report: Report): Promise<Report> {
  const admitted = report.state === "admitted";
  if ((!admitted && report.state !== "not-opened") || !hasOrigin(path)) return report;
  const look = async (): Promise<Inside> => (await lookInside(path)) ?? "ok";
  const failed = (err: unknown): Inside => (repoNotOpenedPath(err) === null ? "no-answer" : "unchecked");
  const looking =
    lateLooks.get(path) ??
    look()
      .catch((err) => (failed(err) === "unchecked" ? "unchecked" : look()))
      .catch(failed);
  const inside = await within(CHECK_MS, looking);
  if (inside === null) {
    if (!lateLooks.has(path)) {
      lateLooks.set(path, looking);
      void looking.then(() => {
        lateLooks.delete(path);
        if (!looks.has(path)) void check(path);
      });
    }
    // The disk answered: the repository around it is busy. What was in use stays so.
    return admitted && !report.isRoot && !isUsable(path) ? { state: "busy" } : report;
  }
  if (inside === "refused" || inside === "not-initialized") return { state: inside };
  // Not looked at: never used, but a refusal keeps its reason.
  return admitted && !report.isRoot && inside !== "ok" ? { state: inside } : report;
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
    new Promise<AdmissionReport>((resolve, reject) => {
      let late = false;
      const timer = setTimeout(() => {
        late = true;
        reject(new Error("no answer"));
      }, CHECK_MS);
      repoAdmissionCheck([path])
        .then(([report]) => (report ? resolve(report) : reject(new Error("no answer"))), reject)
        .finally(() => {
          clearTimeout(timer);
          if (late) back();
        });
    });
  void ask()
    // Once more, unless a newer check answers in its place.
    .catch(() => (mine.id === id ? ask() : null))
    .catch(() => null)
    // Without an answer, a folder is never used.
    .then((answer) => {
      if (!answer || mine.id !== id) return { state: "no-answer" as const };
      if (answer.folder) folders.set(path, answer.folder);
      return lookedAt(path, answer);
    })
    .then((report: Report) => {
      if (mine.id !== id) return;
      looks.delete(path);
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
 * it open, is not lost: one more look, at the end of the burst. One that no tab
 * shows is: no look would change what is said of it.
 */
function onRefusal(path: string): void {
  if (burst) return void burst.add(path);
  const told = (burst = new Set([path]));
  void refresh(known().filter((p) => !isLooking(p)));
  setTimeout(() => {
    burst = null;
    const shows = (p: string, told: string) => folderKey(p) === folderKey(told) || folders.get(p) === told;
    const missed = [...told].slice(1).find((t) => known().some((p) => shows(p, t) && !blockOf(p)));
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

/** Whether two paths, written differently, lead to one folder. */
async function isSameFolder(a: string, b: string): Promise<boolean> {
  const reports = await within(CHECK_MS, repoAdmissionCheck([a, b])).catch(() => null);
  return !!reports?.[0]?.folder && reports[0].folder === reports[1]?.folder;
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
    if (startDir && hasOrigin(startDir) && (await isSameFolder(startDir, picked.path))) forgetOrigin(startDir);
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
