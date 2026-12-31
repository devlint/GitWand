/**
 * The activity feed: a persisted, newest-first log of what happened in the
 * workspace (agent blocked, PR opened, CI failed...). Entries survive a reload
 * for 7 days, capped at 500. Pure store: the notifiers record, the UI reads.
 */
import { computed, ref, type ComputedRef, type Ref } from "vue";

export type FeedKind =
  | "blocked" | "your-turn" | "agent-finished" | "agent-failed"
  | "pr-new" | "pr-closed" | "ci-failed" | "ci-passed"
  | "review-requested" | "review-decided" | "pr-comment"
  | "bot-started" | "bot-skipped" | "guard-refused" | "guard-moved";

/**
 * What a "run it by hand" button needs: the Action's key and the failure it
 * answers. Set on a Bot's skip line when a person's session was open (D12).
 */
export interface FeedLaunch {
  key: string;
  prNumber: number;
  prUrl: string;
  headSha: string;
}

export interface FeedEntry {
  id: string;
  at: number;
  kind: FeedKind;
  repoPath: string;
  taskPath: string;
  title: string;
  body: string;
  read: boolean;
  sessionId?: number;
  prNumber?: number;
  /** A Bot's skip line: the button that starts the same Action through the form. */
  launch?: FeedLaunch;
  /** The Action's display name, for the button's label (`body` stays the task label). */
  actionName?: string;
}

export type NewEntry = Omit<FeedEntry, "id" | "at" | "read">;

export const FEED_KEY = "gitwand-activity-feed";
export const FEED_MAX_ENTRIES = 500;
export const FEED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const FEED_WRITE_DEBOUNCE_MS = 500;

const KINDS: ReadonlySet<string> = new Set<FeedKind>([
  "blocked", "your-turn", "agent-finished", "agent-failed",
  "pr-new", "pr-closed", "ci-failed", "ci-passed",
  "review-requested", "review-decided", "pr-comment",
  "bot-started", "bot-skipped", "guard-refused", "guard-moved",
]);

/** The longest `actionName` a stored entry may carry. */
export const FEED_ACTION_NAME_MAX = 200;
/** The longest strings a stored `launch` may carry: a key, a URL, a sha. */
const LAUNCH_KEY_MAX = 64;
const LAUNCH_URL_MAX = 2048;
const LAUNCH_SHA_MAX = 64;

const boundedString = (x: unknown, max: number): x is string => typeof x === "string" && x.length > 0 && x.length <= max;

function isLaunch(x: unknown): x is FeedLaunch {
  if (typeof x !== "object" || x === null || Array.isArray(x)) return false;
  const l = x as Record<string, unknown>;
  return (
    boundedString(l.key, LAUNCH_KEY_MAX) &&
    typeof l.prNumber === "number" && Number.isSafeInteger(l.prNumber) && l.prNumber > 0 &&
    boundedString(l.prUrl, LAUNCH_URL_MAX) &&
    boundedString(l.headSha, LAUNCH_SHA_MAX)
  );
}

/** Drop entries older than 7 days, keep the newest 500, newest first. */
export function pruneEntries(entries: FeedEntry[], now: number): FeedEntry[] {
  return entries
    .filter((e) => now - e.at <= FEED_MAX_AGE_MS)
    .sort((a, b) => b.at - a.at)
    .slice(0, FEED_MAX_ENTRIES);
}

function isEntry(x: unknown): x is FeedEntry {
  if (typeof x !== "object" || x === null) return false;
  const e = x as Record<string, unknown>;
  return (
    typeof e.id === "string" &&
    typeof e.at === "number" &&
    typeof e.kind === "string" && KINDS.has(e.kind) &&
    typeof e.repoPath === "string" &&
    typeof e.taskPath === "string" &&
    typeof e.title === "string" &&
    typeof e.body === "string" &&
    typeof e.read === "boolean" &&
    (e.sessionId === undefined || typeof e.sessionId === "number") &&
    (e.prNumber === undefined || typeof e.prNumber === "number") &&
    (e.launch === undefined || isLaunch(e.launch)) &&
    (e.actionName === undefined || boundedString(e.actionName, FEED_ACTION_NAME_MAX))
  );
}

/** Parse the stored value; anything unexpected yields an empty or partial feed, never a throw. */
export function readFeed(raw: string | null, now: number): FeedEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { v?: unknown; entries?: unknown } | null;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.entries)) return [];
    return pruneEntries(parsed.entries.filter(isEntry), now);
  } catch {
    return [];
  }
}

