// What the workspace does with a click on Allow or Deny, for the card in the
// tab and the Requests panel alike: the request is busy while its answer is
// sent (one answer per request), a deny with no reason gets the default one,
// and a request the terminal answered first stays on screen a moment with the
// "Already answered." note, although the store has already dropped it.
// Lazy (workspace chunk).
import { shallowRef, type ShallowRef } from "vue";
import type { PendingRequest, PermissionRequestsApi } from "./usePermissionRequests";

/**
 * How long a card ignores Allow after it appears or moves in its list: a
 * click aimed at the card that just went must not land on the one that slid
 * under the pointer, unread.
 */
export const ALLOW_ARM_MS = 400;

/** How long a request answered elsewhere keeps its note. */
export const STALE_NOTE_MS = 2_500;

export interface PermissionAnswers {
  /** Ids whose answer is being sent. */
  busy: ShallowRef<ReadonlySet<string>>;
  /** Requests answered elsewhere, shown with the note for STALE_NOTE_MS. */
  stale: ShallowRef<ReadonlyMap<string, PendingRequest>>;
  send(request: PendingRequest, decision: "allow" | "deny", reason?: string): Promise<void>;
  /**
   * `listed` plus the requests it no longer has but that are still on screen
   * (being answered, or stale), those `keep` accepts, oldest first. A request
   * being answered stays listed while the store re-syncs, so its card is not
   * unmounted and mounted again when the answer turns out stale.
   */
  withStale(listed: readonly PendingRequest[], keep?: (r: PendingRequest) => boolean): PendingRequest[];
  stop(): void;
}

export function trackPermissionAnswers(deps: {
  answer: PermissionRequestsApi["answer"];
  defaultReason(): string;
  /** The answer could not be sent (the store has re-synced). */
  onError(): void;
}): PermissionAnswers {
  /** Being answered, by id: `busy` is its key set. */
  const inflight = shallowRef<ReadonlyMap<string, PendingRequest>>(new Map());
  const busy = shallowRef<ReadonlySet<string>>(new Set());
  const stale = shallowRef<ReadonlyMap<string, PendingRequest>>(new Map());
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;

  function setInflight(request: PendingRequest, on: boolean) {
    const next = new Map(inflight.value);
    if (on) next.set(request.requestId, request);
    else next.delete(request.requestId);
    inflight.value = next;
    busy.value = new Set(next.keys());
  }

  async function send(request: PendingRequest, decision: "allow" | "deny", reason?: string) {
    const id = request.requestId;
    if (stopped || busy.value.has(id) || stale.value.has(id)) return;
    setInflight(request, true);
    try {
      const typed = reason?.trim();
      const result = await deps.answer(id, decision, decision === "deny" ? typed || deps.defaultReason() : undefined);
      if (stopped) return;
      if (result === "notPending") {
        // Marked stale before it stops being busy: the card stays mounted.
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
      setInflight(request, false);
    }
  }

  function withStale(listed: readonly PendingRequest[], keep: (r: PendingRequest) => boolean = () => true) {
    const ids = new Set(listed.map((r) => r.requestId));
    const extra: PendingRequest[] = [];
    for (const r of [...inflight.value.values(), ...stale.value.values()]) {
      if (ids.has(r.requestId) || !keep(r)) continue;
      ids.add(r.requestId);
      extra.push(r);
    }
    if (extra.length === 0) return [...listed];
    return [...listed, ...extra].sort((a, b) => a.receivedAt - b.receivedAt);
  }

  return {
    busy,
    stale,
    send,
    withStale,
    stop() {
      stopped = true;
      for (const t of timers) clearTimeout(t);
      timers.clear();
    },
  };
}

// ─── Announcements: each request is announced once ───────────────────
const MAX_ANNOUNCED = 256;
const announced = new Set<string>();

/**
 * True the first time a request id is seen: the card that shows it first
 * announces it; the same request in the panel, or its card mounted again
 * (another tab and back), stays silent.
 */
export function firstAnnouncement(requestId: string): boolean {
  if (announced.has(requestId)) return false;
  announced.add(requestId);
  // Insertion order: the oldest ids go first.
  if (announced.size > MAX_ANNOUNCED) announced.delete(announced.values().next().value!);
  return true;
}
