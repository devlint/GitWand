/**
 * botStore.ts: which Bots are enabled, how many times each ran today, and which
 * PR head each already handled. Keyed by the main worktree root and the Bot file
 * name. Kept in the webview's localStorage; a corrupt or foreign value reads as
 * empty, and a store that throws leaves the state in memory for the page. The
 * store records what was enabled; whether that still matches the file on disk
 * (changed, unknown Action, error) is the catalog's call.
 */
import { ref, type Ref } from "vue";
import type { RunLevel } from "../utils/backend-runs";
import type { BotTrigger } from "./botFile";

export const BOT_STORE_KEY = "gitwand-bots";

export interface BotEnable {
  level: RunLevel;
  botHash: string;
  actionId: string;
  trigger: BotTrigger;
  name: string;
  at: number;
}

export interface BotStore {
  enabled(repoRoot: string, file: string): BotEnable | null;
  /** Every enabled Bot of a repository, by file name. */
  enabledIn(repoRoot: string): ReadonlyMap<string, BotEnable>;
  anyEnabled(): boolean;
  enable(repoRoot: string, file: string, e: Omit<BotEnable, "at">): void;
  disable(repoRoot: string, file: string): void;
  runsToday(repoRoot: string, file: string): number;
  countRun(repoRoot: string, file: string): void;
  limitNoticedToday(repoRoot: string, file: string): boolean;
  noteLimit(repoRoot: string, file: string): void;
  handledHead(repoRoot: string, file: string, prUrl: string): string | null;
  markHandled(repoRoot: string, file: string, prUrl: string, headSha: string): void;
  /** Bumped on every write: the list re-renders on it. */
  version: Readonly<Ref<number>>;
}

const REPOS_MAX = 200;
const HANDLED_MAX = 100;

interface BotEntry {
  enabled: BotEnable | null;
  day: string | null;
  count: number;
  limitDay: string | null;
  handled: Record<string, { head: string; at: number }>;
}
interface RepoEntry {
  at: number;
  bots: Record<string, BotEntry>;
}
type Repos = Record<string, RepoEntry>;

/** The local calendar day of `ms`: "YYYY-MM-DD". */
export function localDay(ms: number): string {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isStr = (v: unknown): v is string => typeof v === "string";

function parseEnable(v: unknown): BotEnable | null {
  if (!isRecord(v)) return null;
  if (!isStr(v.level) || !isStr(v.botHash) || !isStr(v.actionId) || !isStr(v.trigger) || !isStr(v.name)) return null;
  if (typeof v.at !== "number") return null;
  return {
    level: v.level as RunLevel,
    botHash: v.botHash,
    actionId: v.actionId,
    trigger: v.trigger as BotTrigger,
    name: v.name,
    at: v.at,
  };
}

function parseBot(v: unknown): BotEntry | null {
  if (!isRecord(v)) return null;
  const handled: BotEntry["handled"] = Object.create(null);
  if (isRecord(v.handled)) {
    for (const [url, h] of Object.entries(v.handled)) {
      if (isRecord(h) && isStr(h.head) && typeof h.at === "number") handled[url] = { head: h.head, at: h.at };
    }
  }
  return {
    enabled: parseEnable(v.enabled),
    day: isStr(v.day) ? v.day : null,
    count: typeof v.count === "number" && v.count >= 0 ? Math.floor(v.count) : 0,
    limitDay: isStr(v.limitDay) ? v.limitDay : null,
    handled,
  };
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
    if (!isRecord(entry) || typeof entry.at !== "number" || !isRecord(entry.bots)) continue;
    const bots: Record<string, BotEntry> = Object.create(null);
    for (const [file, b] of Object.entries(entry.bots)) {
      const parsed = parseBot(b);
      if (parsed) bots[file] = parsed;
    }
    out[root] = { at: entry.at, bots };
  }
  return out;
}