export interface ActivityFeed {
  entries: Readonly<Ref<FeedEntry[]>>;
  unreadCount: ComputedRef<number>;
  unreadByTask: ComputedRef<ReadonlyMap<string, number>>;
  record(e: NewEntry): FeedEntry;
  markRead(id: string): void;
  markTaskRead(taskPath: string): void;
  /** `only`: the entries it covers; every one without it. */
  markAllRead(only?: (e: FeedEntry) => boolean): void;
  clear(only?: (e: FeedEntry) => boolean): void;
  /** "You are looking at this": an entry it accepts is born read. */
  setSeen(fn: ((e: NewEntry) => boolean) | null): void;
  flush(): void;
}

export function createActivityFeed(deps: {
  storage: Pick<Storage, "getItem" | "setItem">;
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
}): ActivityFeed {
  let initial: FeedEntry[] = [];
  try {
    initial = readFeed(deps.storage.getItem(FEED_KEY), deps.now());
  } catch {
    initial = [];
  }
  const entries = ref<FeedEntry[]>(initial);
  let seen: ((e: NewEntry) => boolean) | null = null;
  let counter = 0;
  let timer: unknown = null;

  const unreadCount = computed(() => entries.value.reduce((n, e) => n + (e.read ? 0 : 1), 0));
  const unreadByTask = computed(() => {
    const m = new Map<string, number>();
    for (const e of entries.value) if (!e.read) m.set(e.taskPath, (m.get(e.taskPath) ?? 0) + 1);
    return m as ReadonlyMap<string, number>;
  });

  function write() {
    if (timer !== null) {
      deps.clearTimeout(timer);
      timer = null;
    }
    try {
      deps.storage.setItem(FEED_KEY, JSON.stringify({ v: 1, entries: entries.value }));
    } catch {
      // Quota or denied storage: the feed stays in memory.
    }
  }
  function schedule() {
    if (timer !== null) deps.clearTimeout(timer);
    timer = deps.setTimeout(write, FEED_WRITE_DEBOUNCE_MS);
  }

  return {
    entries,
    unreadCount,
    unreadByTask,
    record(e) {
      const at = deps.now();
      const entry: FeedEntry = {
        ...e,
        id: `${at.toString(36)}-${counter++}`,
        at,
        read: seen ? seen(e) : false,
      };
      entries.value = pruneEntries([entry, ...entries.value], at);
      schedule();
      return entry;
    },
    markRead(id) {
      if (!entries.value.some((e) => e.id === id && !e.read)) return;
      entries.value = entries.value.map((e) => (e.id === id && !e.read ? { ...e, read: true } : e));
      schedule();
    },
    markTaskRead(taskPath) {
      if (!entries.value.some((e) => e.taskPath === taskPath && !e.read)) return;
      entries.value = entries.value.map((e) => (e.taskPath === taskPath && !e.read ? { ...e, read: true } : e));
      schedule();
    },
    markAllRead(only = () => true) {
      if (!entries.value.some((e) => !e.read && only(e))) return;
      entries.value = entries.value.map((e) => (e.read || !only(e) ? e : { ...e, read: true }));
      schedule();
    },
    clear(only = () => true) {
      entries.value = entries.value.filter((e) => !only(e));
      schedule();
    },
    setSeen(fn) {
      seen = fn;
    },
    flush: write,
  };
}

let singleton: ActivityFeed | null = null;
let pagehide: (() => void) | null = null;

/** The window-wide feed over localStorage; flushed when the page is hidden. */
export function useActivityFeed(): ActivityFeed {
  if (!singleton) {
    let storage: Pick<Storage, "getItem" | "setItem">;
    try {
      storage = window.localStorage;
    } catch {
      // Storage blocked (SecurityError): keep the feed in memory.
      storage = { getItem: () => null, setItem: () => {} };
    }
    const feed = createActivityFeed({
      storage,
      now: () => Date.now(),
      setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
      clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
    });
    pagehide = () => feed.flush();
    window.addEventListener("pagehide", pagehide);
    singleton = feed;
  }
  return singleton;
}

export function __resetActivityFeedForTests(): void {
  if (pagehide && typeof window !== "undefined") window.removeEventListener("pagehide", pagehide);
  pagehide = null;
  singleton = null;
}
