/**
 * useTaskChanges — what a task changed since it left its target branch, kept
 * live for Files mode (v4).
 *
 * `useWatchedLoad` is the shared mechanism: one loader run for a path at
 * setup, again on the watcher's worktree / index / refs / head events
 * (debounced like the tree) and on window focus while `active` (Files mode
 * on screen: a hidden one catches up through its gated watcher when shown,
 * see `useGatedWatcher`). A response for an older
 * request is dropped, and the last good value stays on screen when a refresh
 * fails. The value is a shallow ref: a 5,000-row list is never deep-proxied
 * (apps/desktop/CLAUDE.md, performance invariants).
 */
import { computed, onScopeDispose, ref, shallowRef, watch, getCurrentScope, type Ref } from "vue";
import { WATCH_DEBOUNCE_MS, type TreeWatcher } from "../composables/useLazyRepoTree";
import type { RepoFileEntry } from "../composables/useGitRepo";
import type { GitStatus } from "../utils/backend";
import { taskChanges, type TaskChangedFile, type TaskChanges } from "../utils/backend-task-changes";

export interface WatchedLoadOptions {
  /** False while hidden: window focus does not refresh. Defaults to always active. */
  active?: Readonly<Ref<boolean>>;
  debounceMs?: number;
}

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

  async function refresh(): Promise<void> {
    const mine = ++seq;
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

  const off = watcher?.on(["worktree", "index", "refs", "head"], schedule) ?? null;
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
      void refresh();
    },
    { immediate: true },
  );

  if (getCurrentScope()) {
    onScopeDispose(() => {
      off?.();
      if (typeof window !== "undefined") window.removeEventListener("focus", onFocus);
      if (timer !== null) clearTimeout(timer);
      seq++;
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
