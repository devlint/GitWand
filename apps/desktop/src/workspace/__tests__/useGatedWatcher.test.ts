import { describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, shallowRef, type Ref } from "vue";
import { useGatedWatcher } from "../useGatedWatcher";
import type { RepoChangeEvent } from "../../utils/backend";
import type { RepoChangeKind } from "../../composables/useRepoWatcher";
import type { TreeWatcher } from "../../composables/useLazyRepoTree";

function fakeWatcher() {
  const handlers: Array<{ kinds: RepoChangeKind[]; handler: (ev: RepoChangeEvent) => void }> = [];
  const watcher: TreeWatcher = {
    on: (kinds, handler) => {
      const h = { kinds, handler };
      handlers.push(h);
      return () => {
        const i = handlers.indexOf(h);
        if (i >= 0) handlers.splice(i, 1);
      };
    },
  };
  return {
    watcher,
    handlers,
    emit(kind: RepoChangeKind, paths: string[] = []) {
      for (const h of [...handlers]) if (h.kinds.includes(kind)) h.handler({ kinds: [kind], paths, truncated: false });
    },
  };
}

describe("useGatedWatcher", () => {
  it("forwards_while_active_drops_while_inactive_and_catches_up_once_on_show", async () => {
    const src = fakeWatcher();
    const active = ref(true);
    const scope = effectScope();
    const gated = scope.run(() => useGatedWatcher(shallowRef(src.watcher), active))!;
    const seen: RepoChangeEvent[] = [];
    gated.on(["worktree", "refs"], (ev) => seen.push(ev));
    src.emit("worktree", ["a.ts"]);
    expect(seen).toEqual([{ kinds: ["worktree"], paths: ["a.ts"], truncated: false }]);
    active.value = false;
    await nextTick();
    src.emit("worktree", ["b.ts"]);
    src.emit("refs");
    expect(seen).toHaveLength(1);
    active.value = true;
    await nextTick();
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual({ kinds: ["worktree", "refs"], paths: [], truncated: true });
    scope.stop();
  });

  it("catchUp_gives_every_handler_one_truncated_event_on_demand, only while active", () => {
    const src = fakeWatcher();
    const active = ref(true);
    const scope = effectScope();
    const gated = scope.run(() => useGatedWatcher(shallowRef(src.watcher), active))!;
    const seen: RepoChangeEvent[] = [];
    gated.on(["worktree", "refs"], (ev) => seen.push(ev));
    gated.catchUp();
    expect(seen).toEqual([{ kinds: ["worktree", "refs"], paths: [], truncated: true }]);
    active.value = false;
    gated.catchUp();
    expect(seen).toHaveLength(1);
  });

  it("follows_the_source_and_lets_everything_go_on_dispose", async () => {
    const first = fakeWatcher();
    const second = fakeWatcher();
    const source = shallowRef<TreeWatcher | null>(null);
    const scope = effectScope();
    const gated = scope.run(() => useGatedWatcher(source, ref(true)))!;
    const handler = vi.fn();
    const off = gated.on(["index"], handler);
    source.value = first.watcher;
    await nextTick();
    first.emit("index");
    expect(handler).toHaveBeenCalledTimes(1);
    source.value = second.watcher;
    await nextTick();
    expect(first.handlers).toHaveLength(0);
    second.emit("index");
    expect(handler).toHaveBeenCalledTimes(2);
    off();
    expect(second.handlers).toHaveLength(0);
    gated.on(["index"], handler);
    expect(second.handlers).toHaveLength(1);
    scope.stop();
    expect(second.handlers).toHaveLength(0);
  });

  it("a_failing_handler_does_not_stop_the_others_catch_up", async () => {
    const src = fakeWatcher();
    const active = ref(false);
    const scope = effectScope();
    const gated = scope.run(() => useGatedWatcher(shallowRef(src.watcher), active))!;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    gated.on(["worktree"], () => {
      throw new Error("boom");
    });
    const after = vi.fn();
    gated.on(["head"], after);
    active.value = true;
    await nextTick();
    expect(after).toHaveBeenCalledTimes(1);
    expect(err).toHaveBeenCalled();
    err.mockRestore();
    scope.stop();
  });

  it("no catch-up on activation while the source is restarting", async () => {
    const src = fakeWatcher();
    const restarting = ref(true);
    const active = ref(false);
    const scope = effectScope();
    const gated = scope.run(() => useGatedWatcher(shallowRef({ ...src.watcher, restarting }), active))!;
    const handler = vi.fn();
    gated.on(["head"], handler);
    active.value = true;
    await nextTick();
    expect(handler).not.toHaveBeenCalled();
    gated.catchUp();
    expect(handler).toHaveBeenCalledTimes(1);
    scope.stop();
  });

  it("catch-up on activation when the source is not restarting", async () => {
    for (const restarting of [undefined, ref(false)]) {
      const src = fakeWatcher();
      const active = ref(false);
      const scope = effectScope();
      const gated = scope.run(() => useGatedWatcher(shallowRef({ ...src.watcher, restarting }), active))!;
      const handler = vi.fn();
      gated.on(["head"], handler);
      active.value = true;
      await nextTick();
      expect(handler).toHaveBeenCalledTimes(1);
      scope.stop();
    }
  });

  it("exposes the source's restarting, and an outer gate on it defers its activation catch-up", async () => {
    const src = fakeWatcher();
    const restarting = ref(true);
    const scope = effectScope();
    const inner = scope.run(() => useGatedWatcher(shallowRef({ ...src.watcher, restarting }), ref(true)))!;
    expect(inner.restarting?.value).toBe(true);
    const active = ref(false);
    const outer = scope.run(() => useGatedWatcher(shallowRef(inner), active))!;
    const handler = vi.fn();
    outer.on(["head"], handler);
    active.value = true;
    await nextTick();
    expect(handler).not.toHaveBeenCalled();
    restarting.value = false;
    expect(inner.restarting?.value).toBe(false);
    outer.catchUp();
    expect(handler).toHaveBeenCalledTimes(1);
    scope.stop();
  });

  it("reads restarting through a deep ref that unwrapped it", async () => {
    const src = fakeWatcher();
    const active = ref(false);
    const scope = effectScope();
    // A deep ref unwraps the nested ref to a plain boolean.
    const gated = scope.run(() => useGatedWatcher(ref({ ...src.watcher, restarting: ref(true) }) as unknown as Ref<TreeWatcher>, active))!;
    const handler = vi.fn();
    gated.on(["head"], handler);
    active.value = true;
    await nextTick();
    expect(handler).not.toHaveBeenCalled();
    scope.stop();
  });
});
