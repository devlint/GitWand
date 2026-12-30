import { gitCheckEmbeddedRepo } from "../utils/backend";
import { folderKey } from "../workspace/paths";
import { useI18n } from "./useI18n";

/**
 * Tabs opened from a repository on something inside it: a submodule or a nested
 * repository. Opening a tab runs git there, and a clone may hold a folder that
 * only looks like a repository, so the backend looks at it first.
 *
 * Where such a tab came from is remembered: what is on disk may have changed
 * when the tab is restored, or opened again from the recent folders.
 * `useRepoAdmission` asks `lookInside` with each of its checks. A folder picked
 * in the system's window has no origin (`pickRepo` calls `forgetOrigin`).
 */
interface Origin {
  repo: string;
  path: string;
}

const STORAGE_KEY = "gitwand-submodule-tabs";

function load(): Map<string, Origin> {
  try {
    const entries: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
    if (!Array.isArray(entries)) return new Map();
    return new Map(
      entries.filter(
        (e): e is [string, Origin] =>
          Array.isArray(e) && typeof e[0] === "string" && typeof e[1]?.repo === "string" && typeof e[1]?.path === "string",
      ),
    );
  } catch {
    return new Map();
  }
}

function save(origins: Map<string, Origin>) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([...origins]));
  } catch {
    /* not fatal: persistence is best-effort */
  }
}

const withoutTrailingSlash = (path: string) => path.replace(/\/+$/, "") || path;

/** The tabs in `origins` on the folder `path`: on Windows, the picker and a tab write it differently. */
const tabsOn = (origins: Map<string, Origin>, path: string) =>
  [...origins.keys()].filter((tab) => folderKey(tab) === folderKey(path));

export function hasOrigin(path: string): boolean {
  return tabsOn(load(), path).length > 0;
}

/** The user picked this folder: it is their choice from now on. */
export function forgetOrigin(path: string) {
  const origins = load();
  const tabs = tabsOn(origins, path);
  for (const tab of tabs) origins.delete(tab);
  if (tabs.length) save(origins);
}

/**
 * What is at `path` now, when it was opened from a repository around it; `null`
 * otherwise. Rejects when it cannot tell. Waits for what is running in that
 * repository (a fetch, an update), however long.
 */
export async function lookInside(path: string) {
  const origins = load();
  const origin = origins.get(tabsOn(origins, path)[0]);
  return origin ? gitCheckEmbeddedRepo(origin.repo, origin.path, true) : null;
}

export function useSubmoduleTabs(options: {
  openTab: (path: string) => unknown;
  /** The open tabs and the recent folders: what can be opened again. */
  knownPaths: () => string[];
  /** Tells the user why nothing was opened. */
  report: (message: string) => void;
}) {
  const { t } = useI18n();

  async function check({ repo, path }: Origin): Promise<boolean> {
    try {
      const answer = await gitCheckEmbeddedRepo(repo, path);
      if (answer === "ok") return true;
      options.report(
        answer === "not-initialized" ? t("submodule.openNotInitialized", path) : t("submodule.openRefused", path),
      );
    } catch (err) {
      options.report(t("submodule.openUnchecked", path, err instanceof Error ? err.message : String(err)));
    }
    return false;
  }

  /** Opens `path`, relative to `repo`, in a tab of its own. */
  async function openInside(repo: string, path: string): Promise<void> {
    // `git status` ends a folder with a slash.
    const origin = { repo, path: withoutTrailingSlash(path) };
    if (!(await check(origin))) return;
    const origins = load();
    const around = /^([A-Za-z]:|\\\\)/.test(repo) ? repo.replace(/[\\/]+$/, "") : repo.replace(/\/+$/, "");
    const tab = `${around}/${origin.path}`;
    for (const same of tabsOn(origins, tab)) origins.delete(same);
    origins.set(tab, origin);
    options.openTab(tab);
    const known = new Set(options.knownPaths().map(folderKey));
    for (const path of [...origins.keys()]) if (!known.has(folderKey(path))) origins.delete(path);
    save(origins);
  }

  return { openInside };
}
