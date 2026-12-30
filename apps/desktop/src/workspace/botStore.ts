/**
 * botStore.ts: which Bots are enabled, how many times each ran today, and which
 * PR head each already handled (and how: started or skipped), and which head
 * each waits on (the worktree was not at it), in a slot of its own. Keyed by the main worktree root and the Bot file name. Kept in the webview's localStorage; a corrupt or foreign value reads as
 * empty, and a store that throws leaves the state in memory for the page. The
 * store records what was enabled; whether that still matches the file on disk
 * (changed, unknown Action, error) is the catalog's call.
 */
import { ref, type Ref } from "vue";
import type { RunLevel } from "../utils/backend-runs";
import { BOT_STORE_KEY } from "../utils/enabledBots";
import type { BotTrigger } from "./botFile";

export { BOT_STORE_KEY };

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
  /** The head of `prUrl` this Bot decided on (started or skipped); a waiting head is not one. */
  handledHead(repoRoot: string, file: string, prUrl: string): string | null;
  /**
   * The decision on a head is final while the Bot stays on. Turning the Bot on again
   * (`enable`) forgets the heads it skipped; a head it started on is never forgotten.
   */
  markHandled(repoRoot: string, file: string, prUrl: string, headSha: string, outcome: HandledOutcome): void;
  /** The head of `prUrl` the Bot noticed but did not decide on: the worktree was not at it (M2). */
  waitingHead(repoRoot: string, file: string, prUrl: string): string | null;
  /** Notes a head not decided yet: its feed line was written once; decided again later. */
  markWaiting(repoRoot: string, file: string, prUrl: string, headSha: string): void;
  /** Bumped on every write: the list re-renders on it. */
  version: Readonly<Ref<number>>;
}

export type HandledOutcome = "started" | "skipped";

const REPOS_MAX = 200;
const HANDLED_MAX = 100;
const BOTS_MAX = 200;
const ACTION_ID_MAX = 200;
const NAME_MAX = 500;
const HASH_RE = /^[0-9a-f]{64}$/;

