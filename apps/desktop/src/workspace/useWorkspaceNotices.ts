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
  /** The pointer or the focus is on the notice: it stays (one call per source). */
  pause(id: number): void;
  /** One source left; once none is left, the notice has its full time again. */
  resume(id: number): void;
} {
  const notices = ref<Notice[]>([]);
  const pending = new Map<number, unknown>();
  /** Notice id → how many sources (hover, focus) hold it. */
  const held = new Map<number, number>();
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

  function pause(id: number): void {
    if (!listed(id)) return;
    held.set(id, (held.get(id) ?? 0) + 1);
    stopTimer(id);
  }

  function resume(id: number): void {
    const count = held.get(id);
    if (count === undefined || !listed(id)) return;
    if (count > 1) {
      held.set(id, count - 1);
      return;
    }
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
