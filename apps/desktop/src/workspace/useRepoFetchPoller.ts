// useRepoFetchPoller.ts — keeps the shown task's repository fresh for Session's status bar:
// fetch on show, then every 30 s, one shared in-flight fetch per repository, none while the
// window is hidden. Lazy: lives in the workspace chunk, never imported from the main chunk.

import { computed, onScopeDispose, ref, watch, type Ref } from "vue";
import { gitExec, gitFetch, type GitPushPullResult } from "../utils/backend";
import type { FetchMeta } from "./branchFreshness";

export const FETCH_INTERVAL_MS = 30_000;

type FetchFn = (repo: string) => Promise<GitPushPullResult>;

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

/** Fetch `repo`, joining the fetch already running for it, if any. Never rejects. */
export function repoFetch(
  repo: string,
  fetch: FetchFn = (r) => gitFetch(r),
  deps: RepoFetchDeps = {},
): Promise<void> {
  const e = entry(repo);
  if (e.inflight) return e.inflight;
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
    try {
      const res = await fetch(repo);
      if (res.success) e.meta.value = { ...e.meta.value, lastOk: now(), lastError: null };
      else await fail(res.message ?? "");
    } catch (err) {
      await fail(err instanceof Error ? err.message : String(err));
    }
  };
  const p = run().finally(() => {
    e.inflight = null;
  });
  e.inflight = p;
  return p;
}

/** Resolves once no fetch runs for `repo`. */
export async function whenRepoIdle(repo: string): Promise<void> {
  let p = entries.get(repo)?.inflight;
  while (p) {
    await p;
    p = entries.get(repo)?.inflight;
  }
}

export function repoFetchMeta(repo: string): Readonly<Ref<FetchMeta>> {
  return entry(repo).meta;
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
}): { fetchNow(): Promise<void>; meta: Readonly<Ref<FetchMeta>> } {
  const now = opts.now ?? Date.now;
  const visible = opts.visible ?? trackVisibility();
  const deps: RepoFetchDeps = { online: opts.online, now: opts.now, readRemotes: opts.readRemotes };
  const empty: FetchMeta = { lastOk: null, lastError: null, hasRemote: true };
  let timer: ReturnType<typeof setTimeout> | null = null;

  const stop = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const fetchOnce = (): Promise<void> => {
    const repo = opts.repo.value;
    return repo ? repoFetch(repo, opts.fetch, deps) : Promise.resolve();
  };
  // A manual fetch pushes the next tick 30 s past itself.
  const fetchNow = (): Promise<void> => {
    if (timer !== null) schedule(FETCH_INTERVAL_MS);
    return fetchOnce();
  };
  const schedule = (delay: number) => {
    stop();
    timer = setTimeout(() => {
      void fetchOnce();
      schedule(FETCH_INTERVAL_MS);
    }, delay);
  };

  // A new repo, or the same repo shown again, is checked for a remote afresh and fetched at once.
  watch(
    opts.repo,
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
    const repo = opts.repo.value;
    if (!repo) return;
    if (!v) return stop();
    const last = entry(repo).lastAttempt;
    schedule(last === null ? 0 : Math.max(0, FETCH_INTERVAL_MS - (now() - last)));
  });

  // The shared per-repo meta, followed as the shown repository changes.
  const shared = computed<FetchMeta>(() => {
    const repo = opts.repo.value;
    return repo ? entry(repo).meta.value : empty;
  });

  onScopeDispose(stop);
  return { fetchNow, meta: shared };
}
