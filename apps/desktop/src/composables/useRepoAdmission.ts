import { shallowReactive } from "vue";
import { pickFolder, repoAdmissionCheck, repoAdmitListed, type AdmissionReport } from "../utils/backend";
import { reportSessionOnly } from "../utils/sessionOnly";
import { useI18n } from "./useI18n";

/**
 * Whether the backend may work in the folders the interface shows. It keeps
 * the list of opened folders; this only mirrors its answers, shared by the
 * classic interface and the workspace. In the main chunk: keep it small.
 */
export type AdmissionState = AdmissionReport["state"] | "unknown";

/** The most folders the backend takes at once (`MAX_LISTED` in Rust). */
const MAX_LISTED = 25;

const states = shallowReactive(new Map<string, AdmissionState>());
/** Path → its latest check: an older one that answers later is ignored. */
const latest = new Map<string, number>();
let checks = 0;
let migration: Promise<void> | undefined;
let endMigration!: () => void;
/** Resolves once `migrateOnce`, called by `main.ts`, has its answer. Waiting starts nothing. */
const migrated = new Promise<void>((resolve) => (endMigration = resolve));

/** `unknown` until a check has answered, and after one that failed. */
function stateOf(path: string): AdmissionState {
  return states.get(path) ?? "unknown";
}

async function check(paths: string[]) {
  const id = ++checks;
  for (const p of paths) latest.set(p, id);
  const reports: { path: string; state: AdmissionState; sessionOnly?: string | null }[] =
    await repoAdmissionCheck(paths).catch(() => paths.map((path) => ({ path, state: "unknown" as const })));
  for (const { path, state } of reports) if (latest.get(path) === id) states.set(path, state);
  return reports;
}

async function refresh(paths: string[]): Promise<void> {
  if (paths.length) await check(paths);
}

/**
 * A clone or a fork just ended at `path`: `false` when the backend answers
 * that it may not work there. Reports an access that could not be saved.
 */
async function confirmClone(path: string): Promise<boolean> {
  const [report] = await check([path]);
  reportSessionOnly(report?.sessionOnly ?? null);
  return report?.state === "admitted" || report?.state === "unknown";
}

/**
 * Asks to keep access to the folders known before the registry existed (the
 * first ones first). Sent at every start, an empty list included: the backend
 * remembers that it was asked and refuses afterwards. Never rejects, since the
 * app mounts after it; a folder left out keeps its tab.
 */
function migrateOnce(paths: string[]): Promise<void> {
  try {
    // The workspace panel's last folder: it is picked at each opening now.
    localStorage.removeItem("gitwand-workspace-dir");
  } catch {
    // No storage: nothing was kept.
  }
  const known = [...new Set(paths)].filter((p) => p && typeof p === "string").slice(0, MAX_LISTED);
  return (migration ??= repoAdmitListed({ reason: "migration", paths: known }, useI18n().locale.value)
    .then(
      (answer) => reportSessionOnly(answer.sessionOnly),
      (err) => console.info("[repo access]", err),
    )
    .then(endMigration));
}

/** Opens the picker at `path`. Returns what was picked, maybe another folder; throws when that failed. */
async function reopen(path: string): Promise<string | null> {
  const picked = await pickFolder("repo", path);
  if (picked) await refresh([...new Set([path, picked])]);
  return picked;
}

export function useRepoAdmission() {
  return { stateOf, refresh, confirmClone, migrateOnce, migrated, reopen };
}
