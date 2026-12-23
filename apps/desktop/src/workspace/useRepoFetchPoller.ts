// useRepoFetchPoller.ts — keeps the shown task's repository fresh for Session's status bar:
// fetch on show, then every 30 s, one shared in-flight fetch per repository, none while the
// window is hidden or the repository's folder may not be used. Lazy: lives in the workspace
// chunk, never imported from the main chunk.

import { computed, onScopeDispose, ref, watch, type Ref } from "vue";
import { useRepoAdmission } from "../composables/useRepoAdmission";
import { gitExec, gitFetch, type GitPushPullResult } from "../utils/backend";
import type { FetchMeta } from "./branchFreshness";

export const FETCH_INTERVAL_MS = 30_000;

/** Fetch `repo`: one remote when `remote` is given, else git's default (`git fetch --prune`). */
type FetchFn = (repo: string, remote?: string) => Promise<GitPushPullResult>;

export interface RepoFetchDeps {
  /** Names of the repository's remotes; empty means no remote. Default: `git remote`. */
  readRemotes?: (repo: string) => Promise<string>;
  /** Classifies a failure: false means offline. Default: `navigator.onLine`, no network call. */
  online?: () => Promise<boolean>;
  now?: () => number;
}

interface RepoEntry {
  meta: Ref<FetchMeta>;
  inflight: Promise<void> | null;
  /** The remotes the fetch in flight covers; null: git's default remote. */
  inflightRemotes: readonly string[] | null;
  /** Pull / push actions running in one of the repository's worktrees: the ticks skip meanwhile. */
  holds: number;
  /** Calls waiting for the fetch in flight to end before they run theirs: `whenRepoIdle` waits for them too. */
  queued: Set<Promise<void>>;
  lastAttempt: number | null;
  remoteChecked: boolean;
  /** Bumped when the repo is shown again, so a run in flight re-reads the remotes. */
  gen: number;
}

const entries = new Map<string, RepoEntry>();

function entry(repo: string): RepoEntry {
  let e = entries.get(repo);
  if (!e) {
    e = {
      meta: ref<FetchMeta>({ lastOk: null, lastError: null, hasRemote: true }),
      inflight: null,
      inflightRemotes: null,
      holds: 0,
      queued: new Set(),
      lastAttempt: null,
      remoteChecked: false,
      gen: 0,
    };
    entries.set(repo, e);
  }
  return e;
}

// Network causes only: an HTTP 401/403 or an SSL failure also says "unable to access".
const OFFLINE_RE =
  /could not resolve host|temporary failure in name resolution|connection (timed out|refused)|operation timed out|network is unreachable|no route to host|ssh: connect to host|resolving timed out|failed to connect to .*couldn't connect to server/i;

const browserOnline = async (): Promise<boolean> => typeof navigator === "undefined" || navigator.onLine !== false;

async function defaultReadRemotes(repo: string): Promise<string> {
  const r = await gitExec(repo, ["remote"]);
  return r.exitCode === 0 ? r.stdout : "origin"; // can't tell: assume a remote exists
}

const defaultFetch: FetchFn = (r, remote) => (remote === undefined ? gitFetch(r) : gitFetch(r, undefined, remote));

/** Whether a fetch of `have` (null: the default remote) also covers `want`. */
function covers(have: readonly string[] | null, want: readonly string[]): boolean {
  if (want.length === 0) return have === null;
  return have !== null && want.every((r) => have.includes(r));
}

/**
 * Fetch `repo`: each of `remotes` in turn (the task's upstream remote, the target's), or git's
 * default remote when the list is empty. One fetch in flight per repository: a call joins the
 * one running when it covers the same remotes, else runs after it. A run succeeds only when
 * every remote it fetches does; the first failure classifies it. Never rejects.
 */
export function repoFetch(
  repo: string,
  fetch: FetchFn = defaultFetch,
  deps: RepoFetchDeps = {},
  remotes: readonly string[] = [],
): Promise<void> {
  const e = entry(repo);
  if (e.inflight) {
    if (covers(e.inflightRemotes, remotes)) return e.inflight;
    // Queued, and published (`queued`) so `whenRepoIdle` also waits for it. When its turn
    // comes with a pull or push holding the repository, it is skipped: the next tick, or the
    // re-read after the action, catches up. Never a fetch beside the action's own.
    const queued: Promise<void> = e.inflight
      .then(() => (e.holds > 0 ? undefined : repoFetch(repo, fetch, deps, remotes)))
      .finally(() => e.queued.delete(queued));
    e.queued.add(queued);
    return queued;
  }
  const now = deps.now ?? Date.now;
  const run = async () => {
    e.lastAttempt = now();
    if (!e.remoteChecked) {
      let g: number;
      do {
        g = e.gen;
        let has = true;
        try {
          has = (await (deps.readRemotes ?? defaultReadRemotes)(repo)).trim() !== "";
        } catch {
          has = true;
        }
        e.meta.value = { ...e.meta.value, hasRemote: has };
      } while (g !== e.gen);
      e.remoteChecked = true;
    }
    if (!e.meta.value.hasRemote) return;
    const fail = async (msg: string) => {
      let online = true;
      try {
        online = await (deps.online ?? browserOnline)();
      } catch {
        online = true;
      }
      e.meta.value = { ...e.meta.value, lastError: !online || OFFLINE_RE.test(msg) ? "offline" : "failed" };
    };
    // Arguments only: each name goes to `gitFetch` as its own `remote` argument (an array
    // down to git, never a command string).
    const targets: Array<string | undefined> = remotes.length > 0 ? [...remotes] : [undefined];
    for (const remote of targets) {
      try {
        const res = await fetch(repo, remote);
        if (!res.success) return fail(res.message ?? "");
      } catch (err) {
        return fail(err instanceof Error ? err.message : String(err));
      }
    }
    e.meta.value = { ...e.meta.value, lastOk: now(), lastError: null };
  };
  const p = run().finally(() => {
    e.inflight = null;
    e.inflightRemotes = null;
  });
  e.inflight = p;
  e.inflightRemotes = remotes.length > 0 ? [...remotes] : null;
  return p;
}

