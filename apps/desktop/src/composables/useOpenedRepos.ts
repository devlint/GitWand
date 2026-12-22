/**
 * The folders the user opened, for Settings to list and forget. The backend
 * keeps the list; this shows what it stores. Whether a folder is still there
 * is asked folder by folder, after the list is shown: a disk that does not
 * answer holds up its own mark only.
 */
import { nextTick, ref, shallowReactive, shallowRef } from "vue";
import { repoAdmissionCheck, repoRegistryList, type RegistryRow } from "../utils/backend";
import { isUnderPath } from "../utils/paths";
import { unsavedWork } from "../utils/unsavedWork";
import { useRepoAdmission, type AdmissionState } from "./useRepoAdmission";

/** As for the folders on screen (`useRepoAdmission`). */
const LOOK_MS = 10_000;
/** Folders looked at together. */
const LOOKS = 6;

/** What the last look at each listed folder said. */
const found = shallowReactive(new Map<string, AdmissionState>());
/**
 * The looks whose call has not ended, those given up on included: a dead disk
 * may hold a thread of the backend for ever, so none is asked about twice.
 */
const asked = new Set<string>();

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const inTime = <T>(call: Promise<T>): Promise<T | null> =>
  Promise.race([call, new Promise<null>((r) => setTimeout(() => r(null), LOOK_MS))]);

async function look(path: string): Promise<void> {
  if (asked.has(path)) return;
  asked.add(path);
  let ended = false;
  const call = repoAdmissionCheck([path])
    .then(([report]) => report?.state ?? "no-answer", () => "no-answer" as const)
    .then((state) => {
      ended = true;
      asked.delete(path);
      found.set(path, state);
    });
  await inTime(call);
  if (!ended) found.set(path, "no-answer");
}

export function useOpenedRepos() {
  const { stateOf, forget: removeAccess } = useRepoAdmission();
  const rows = shallowRef<RegistryRow[]>([]);
  /** Whether the list was read once: before that, no row does not mean none. */
  const read = ref(false);
  const loading = ref(false);
  const readError = ref<string | null>(null);
  /** The path being forgotten, its question included. */
  const forgetting = ref<string | null>(null);
  const forgetError = ref<{ path: string; why: string } | null>(null);

  // Reads can overlap (Settings opened, then a removal): the latest one counts.
  let latest = 0;

  async function readList(): Promise<boolean> {
    const mine = ++latest;
    loading.value = true;
    try {
      const answer = await repoRegistryList();
      if (mine !== latest) return false;
      rows.value = answer;
      read.value = true;
      readError.value = null;
      return true;
    } catch (e) {
      if (mine === latest) readError.value = errorText(e);
      return false;
    } finally {
      if (mine === latest) loading.value = false;
    }
  }

  /** Ends once the list is shown; the marks follow. */
  async function load(): Promise<void> {
    if (!(await readList())) return;
    // The interface follows the folders it has open: their state is known.
    const left = rows.value.map((r) => r.path).filter((p) => stateOf(p) === "unknown");
    const next = async (): Promise<void> => {
      for (let path = left.shift(); path !== undefined; path = left.shift()) await look(path);
    };
    for (let i = 0; i < LOOKS; i++) void next();
  }

  function markOf(path: string): "missing" | "no-answer" | null {
    const known = stateOf(path);
    const state = known === "unknown" ? found.get(path) : known;
    return state === "missing" || state === "no-answer" ? state : null;
  }

  /** Those of `folders` that nothing would open any more without `entry`. */
  async function losing(folders: string[], entry: string): Promise<string[]> {
    const ask = async (folder: string, without?: string) =>
      (await inTime(repoAdmissionCheck([folder], without)).catch(() => null))?.[0]?.state;
    const lost = await Promise.all(
      folders.map(async (folder) => {
        const [now, then] = await Promise.all([ask(folder), ask(folder, entry)]);
        // The backend cannot tell (its disk is away): by its place, then.
        if (!now || !then || now === "missing") return isUnderPath(folder, entry);
        return now === "admitted" && then !== "admitted";
      }),
    );
    return folders.filter((_, i) => lost[i]);
  }

  /**
   * Takes `path` off the list, after a question when unsaved work on screen
   * needs it. Whether it is off: a no and a failure (`forgetError`) keep it.
   */
  async function forget(path: string): Promise<boolean> {
    if (forgetting.value !== null) return false;
    forgetting.value = path;
    forgetError.value = null;
    let release: (() => void) | null = null;
    try {
      const work = unsavedWork();
      const folders = work ? await losing(work.folders(), path) : [];
      if (work && folders.length && !(release = await work.mayForget(folders, path))) return false;
      try {
        await removeAccess(path, folders);
      } catch (e) {
        // Maybe removed until the app quits only: the list says what holds.
        forgetError.value = { path, why: errorText(e) };
      }
      await readList();
      // The interface has seen the new states by now.
      await nextTick();
      return !rows.value.some((r) => r.path === path);
    } finally {
      release?.();
      forgetting.value = null;
    }
  }

  return { rows, read, loading, readError, forgetting, forgetError, markOf, load, forget };
}
