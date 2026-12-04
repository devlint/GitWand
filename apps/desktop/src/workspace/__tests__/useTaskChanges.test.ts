// @vitest-environment jsdom
/**
 * useTaskChanges — refresh, stale responses, errors. The backend wrapper is
 * replaced by a controllable promise per call (no git behaviour is under test:
 * the Rust and parity tests hold the list itself); the watcher is a stand-in
 * that lets the test fire events.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, ref } from "vue";
import type { TaskChanges } from "../../utils/backend-task-changes";
import type { RepoChangeEvent } from "../../utils/backend";
import type { RepoChangeKind } from "../../composables/useRepoWatcher";

const calls: Array<{ cwd: string; resolve: (c: TaskChanges) => void; reject: (e: Error) => void }> = [];
vi.mock("../../utils/backend-task-changes", () => ({
  taskChanges: (cwd: string) => new Promise<TaskChanges>((resolve, reject) => calls.push({ cwd, resolve, reject })),
  taskFileDiff: vi.fn(),
}));

import { useTaskChanges } from "../useTaskChanges";
import { WATCH_DEBOUNCE_MS } from "../../composables/useLazyRepoTree";

function list(mergeBase: string, paths: string[]): TaskChanges {
  return {
    target: { ref: "main", source: "default-branch" },
    mergeBase,
    diffBase: mergeBase,
    files: paths.map((path) => ({
      path,
      oldPath: null,
      status: "M" as const,
      additions: 1,
      deletions: 0,
      binary: false,
      uncommitted: false,
      conflicted: false,
    })),
    truncated: false,
    uncommittedOnly: false,
    reason: null,
  };
}

function fakeWatcher() {
  const handlers: Array<{ kinds: RepoChangeKind[]; handler: (ev: RepoChangeEvent) => void }> = [];
  return {
    watcher: {
      on: (kinds: RepoChangeKind[], handler: (ev: RepoChangeEvent) => void) => {
        const h = { kinds, handler };
        handlers.push(h);
        return () => void handlers.splice(handlers.indexOf(h), 1);
      },
    },
    handlers,
    emit(kind: RepoChangeKind) {
      for (const h of [...handlers]) if (h.kinds.includes(kind)) h.handler({ kinds: [kind], paths: [], truncated: false });
    },
  };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  calls.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useTaskChanges", () => {
  it("refreshes_on_refs_event_against_new_merge_base", async () => {
    vi.useFakeTimers();
    const w = fakeWatcher();
    const scope = effectScope();
    const t = scope.run(() => useTaskChanges(ref("/task"), w.watcher))!;
    calls[0]!.resolve(list("old", ["only-for-old-base.txt", "kept.txt"]));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.changes.value?.mergeBase).toBe("old");
    expect([...t.byPath.value.keys()]).toEqual(["only-for-old-base.txt", "kept.txt"]);

    // The target moved: the refs event re-reads the list, once, after the debounce.
    w.emit("refs");
    w.emit("refs");
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
    expect(calls).toHaveLength(2);
    calls[1]!.resolve(list("new", ["kept.txt"]));
    await vi.advanceTimersByTimeAsync(0);
    expect(t.changes.value?.mergeBase).toBe("new");
    expect([...t.byPath.value.keys()]).toEqual(["kept.txt"]);
    scope.stop();
  });

  it("refreshes_on_worktree_index_head_events_and_window_focus", async () => {
    vi.useFakeTimers();
    const w = fakeWatcher();
    const scope = effectScope();
    scope.run(() => useTaskChanges(ref("/task"), w.watcher));
    calls[0]!.resolve(list("b", []));
    await vi.advanceTimersByTimeAsync(0);
    for (const kind of ["worktree", "index", "head"] as const) {
      w.emit(kind);
      await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
      calls[calls.length - 1]!.resolve(list("b", []));
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(calls).toHaveLength(4);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
    expect(calls).toHaveLength(5);
    scope.stop();
    // Disposed: no subscription is left.
    expect(w.handlers).toHaveLength(0);
  });

  it("window_focus_does_not_refresh_while_inactive", async () => {
    vi.useFakeTimers();
    const active = ref(false);
    const scope = effectScope();
    scope.run(() => useTaskChanges(ref("/task"), null, { active }));
    calls[0]!.resolve(list("b", []));
    await vi.advanceTimersByTimeAsync(0);
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
    expect(calls).toHaveLength(1);
    active.value = true;
    window.dispatchEvent(new Event("focus"));
    await vi.advanceTimersByTimeAsync(WATCH_DEBOUNCE_MS);
    expect(calls).toHaveLength(2);
    scope.stop();
  });

  it("older_response_is_dropped", async () => {
    // Another task starts its own load at once; the first one's late answer is stale.
    const path = ref("/one");
    const scope = effectScope();
    const t = scope.run(() => useTaskChanges(path, null))!;
    path.value = "/two";
    await tick();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve(list("newer", ["b.txt"]));
    await tick();
    calls[0]!.resolve(list("older", ["a.txt"]));
    await tick();
    expect(t.changes.value?.mergeBase).toBe("newer");
    expect(t.loading.value).toBe(false);
    expect(calls).toHaveLength(2);
    scope.stop();
  });

  it("a_refresh_asked_during_a_load_runs_exactly_one_more_after_it_and_is_not_lost", async () => {
    const scope = effectScope();
    const t = scope.run(() => useTaskChanges(ref("/task"), null))!;
    expect(calls).toHaveLength(1);
    // Three requests while the first load is in flight: no parallel load.
    const a = t.refresh();
    const b = t.refresh();
    t.refresh();
    expect(calls).toHaveLength(1);
    calls[0]!.resolve(list("first", ["a.txt"]));
    await tick();
    // One follow-up, started after the first finished.
    expect(calls).toHaveLength(2);
    calls[1]!.resolve(list("second", ["b.txt"]));
    await Promise.all([a, b]);
    await tick();
    expect(calls).toHaveLength(2);
    expect(t.changes.value?.mergeBase).toBe("second");
    expect(t.loading.value).toBe(false);
    scope.stop();
  });

  it("error_keeps_last_list", async () => {
    const scope = effectScope();
    const t = scope.run(() => useTaskChanges(ref("/task"), null))!;
    calls[0]!.resolve(list("b", ["a.txt"]));
    await tick();
    const again = t.refresh();
    calls[1]!.reject(new Error("git failed"));
    await again;
    expect(t.error.value).toBe("git failed");
    expect(t.changes.value?.files.map((f) => f.path)).toEqual(["a.txt"]);
    // A later good answer clears the error.
    const third = t.refresh();
    calls[2]!.resolve(list("b", ["a.txt", "c.txt"]));
    await third;
    expect(t.error.value).toBeNull();
    expect(t.changes.value?.files).toHaveLength(2);
    scope.stop();
  });

  it("another_task_path_drops_the_previous_list", async () => {
    const path = ref("/one");
    const scope = effectScope();
    const t = scope.run(() => useTaskChanges(path, null))!;
    calls[0]!.resolve(list("b", ["a.txt"]));
    await tick();
    path.value = "/two";
    await tick();
    expect(t.changes.value).toBeNull();
    expect(calls[1]!.cwd).toBe("/two");
    scope.stop();
  });
});
