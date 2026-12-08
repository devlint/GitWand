/**
 * The workspace's short-lived notices: informational lines shown beside the
 * error lines (an issue created…), each gone after NOTICE_MS or when closed.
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
} {
  const notices = ref<Notice[]>([]);
  const pending = new Map<number, unknown>();
  let nextId = 1;

  function dismiss(id: number): void {
    const h = pending.get(id);
    if (pending.delete(id)) timers.clear(h);
    notices.value = notices.value.filter((n) => n.id !== id);
  }

  function push(n: Omit<Notice, "id">): void {
    const id = nextId++;
    notices.value = [...notices.value, { ...n, id }];
    pending.set(
      id,
      timers.set(() => {
        pending.delete(id);
        dismiss(id);
      }, NOTICE_MS),
    );
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      for (const h of pending.values()) timers.clear(h);
      pending.clear();
    });
  }

  return { notices: readonly(notices) as Readonly<Ref<Notice[]>>, push, dismiss };
}
