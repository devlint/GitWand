// useRepoFetchPoller.ts — keeps the shown task's repository fresh for Session's status bar:
// fetch on show, then every 30 s, one shared in-flight fetch per repository, none while the
// window is hidden. Lazy: lives in the workspace chunk, never imported from the main chunk.

import { computed, onScopeDispose, ref, watch, type Ref } from "vue";
import { gitExec, gitFetch, type GitPushPullResult } from "../utils/backend";
import { confirmOnline } from "../composables/useConnectivity";
import type { FetchMeta } from "./branchFreshness";

export const FETCH_INTERVAL_MS = 30_000;

type FetchFn = (repo: string) => Promise<GitPushPullResult>;

export interface RepoFetchDeps {
  /** Names of the repository's remotes; empty means no remote. Default: `git remote`. */
  readRemotes?: (repo: string) => Promise<string>;
  online?: () => Promise<boolean>;
  now?: () => number;
}

interface RepoEntry {
  meta: Ref<FetchMeta>;
  inflight: Promise<void> | null;
  lastAttempt: number | null;
  remoteChecked: boolean;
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
    };
    entries.set(repo, e);
  }
  return e;
}

const OFFLINE_RE = /could not resolve host|network is unreachable|offline|unable to access|timed out/i;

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
      try {
        e.meta.value = { ...e.meta.value, hasRemote: (await (deps.readRemotes ?? defaultReadRemotes)(repo)).trim() !== "" };
      } catch {
        e.meta.value = { ...e.meta.value, hasRemote: true };
      }
      e.remoteChecked = true;
    }
    if (!e.meta.value.hasRemote) return;
    let online = true;
    try {
      online = await (deps.online ?? confirmOnline)();
    } catch {
      online = true;
    }
    if (!online) {
      e.meta.value = { ...e.meta.value, lastError: "offline" };
      return;
    }
    try {
      const res = await fetch(repo);
      if (res.success) {
        e.meta.value = { ...e.meta.value, lastOk: now(), lastError: null };
      } else {
        e.meta.value = { ...e.meta.value, lastError: OFFLINE_RE.test(res.message ?? "") ? "offline" : "failed" };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      e.meta.value = { ...e.meta.value, lastError: OFFLINE_RE.test(msg) ? "offline" : "failed" };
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
  const fetchNow = (): Promise<void> => {
    const repo = opts.repo.value;
    return repo ? repoFetch(repo, opts.fetch, deps) : Promise.resolve();
  };
  const schedule = (delay: number) => {
    stop();
    timer = setTimeout(() => {
      void fetchNow();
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