/** Resolves once no fetch runs for `repo`. */
export async function whenRepoIdle(repo: string): Promise<void> {
  const next = () => {
    const e = entries.get(repo);
    return e?.inflight ?? e?.queued.values().next().value ?? null;
  };
  let p = next();
  while (p) {
    await p;
    p = next();
  }
}

export function repoFetchMeta(repo: string): Readonly<Ref<FetchMeta>> {
  return entry(repo).meta;
}

/**
 * A pull or push is running in one of `repo`'s worktrees: the poller's ticks skip their fetch
 * until the returned release is called (a tick's fetch beside the action's own network step
 * could fail on a ref lock). A click's fetch is not held back. Call once the repository is
 * idle (`whenRepoIdle`), synchronously, so no tick slips in between.
 */
export function holdRepoTicks(repo: string): () => void {
  const e = entry(repo);
  e.holds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    e.holds = Math.max(0, e.holds - 1);
  };
}

/** Test-only: forget every repository's bookkeeping. */
export function _resetRepoFetch(): void {
  entries.clear();
}

function trackVisibility(): Ref<boolean> {
  const visible = ref(typeof document === "undefined" || document.visibilityState === "visible");
  if (typeof document !== "undefined") {
    const on = () => {
      visible.value = document.visibilityState === "visible";
    };
    document.addEventListener("visibilitychange", on);
    onScopeDispose(() => document.removeEventListener("visibilitychange", on));
  }
  return visible;
}

export function useRepoFetchPoller(opts: {
  repo: Readonly<Ref<string | null>>;
  visible?: Readonly<Ref<boolean>>;
  fetch?: FetchFn;
  /** Classifies a failure: false means offline. Default: `navigator.onLine`, no network call. */
  online?: () => Promise<boolean>;
  now?: () => number;
  readRemotes?: (repo: string) => Promise<string>;
  /**
   * The remotes to fetch for the shown task (its upstream's remote, the target's); empty for
   * git's default remote. Null while not known yet (the task's status not read): the fetch
   * waits, and runs as soon as they are known. A change of the set fetches at once.
   */
  remotes?: () => readonly string[] | null;
}): { fetchNow(): Promise<void>; meta: Readonly<Ref<FetchMeta>> } {
  const now = opts.now ?? Date.now;
  const visible = opts.visible ?? trackVisibility();
  const deps: RepoFetchDeps = { online: opts.online, now: opts.now, readRemotes: opts.readRemotes };
  const empty: FetchMeta = { lastOk: null, lastError: null, hasRemote: true };
  let timer: ReturnType<typeof setTimeout> | null = null;
  const { blockOf } = useRepoAdmission();
  /** The repository to fetch: none while its folder may not be used, and shown again once it may. */
  const usable = computed(() => (opts.repo.value && !blockOf(opts.repo.value) ? opts.repo.value : null));

  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const remotesNow = () => (opts.remotes ? opts.remotes() : []);
  const fetchOnce = (): Promise<void> => {
    const repo = usable.value;
    const remotes = remotesNow();
    return repo && remotes !== null ? repoFetch(repo, opts.fetch, deps, remotes) : Promise.resolve();
  };
  /** A tick's fetch: skipped while a pull or push holds the repository (`holdRepoTicks`). */
  const tick = (): Promise<void> => {
    const repo = usable.value;
    return repo && entry(repo).holds > 0 ? Promise.resolve() : fetchOnce();
  };
  // A manual fetch pushes the next tick 30 s past itself.
  const fetchNow = (): Promise<void> => {
    if (timer !== null) schedule(FETCH_INTERVAL_MS);
    return fetchOnce();
  };
  const schedule = (delay: number) => {
    stop();
    timer = setTimeout(() => {
      void tick();
      schedule(FETCH_INTERVAL_MS);
    }, delay);
  };

  // A new repo, or the same repo shown again, is checked for a remote afresh and fetched at once.
  watch(
    usable,
    (repo) => {
      stop();
      if (!repo) return;
      const e = entry(repo);
      e.remoteChecked = false;
      e.gen++;
      if (visible.value) schedule(0);
    },
    { immediate: true },
  );
  watch(visible, (v) => {
    const repo = usable.value;
    if (!repo) return;
    if (!v) return stop();
    const last = entry(repo).lastAttempt;
    schedule(last === null ? 0 : Math.max(0, FETCH_INTERVAL_MS - (now() - last)));
  });

  // The remotes to fetch became known, or changed (a target on another remote): fetch now.
  // A switch to another task always goes through null (its facts are not read yet), so it
  // fetches again even within the same repository and with the same set: on purpose, the
  // other task may track another remote. Only an unchanged set for the same task does nothing.
  watch(
    () => {
      const r = remotesNow();
      return r === null ? null : [...r].sort().join("\u0000");
    },
    (key, old) => {
      if (key === null || key === old || !usable.value || !visible.value) return;
      schedule(0);
    },
  );

  // The shared per-repo meta, followed as the shown repository changes.
  const shared = computed<FetchMeta>(() => {
    const repo = opts.repo.value;
    return repo ? entry(repo).meta.value : empty;
  });

  onScopeDispose(stop);
  return { fetchNow, meta: shared };
}
