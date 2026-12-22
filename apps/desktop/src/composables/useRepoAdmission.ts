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

/**
 * Whether the backend may work in the folders the interface shows. It keeps
 * the list of opened folders; this only mirrors its answers, shared by the
 * classic interface and the workspace. In the main chunk: keep it small.
 */
export type AdmissionState = AdmissionReport["state"] | "unknown";
/** The states in which a repository is not loaded, and its folder says why. */
export type BlockedState = Exclude<AdmissionState, "admitted" | "unknown">;

/** The most folders the backend takes at once (`MAX_LISTED` in Rust). */
const MAX_LISTED = 25;
/** Between two tries while a question is already on screen. */
const RETRY_MS = 500;
/** A picker that closes gives the window its focus back: not a return to it. */
const PICK_ECHO_MS = 1_000;

type Report = { path: string; state: AdmissionState; sessionOnly?: string | null };

const states = shallowReactive(new Map<string, AdmissionState>());
/** Path → its latest check: an older one that answers later is ignored. */
const latest = new Map<string, Promise<Report[]>>();
/** The folders entered in the same turn: asked about together. */
let entering: { paths: Set<string>; done: Promise<unknown> } | undefined;
/**
 * Folders picked in which there was nothing to open. The backend calls a
 * broken `.git` "not-opened"; offering to open it again would never end.
 * When it was picked: `recheck` offers it again later.
 */
const barren = new Map<string, number>();
let migration: Promise<void> | undefined;
let picking = false;
let rechecking: Promise<void> | undefined;

/** `unknown` until a check has answered. One that fails leaves what was known. */
function stateOf(path: string): AdmissionState {
  return states.get(path) ?? "unknown";
}

/** Why the repository at `path` cannot be shown; `null` when it can, or when nothing says otherwise. */
function blockOf(path: string): BlockedState | null {
  const state = stateOf(path);
  return state === "admitted" || state === "unknown" ? null : state;
}

/** Asked about, and not blocked: background reads may go there. */
function isUsable(path: string): boolean {
  return states.has(path) && !blockOf(path);
}

function check(paths: string[]): Promise<Report[]> {
  const run: Promise<Report[]> = repoAdmissionCheck(paths)
    .catch((): Report[] => paths.map((path) => ({ path, state: stateOf(path) })))
    .then((reports) => {
      for (const { path, state } of reports) {
        if (latest.get(path) !== run) continue;
        if (state === "admitted") barren.delete(path);
        states.set(path, state === "not-opened" && barren.has(path) ? "not-a-repository" : state);
      }
      return reports;
    });
  for (const p of paths) latest.set(p, run);
  return run;
}

async function refresh(paths: string[]): Promise<void> {
  if (paths.length) await check(paths);
}

/**
 * Looks again at blocked folders, by itself: one repaired since it was picked
 * in vain may be opened again. Not while a picker is open.
 */
async function recheck(paths: string[]): Promise<void> {
  if (picking) return;
  for (const p of paths) if (Date.now() - (barren.get(p) ?? 0) > PICK_ECHO_MS) barren.delete(p);
  await refresh(paths);
}

/** Every folder asked about so far, and `more`. */
function refreshKnown(more: string[] = []): Promise<void> {
  return refresh([...new Set([...latest.keys(), ...more])]);
}

// A refusal names the canonical path, which a tab may spell otherwise: all are
// read again, once for a burst.
onRepoRefused(() => {
  rechecking ??= Promise.resolve()
    .then(() => refreshKnown())
    .finally(() => (rechecking = undefined));
});

/**
 * Before a repository is loaded: waits for the answer to the start's question
 * (nothing to wait for when it was not asked), then says why it is blocked,
 * as the latest check of `path` says: one replaced meanwhile decides nothing.
 */
async function enter(path: string): Promise<BlockedState | null> {
  await migration;
  if (!entering) {
    const paths = new Set<string>();
    const done = Promise.resolve().then(() => {
      entering = undefined;
      return check([...paths]);
    });
    entering = { paths, done };
  }
  entering.paths.add(path);
  await entering.done;
  for (let run: Promise<unknown> | undefined = undefined; run !== latest.get(path); ) await (run = latest.get(path));
  return blockOf(path);
}

/** A clone or a fork just ended at `path`. Reports an access that could not be saved. */
async function confirmClone(path: string): Promise<void> {
  const [report] = await check([path]);
  reportSessionOnly(report?.sessionOnly ?? null);
}

async function ask(paths: string[]): Promise<void> {
  for (;;) {
    try {
      return reportSessionOnly((await repoAdmitListed({ reason: "migration", paths }, useI18n().locale.value)).sessionOnly);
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
    // The workspace panel's last folder: it is picked at each opening now.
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
    if (picked.registered) barren.delete(picked.path);
    else barren.set(picked.path, Date.now());
    await refreshKnown([picked.path]);
    return picked.path;
  } finally {
    picking = false;
  }
}

/** Removes the access to a folder. Throws when the removal could not be saved. */
async function forget(path: string): Promise<boolean> {
  try {
    return await repoRegistryForget(path);
  } finally {
    await refreshKnown();
  }
}

export function useRepoAdmission() {
  return { stateOf, blockOf, isUsable, enter, refresh, recheck, confirmClone, migrateOnce, pickRepo, forget };
}
