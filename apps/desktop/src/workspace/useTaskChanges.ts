/**
 * useTaskChanges — what a task changed since it left its target branch, kept
 * live for Files mode (v4).
 *
 * `useWatchedLoad` is the shared mechanism: one loader run for a path at
 * setup, again on the watcher's worktree / index / refs / head events
 * (debounced like the tree) and on window focus while `active` (Files mode
 * on screen: a hidden one catches up through its gated watcher when shown,
 * see `useGatedWatcher`). A request made while a load is in flight runs
 * exactly one more after it (never in parallel, never lost; skipped if the
 * mode was hidden meanwhile, the catch-up on show reads again); a response
 * for an older request (another path) is dropped, and the last good value
 * stays on screen when a refresh fails. The value is a shallow ref: a
 * 5,000-row list is never deep-proxied (apps/desktop/CLAUDE.md,
 * performance invariants).
 */
import { computed, onScopeDispose, ref, shallowRef, watch, getCurrentScope, type Ref } from "vue";
import { WATCH_DEBOUNCE_MS, type TreeWatcher } from "../composables/useLazyRepoTree";
import type { RepoChangeKind } from "../composables/useRepoWatcher";
import type { RepoFileEntry } from "../composables/useGitRepo";
import type { GitStatus } from "../utils/backend";
import { taskChanges, type TaskChangedFile, type TaskChanges } from "../utils/backend-task-changes";

/**
 * A load in flight longer than this no longer holds refreshes back: it may
 * never settle (a `git_status` waiting on the repo lock, a dev-server call
 * never answered), and a Files mode frozen on "loading" with no error and no
 * Retry is worse than one more load. The next refresh starts a new chain; the
 * stuck one's late response is dropped (`seq`, `chain`). A slow but live load
 * is not failed: it is simply not waited for. The limit applies when
 * something asks again (a watcher event, window focus, Retry); nothing
 * re-asks on its own. Measured on `performance.now()`, which a wall-clock
 * change does not move.
 */
export const LOAD_STALL_MS = 30_000;

export interface WatchedLoadOptions {
  /**
   * False while hidden: window focus does not refresh and a pending follow-up
   * load is skipped. Defaults to always active. Pair it with a watcher that
   * sends a catch-up event when shown again (`useGatedWatcher`), or what was
   * skipped is never read.
   */
  active?: Readonly<Ref<boolean>>;
  debounceMs?: number;
  /**
   * The watcher event kinds that schedule a reload. Defaults to
   * `DEFAULT_WATCH_KINDS` (Files mode's list); Integration mode follows
   * refs / head / index / mergeState instead.
   */
  kinds?: RepoChangeKind[];
}

const DEFAULT_WATCH_KINDS: RepoChangeKind[] = ["worktree", "index", "refs", "head"];

export function useWatchedLoad<T>(
  path: Readonly<Ref<string>>,
  watcher: TreeWatcher | null,
  load: (path: string) => Promise<T>,
  opts: WatchedLoadOptions = {},
) {
  const debounceMs = opts.debounceMs ?? WATCH_DEBOUNCE_MS;
  const data = shallowRef<T | null>(null);
  const error = ref<string | null>(null);
  const loading = ref(false);
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // One load at a time per path: a request made while one is in flight is not
  // started in parallel nor dropped, it marks `dirty` and exactly one more
  // load runs when the in-flight one ends (the data it read may predate the
  // change that was just seen). Another path starts its own chain at once.
  let chain = 0;
  let running: Promise<void> | null = null;
  let dirty = false;
  let loadStartedAt = 0;

  function refresh(): Promise<void> {
    if (running && performance.now() - loadStartedAt < LOAD_STALL_MS) {
      dirty = true;
      return running;
    }
    return start();
  }

  function start(): Promise<void> {
    const id = ++chain;
    const p: Promise<void> = (async () => {
      try {
        do {
          dirty = false;
          await loadOnce();
          // Hidden meanwhile: no git spawn for a mode off screen; the
          // catch-up on show reads everything again.
        } while (dirty && id === chain && opts.active?.value !== false);
      } finally {
        // Same tick as the last `dirty` check: a refresh asked from a
        // continuation right after cannot find a finished chain still running.
        if (id === chain) running = null;
      }
    })();
    running = p;
    return p;
  }

  async function loadOnce(): Promise<void> {
    const mine = ++seq;
    loadStartedAt = performance.now();
    loading.value = true;
    try {
      const value = await load(path.value);
      if (mine !== seq) return;
      data.value = value;
      error.value = null;
    } catch (err) {
      if (mine !== seq) return;
      error.value = err instanceof Error ? err.message : String(err);
    } finally {
      if (mine === seq) loading.value = false;
    }
  }

  function schedule() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void refresh();
    }, debounceMs);
  }

  const off = watcher?.on(opts.kinds ?? DEFAULT_WATCH_KINDS, schedule) ?? null;
  const onFocus = () => {
    if (opts.active?.value !== false) schedule();
  };
  if (typeof window !== "undefined") window.addEventListener("focus", onFocus);

  // Hidden: a refresh scheduled just before does not run (the catch-up on
  // show reads everything again).
  if (opts.active) {
    watch(opts.active, (active) => {
      if (!active && timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    });
  }

  watch(
    path,
    () => {
      // Another task's list must not stay on screen under this one's name.
      data.value = null;
      error.value = null;
      void start();
    },
    { immediate: true },
  );

  if (getCurrentScope()) {
    onScopeDispose(() => {
      off?.();
      if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
      if (timer !== null) clearTimeout(timer);
      seq++;
      chain++;
    });
  }

  return { data, error, loading, refresh };
}

export function useTaskChanges(path: Readonly<Ref<string>>, watcher: TreeWatcher | null, opts: WatchedLoadOptions = {}) {
  const { data, error, loading, refresh } = useWatchedLoad<TaskChanges>(path, watcher, taskChanges, opts);
  const byPath = computed(() => new Map<string, TaskChangedFile>((data.value?.files ?? []).map((f) => [f.path, f])));
  return { changes: data, error, loading, refresh, byPath };
}

/** `git status` as the lazy tree's `repoFiles` (the shape `useGitRepo` builds). */
export function statusToEntries(s: Pick<GitStatus, "staged" | "unstaged" | "untracked" | "conflicted">): RepoFileEntry[] {
  const out: RepoFileEntry[] = [];
  for (const f of s.conflicted) out.push({ path: f, status: "modified", section: "conflicted" });
  for (const f of s.staged) out.push({ path: f.path, status: f.status, section: "staged", oldPath: f.oldPath });
  for (const f of s.unstaged) out.push({ path: f.path, status: f.status, section: "unstaged", oldPath: f.oldPath });
  for (const f of s.untracked) out.push({ path: f, status: "added", section: "untracked" });
  return out;
}