interface BotEntry {
  enabled: BotEnable | null;
  day: string | null;
  count: number;
  limitDay: string | null;
  /** No `outcome`: started (also every entry stored before outcomes were kept). */
  handled: Record<string, Handled>;
  /** Per PR, the head noticed but not decided (M2): never in `handled`, so a started head stays there. */
  waiting: Record<string, { head: string; at: number }>;
}
interface Handled {
  head: string;
  at: number;
  outcome?: "skip";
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

/** A real `YYYY-MM-DD` calendar date, or false. */
function isDay(v: unknown): v is string {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/** True for today, or a day at most one day ahead (the clock was set back a little). */
function isCurrentDay(day: string | null, now: number): boolean {
  if (day === null) return false;
  const d = new Date(now);
  const tomorrow = localDay(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime());
  return day >= localDay(now) && day <= tomorrow;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const isStr = (v: unknown): v is string => typeof v === "string";

function parseEnable(v: unknown): BotEnable | null {
  if (!isRecord(v)) return null;
  if (v.level !== "read" && v.level !== "write") return null;
  // `ci-failed` is the only trigger a Bot can be enabled on in this slice.
  if (v.trigger !== "ci-failed") return null;
  if (!isStr(v.botHash) || !HASH_RE.test(v.botHash)) return null;
  if (!isStr(v.actionId) || v.actionId.trim() === "" || v.actionId.length > ACTION_ID_MAX) return null;
  if (!isStr(v.name) || v.name.trim() === "" || v.name.length > NAME_MAX) return null;
  if (typeof v.at !== "number") return null;
  return { level: v.level, botHash: v.botHash, actionId: v.actionId, trigger: v.trigger, name: v.name, at: v.at };
}

/** Keeps the newest HANDLED_MAX entries; `keep` is never the one evicted, whatever the `at` values say. */
function pruneHandled(handled: Record<string, { at: number }>, keep: string | null): void {
  const urls = Object.keys(handled);
  if (urls.length <= HANDLED_MAX) return;
  const others = urls.filter((u) => u !== keep).sort((x, y) => handled[x].at - handled[y].at);
  for (const u of others.slice(0, urls.length - HANDLED_MAX)) delete handled[u];
}

function parseBot(v: unknown): BotEntry | null {
  if (!isRecord(v)) return null;
  const handled: BotEntry["handled"] = Object.create(null);
  if (isRecord(v.handled)) {
    for (const [url, h] of Object.entries(v.handled)) {
      if (!isRecord(h) || !isStr(h.head) || typeof h.at !== "number") continue;
      // Any other outcome reads as started: a head is never re-fired on a value this version did not write.
      handled[url] = h.outcome === "skip" ? { head: h.head, at: h.at, outcome: "skip" } : { head: h.head, at: h.at };
    }
    pruneHandled(handled, null);
  }
  const waiting: BotEntry["waiting"] = Object.create(null);
  if (isRecord(v.waiting)) {
    for (const [url, h] of Object.entries(v.waiting)) {
      if (isRecord(h) && isStr(h.head) && typeof h.at === "number") waiting[url] = { head: h.head, at: h.at };
    }
    pruneHandled(waiting, null);
  }
  return {
    enabled: parseEnable(v.enabled),
    day: isDay(v.day) ? v.day : null,
    count: typeof v.count === "number" && v.count >= 0 ? Math.floor(v.count) : 0,
    limitDay: isDay(v.limitDay) ? v.limitDay : null,
    handled,
    waiting,
  };
}

/** Keeps the newest REPOS_MAX repositories; `keep` is never the one evicted. */
function evictRepos(repos: Repos, keep: string | null): void {
  const all = Object.keys(repos);
  if (all.length <= REPOS_MAX) return;
  const others = all.filter((r) => r !== keep).sort((a, b) => repos[a].at - repos[b].at);
  for (const r of others.slice(0, all.length - REPOS_MAX)) delete repos[r];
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
      if (Object.keys(bots).length >= BOTS_MAX) break;
      const parsed = parseBot(b);
      if (parsed) bots[file] = parsed;
    }
    out[root] = { at: entry.at, bots };
  }
  evictRepos(out, null);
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
    evictRepos(repos, repoRoot);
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
      waiting: Object.create(null),
    };
    fn(entry);
    repo.bots[file] = entry;
    repo.at = deps.now();
    repos[repoRoot] = repo;
    save(repos, repoRoot);
  }

  /** Every reader goes through here (or reads `version` itself), so a computed re-runs on a write. */
  const bot = (repoRoot: string, file: string): BotEntry | undefined => {
    void version.value;
    return load()[repoRoot]?.bots[file];
  };
  const copy = (e: BotEnable | null | undefined): BotEnable | null => (e ? { ...e } : null);

  return {
    version,
    enabled: (repoRoot, file) => copy(bot(repoRoot, file)?.enabled),
    enabledIn(repoRoot) {
      void version.value;
      const out = new Map<string, BotEnable>();
      const bots = load()[repoRoot]?.bots ?? {};
      for (const [file, b] of Object.entries(bots)) if (b.enabled) out.set(file, { ...b.enabled });
      return out;
    },
    anyEnabled() {
      void version.value;
      return Object.values(load()).some((r) => Object.values(r.bots).some((b) => b.enabled));
    },
    enable(repoRoot, file, e) {
      write(repoRoot, file, (b) => {
        b.enabled = { ...e, at: deps.now() };
        // Turned on again: what it skipped (or waited on) is decided anew; a head it started on stays.
        for (const [url, h] of Object.entries(b.handled)) if (h.outcome !== undefined) delete b.handled[url];
        b.waiting = Object.create(null);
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
      // A stored day one day ahead (the clock went back a little) still counts as today.
      return b && isCurrentDay(b.day, deps.now()) ? b.count : 0;
    },
    countRun(repoRoot, file) {
      const today = localDay(deps.now());
      write(repoRoot, file, (b) => {
        const current = isCurrentDay(b.day, deps.now());
        b.count = current ? b.count + 1 : 1;
        b.day = current && b.day! > today ? b.day : today;
      });
    },
    limitNoticedToday(repoRoot, file) {
      return isCurrentDay(bot(repoRoot, file)?.limitDay ?? null, deps.now());
    },
    noteLimit(repoRoot, file) {
      const today = localDay(deps.now());
      write(repoRoot, file, (b) => {
        b.limitDay = isCurrentDay(b.limitDay, deps.now()) && b.limitDay! > today ? b.limitDay : today;
      });
    },
    handledHead(repoRoot, file, prUrl) {
      return bot(repoRoot, file)?.handled[prUrl]?.head ?? null;
    },
    markHandled(repoRoot, file, prUrl, headSha, outcome) {
      write(repoRoot, file, (b) => {
        b.handled[prUrl] = outcome === "started" ? { head: headSha, at: deps.now() } : { head: headSha, at: deps.now(), outcome: "skip" };
        pruneHandled(b.handled, prUrl);
        // Decided: the wait on this PR is over.
        delete b.waiting[prUrl];
      });
    },
    waitingHead: (repoRoot, file, prUrl) => bot(repoRoot, file)?.waiting[prUrl]?.head ?? null,
    markWaiting(repoRoot, file, prUrl, headSha) {
      write(repoRoot, file, (b) => {
        b.waiting[prUrl] = { head: headSha, at: deps.now() };
        pruneHandled(b.waiting, prUrl);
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
