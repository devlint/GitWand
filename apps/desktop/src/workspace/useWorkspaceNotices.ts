/**
 * The workspace's short-lived notices: informational lines shown beside the
 * error lines (an issue created…), each gone after NOTICE_MS or when closed.
 * A notice under the pointer or holding the focus stays until both leave.
 */
import { getCurrentScope, onScopeDispose, readonly, ref, type Ref } from "vue";

export interface Notice {
  id: number;
  text: string;
  link?: { label: string; url: string };
}

export const NOTICE_MS = 8000;

/** What holds a notice on screen: the pointer over it, the focus inside it. */
export type HoldSource = "hover" | "focus";

interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(h: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export function useWorkspaceNotices(timers: Timers = realTimers): {
  notices: Readonly<Ref<Notice[]>>;
  push(n: Omit<Notice, "id">): void;
  dismiss(id: number): void;
  /** The pointer or the focus is on the notice: it stays while either holds it. */
  pause(id: number, source: HoldSource): void;
  /** That source let go; once none holds it, the notice has its full time again. */
  resume(id: number, source: HoldSource): void;
} {
  const notices = ref<Notice[]>([]);
  const pending = new Map<number, unknown>();
  /** Notice id → the sources holding it. */
  const held = new Map<number, Set<HoldSource>>();
  let nextId = 1;

  const listed = (id: number) => notices.value.some((n) => n.id === id);

  function stopTimer(id: number): void {
    const h = pending.get(id);
    if (pending.delete(id)) timers.clear(h);
  }

  function startTimer(id: number): void {
    pending.set(
      id,
      timers.set(() => {
        pending.delete(id);
        dismiss(id);
      }, NOTICE_MS),
    );
  }

  function dismiss(id: number): void {
    stopTimer(id);
    held.delete(id);
    notices.value = notices.value.filter((n) => n.id !== id);
  }

  function push(n: Omit<Notice, "id">): void {
    const id = nextId++;
    notices.value = [...notices.value, { ...n, id }];
    startTimer(id);
  }

  function pause(id: number, source: HoldSource): void {
    if (!listed(id)) return;
    const by = held.get(id) ?? new Set<HoldSource>();
    by.add(source);
    held.set(id, by);
    stopTimer(id);
  }

  function resume(id: number, source: HoldSource): void {
    const by = held.get(id);
    if (!by || !by.delete(source) || !listed(id)) return;
    if (by.size > 0) return;
    held.delete(id);
    startTimer(id);
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      for (const h of pending.values()) timers.clear(h);
      pending.clear();
    });
  }

  return { notices: readonly(notices) as Readonly<Ref<Notice[]>>, push, dismiss, pause, resume };
}
