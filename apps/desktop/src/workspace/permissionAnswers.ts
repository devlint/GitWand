// What the workspace does with a click on Allow or Deny, for the card in the
// tab and the Requests panel alike: the request is busy while its answer is
// sent (one answer per request), a deny with no reason gets the default one,
// and a request the terminal answered first stays on screen a moment with the
// "Already answered." note, although the store has already dropped it.
// Lazy (workspace chunk).
import { shallowRef, type ShallowRef } from "vue";
import type { PendingRequest, PermissionRequestsApi } from "./usePermissionRequests";

/** How long a request answered elsewhere keeps its note. */
export const STALE_NOTE_MS = 2_500;

export interface PermissionAnswers {
  /** Ids whose answer is being sent. */
  busy: ShallowRef<ReadonlySet<string>>;
  /** Requests answered elsewhere, shown with the note for STALE_NOTE_MS. */
  stale: ShallowRef<ReadonlyMap<string, PendingRequest>>;
  send(request: PendingRequest, decision: "allow" | "deny", reason?: string): Promise<void>;
  /** `listed` plus the stale requests it no longer has (those `keep` accepts), oldest first. */
  withStale(listed: readonly PendingRequest[], keep?: (r: PendingRequest) => boolean): PendingRequest[];
  stop(): void;
}

export function trackPermissionAnswers(deps: {
  answer: PermissionRequestsApi["answer"];
  defaultReason(): string;
  /** The answer could not be sent (the store has re-synced). */
  onError(): void;
}): PermissionAnswers {
  const busy = shallowRef<ReadonlySet<string>>(new Set());
  const stale = shallowRef<ReadonlyMap<string, PendingRequest>>(new Map());
  const timers = new Set<ReturnType<typeof setTimeout>>();

  function setBusy(id: string, on: boolean) {
    const next = new Set(busy.value);
    if (on) next.add(id);
    else next.delete(id);
    busy.value = next;
  }

  async function send(request: PendingRequest, decision: "allow" | "deny", reason?: string) {
    const id = request.requestId;
    if (busy.value.has(id) || stale.value.has(id)) return;
    setBusy(id, true);
    try {
      const typed = reason?.trim();
      const result = await deps.answer(id, decision, decision === "deny" ? typed || deps.defaultReason() : undefined);
      if (result === "notPending") {
        stale.value = new Map(stale.value).set(id, request);
        const timer = setTimeout(() => {
          timers.delete(timer);
          const next = new Map(stale.value);
          next.delete(id);
          stale.value = next;
        }, STALE_NOTE_MS);
        timers.add(timer);
      } else if (result === "error") {
        deps.onError();
      }
    } finally {
      setBusy(id, false);
    }
  }

  function withStale(listed: readonly PendingRequest[], keep: (r: PendingRequest) => boolean = () => true) {
    const ids = new Set(listed.map((r) => r.requestId));
    const extra = [...stale.value.values()].filter((r) => !ids.has(r.requestId) && keep(r));
    if (extra.length === 0) return [...listed];
    return [...listed, ...extra].sort((a, b) => a.receivedAt - b.receivedAt);
  }

  return {
    busy,
    stale,
    send,
    withStale,
    stop() {
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}
