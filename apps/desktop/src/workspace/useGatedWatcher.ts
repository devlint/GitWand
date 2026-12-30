/**
 * useGatedWatcher — the repo watcher as one task's Files mode sees it (v4).
 *
 * Each task keeps its Files mode mounted, and all of them are handed the same
 * workspace watcher, which follows the task on screen. A hidden Files mode
 * must not refresh on that watcher's events: they are another worktree's, and
 * every refresh spawns git (apps/desktop/CLAUDE.md, performance invariants).
 *
 * The returned watcher forwards the source's events while `active` is true and
 * drops them otherwise. The source is followed (it may arrive after mount, or
 * change): handlers are moved to the new one. When `active` turns true again,
 * every handler gets one `truncated` event for its kinds, so whatever it
 * keeps (list, status, tree, open tabs) is read again — events from this
 * task's folder were never seen while it was hidden. Unless the source is
 * restarting its watch: then the end of the restart owes that one read.
 */
import { computed, onScopeDispose, getCurrentScope, unref, watch, type Ref } from "vue";
import type { TreeWatcher } from "../composables/useLazyRepoTree";
import type { RepoChangeKind } from "../composables/useRepoWatcher";
import type { RepoChangeEvent } from "../utils/backend";

interface Reg {
  kinds: RepoChangeKind[];
  handler: (ev: RepoChangeEvent) => void;
  off: (() => void) | null;
}

export function useGatedWatcher(
  source: Readonly<Ref<TreeWatcher | null>>,
  active: Readonly<Ref<boolean>>,
): TreeWatcher & { catchUp(): void } {
  const regs = new Set<Reg>();
  // The source's flag, passed on: a gate built on this one defers to the same restart.
  // `unref`: a deep ref around the source has already unwrapped it to a boolean.
  const restarting = computed(() => unref(source.value?.restarting) ?? false);

  function subscribe(reg: Reg, w: TreeWatcher | null) {
    reg.off?.();
    reg.off = w ? w.on(reg.kinds, (ev) => { if (active.value) reg.handler(ev); }) : null;
  }

  const stopSource = watch(source, (w) => {
    for (const reg of regs) subscribe(reg, w);
  });
  function catchUp() {
    for (const reg of [...regs]) {
      if (!regs.has(reg)) continue; // unsubscribed by an earlier handler
      try {
        reg.handler({ kinds: [...reg.kinds], paths: [], truncated: true });
      } catch (err) {
        // One failing consumer must not keep the others stale.
        console.error("[useGatedWatcher] catch-up handler failed", err);
      }
    }
  }
  const stopActive = watch(active, (now, before) => {
    // While the source restarts, the catch-up is owed to whoever ends the restart.
    if (now && !before && !restarting.value) catchUp();
  });

  if (getCurrentScope()) {
    onScopeDispose(() => {
      stopSource();
      stopActive();
      for (const reg of regs) reg.off?.();
      regs.clear();
    });
  }

  return {
    restarting,
    /** Read everything again now (a new watch is up: events in between were missed). Only while active. */
    catchUp() {
      if (active.value) catchUp();
    },
    on(kinds, handler) {
      const reg: Reg = { kinds, handler, off: null };
      regs.add(reg);
      subscribe(reg, source.value);
      return () => {
        reg.off?.();
        regs.delete(reg);
      };
    },
  };
}