export function createBotStore(deps: {
  store: Pick<Storage, "getItem" | "setItem">;
  now(): number;
}): BotStore {
  const version = ref(0);
  // The last value this page wrote: used when the store cannot be read or written.
  let mem: Repos | null = null;
  let memWins = false;
  let lastRaw: string | null | undefined;
  let lastParsed: Repos | null = null;

  function load(): Repos {
    if (memWins && mem) return mem;
    try {
      const raw = deps.store.getItem(BOT_STORE_KEY);
      if (lastParsed && raw === lastRaw) return lastParsed;
      lastRaw = raw;
      lastParsed = parse(raw);
      return lastParsed;
    } catch {
      if (!mem) mem = parse(null);
      memWins = true;
      return mem;
    }
  }

  function save(repos: Repos, repoRoot: string): void {
    const others = Object.keys(repos).filter((r) => r !== repoRoot);
    if (others.length + 1 > REPOS_MAX) {
      others.sort((a, b) => repos[a].at - repos[b].at);
      for (const r of others.slice(0, others.length + 1 - REPOS_MAX)) delete repos[r];
    }
    mem = repos;
    try {
      const raw = JSON.stringify({ v: 1, repos });
      deps.store.setItem(BOT_STORE_KEY, raw);
      lastRaw = raw;
      lastParsed = repos;
      memWins = false;
    } catch {
      memWins = true;
    }
    version.value++;
  }

  /** Mutates one Bot's entry and persists; the repository's `at` is the write time. */
  function write(repoRoot: string, file: string, fn: (b: BotEntry) => void): void {
    const repos = load();
    const repo: RepoEntry = repos[repoRoot] ?? { at: 0, bots: Object.create(null) };
    const entry: BotEntry = repo.bots[file] ?? {
      enabled: null,
      day: null,
      count: 0,
      limitDay: null,
      handled: Object.create(null),
    };
    fn(entry);
    repo.bots[file] = entry;
    repo.at = deps.now();
    repos[repoRoot] = repo;
    save(repos, repoRoot);
  }

  const bot = (repoRoot: string, file: string): BotEntry | undefined => load()[repoRoot]?.bots[file];

  return {
    version,
    enabled: (repoRoot, file) => bot(repoRoot, file)?.enabled ?? null,
    enabledIn(repoRoot) {
      void version.value;
      const out = new Map<string, BotEnable>();
      const bots = load()[repoRoot]?.bots ?? {};
      for (const [file, b] of Object.entries(bots)) if (b.enabled) out.set(file, b.enabled);
      return out;
    },
    anyEnabled() {
      return Object.values(load()).some((r) => Object.values(r.bots).some((b) => b.enabled));
    },
    enable(repoRoot, file, e) {
      write(repoRoot, file, (b) => {
        b.enabled = { ...e, at: deps.now() };
      });
    },
    disable(repoRoot, file) {
      if (!bot(repoRoot, file)?.enabled) return;
      write(repoRoot, file, (b) => {
        b.enabled = null;
      });
    },
    runsToday(repoRoot, file) {
      const b = bot(repoRoot, file);
      return b && b.day === localDay(deps.now()) ? b.count : 0;
    },
    countRun(repoRoot, file) {
      const today = localDay(deps.now());
      write(repoRoot, file, (b) => {
        b.count = b.day === today ? b.count + 1 : 1;
        b.day = today;
      });
    },
    limitNoticedToday(repoRoot, file) {
      return bot(repoRoot, file)?.limitDay === localDay(deps.now());
    },
    noteLimit(repoRoot, file) {
      const today = localDay(deps.now());
      write(repoRoot, file, (b) => {
        b.limitDay = today;
      });
    },
    handledHead: (repoRoot, file, prUrl) => bot(repoRoot, file)?.handled[prUrl]?.head ?? null,
    markHandled(repoRoot, file, prUrl, headSha) {
      write(repoRoot, file, (b) => {
        b.handled[prUrl] = { head: headSha, at: deps.now() };
        const urls = Object.keys(b.handled);
        if (urls.length > HANDLED_MAX) {
          urls.sort((x, y) => b.handled[x].at - b.handled[y].at);
          for (const u of urls.slice(0, urls.length - HANDLED_MAX)) delete b.handled[u];
        }
      });
    },
  };
}

let shared: BotStore | null = null;
/** The app's Bot store, on localStorage (memory only where it is missing). */
export function sharedBotStore(): BotStore {
  if (!shared) {
    let store: Pick<Storage, "getItem" | "setItem">;
    try {
      store = localStorage;
    } catch {
      store = { getItem: () => null, setItem: () => { throw new Error("no storage"); } };
    }
    shared = createBotStore({ store, now: () => Date.now() });
  }
  return shared;
}

/** Test reset: the next `sharedBotStore()` is a fresh one. */
export function resetSharedBotStore(): void {
  shared = null;
}
