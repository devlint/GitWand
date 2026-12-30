/**
 * actionTrust.ts: which repository Actions the user has trusted. Keyed by the
 * main worktree root, the file name and the content hash, so an edited file
 * needs trust again. Kept in the webview's localStorage; a corrupt or foreign
 * value reads as empty (and is only overwritten by the next `trust`), and a
 * store that throws leaves trust in memory for the page.
 */
export const ACTION_TRUST_KEY = "gitwand-action-trust";
export type TrustState = "trusted" | "untrusted" | "changed";
export interface ActionTrust {
  state(repoRoot: string, fileName: string, hash: string): TrustState;
  /** Trusts exactly these (name, hash) pairs for the repository. */
  trust(repoRoot: string, files: readonly { name: string; hash: string }[]): void;
}

const HASHES_PER_FILE = 5;
const REPOS_MAX = 200;

interface RepoEntry {
  at: number;
  files: Record<string, string[]>;
}
type Repos = Record<string, RepoEntry>;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parse(raw: string | null): Repos {
  const out: Repos = Object.create(null);
  if (raw === null) return out;
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    return out;
  }
  if (!isRecord(doc) || doc.v !== 1 || !isRecord(doc.repos)) return out;
  for (const [root, entry] of Object.entries(doc.repos)) {
    if (!isRecord(entry) || typeof entry.at !== "number" || !isRecord(entry.files)) continue;
    const files: Record<string, string[]> = Object.create(null);
    for (const [name, hashes] of Object.entries(entry.files)) {
      if (Array.isArray(hashes)) files[name] = hashes.filter((h): h is string => typeof h === "string");
    }
    out[root] = { at: entry.at, files };
  }
  return out;
}

export function createActionTrust(deps: {
  store: Pick<Storage, "getItem" | "setItem">;
  now(): number;
}): ActionTrust {
  // The last value this page wrote: used when the store cannot be read or written.
  let mem: Repos | null = null;
  let memWins = false;
  // The last raw string read or written and what it parsed to: `state` does not
  // re-parse an unchanged value, and another window's write changes the string.
  let lastRaw: string | null | undefined;
  let lastParsed: Repos | null = null;

  function load(): Repos {
    if (memWins && mem) return mem;
    try {
      const raw = deps.store.getItem(ACTION_TRUST_KEY);
      if (lastParsed && raw === lastRaw) return lastParsed;
      lastRaw = raw;
      lastParsed = parse(raw);
      return lastParsed;
    } catch {
      return mem ?? parse(null);
    }
  }

  return {
    state(repoRoot, fileName, hash) {
      const hashes = load()[repoRoot]?.files[fileName];
      if (!hashes || hashes.length === 0) return "untrusted";
      return hashes.includes(hash) ? "trusted" : "changed";
    },
    trust(repoRoot, files) {
      const repos = load();
      const entry: RepoEntry = repos[repoRoot] ?? { at: 0, files: Object.create(null) };
      entry.at = deps.now();
      for (const { name, hash } of files) {
        const kept = (entry.files[name] ?? []).filter((h) => h !== hash);
        kept.push(hash);
        entry.files[name] = kept.slice(-HASHES_PER_FILE);
      }
      repos[repoRoot] = entry;
      // The repository being written is never the one evicted, whatever the stored `at` values say.
      const others = Object.keys(repos).filter((r) => r !== repoRoot);
      if (others.length + 1 > REPOS_MAX) {
        others.sort((a, b) => repos[a].at - repos[b].at);
        for (const r of others.slice(0, others.length + 1 - REPOS_MAX)) delete repos[r];
      }
      mem = repos;
      try {
        const raw = JSON.stringify({ v: 1, repos });
        deps.store.setItem(ACTION_TRUST_KEY, raw);
        lastRaw = raw;
        lastParsed = repos;
        memWins = false;
      } catch {
        memWins = true;
      }
    },
  };
}

let shared: ActionTrust | null = null;
/** The app's trust store, on localStorage (memory only where it is missing). */
export function sharedActionTrust(): ActionTrust {
  if (!shared) {
    let store: Pick<Storage, "getItem" | "setItem">;
    try {
      store = localStorage;
    } catch {
      store = { getItem: () => null, setItem: () => { throw new Error("no storage"); } };
    }
    shared = createActionTrust({ store, now: () => Date.now() });
  }
  return shared;
}
