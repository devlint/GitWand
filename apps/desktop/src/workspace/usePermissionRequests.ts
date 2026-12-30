// The permission requests held by GitWand's hook endpoint, as the workspace
// sees them. Lazy (workspace chunk): never imported by the main chunk.
import { computed, shallowRef, type ComputedRef } from "vue";
import {
  agentPermissionAnswer,
  agentPermissionsAttach,
  agentPermissionsDetach,
  agentPermissionsDetachOnUnload,
  agentPermissionsPending,
  onAgentPermission,
} from "../utils/backend-agent";
import type { PermissionEvent, PermissionRequestInfo } from "../utils/agentPermissions";
import { handleHookEvent, noteAnswered } from "../composables/useAgentStatus";
import { useTerminalSessions } from "../composables/useTerminalSessions";
import { agentCaps, isRunAgent } from "./runAgents";

export type PendingRequest = PermissionRequestInfo & { scope: string | null; tabId: number | null };

export interface PermissionRequestsApi {
  list: ComputedRef<PendingRequest[]>;
  forTab(scope: string, tabId: number): PendingRequest[];
  answer(requestId: string, decision: "allow" | "deny", reason?: string): Promise<"answered" | "notPending" | "error">;
  stop(): void;
}

/** The requests of the store that runs now (the workspace starts one). */
let current: (() => readonly PermissionRequestInfo[]) | null = null;

/**
 * Whether a request of `sessionId` still waits on a card. A run's status reads it so that a tool
 * result of a parallel call does not clear "blocked" while a card is still up.
 */
export function sessionHasPendingRequest(sessionId: number): boolean {
  return current?.().some((r) => r.sessionId === sessionId) ?? false;
}

export function startPermissionRequests(deps: {
  locate(sessionId: number): { scope: string; tabId: number } | null;
  /** Cards are listed once this settles: before, a restored tab's card would show unlocated. */
  ready?: Promise<unknown>;
}): PermissionRequestsApi {
  const raw = shallowRef<PermissionRequestInfo[]>([]);
  // Only the listing waits: the hub attach below starts at once, so its grace
  // period for a page that went away keeps running while the tabs come back.
  const listed = shallowRef(deps.ready === undefined);
  if (deps.ready) {
    const show = () => {
      listed.value = true;
    };
    deps.ready.then(show, show);
  }
  let stopped = false;
  let off: (() => void) | null = null;

  const byAge = (a: PermissionRequestInfo, b: PermissionRequestInfo) => a.receivedAt - b.receivedAt;
  const mine = () => raw.value;
  current = mine;

  // What the events said while a snapshot of the hub was in flight: the
  // snapshot is older than they are, so they win over it.
  let generation = 0;
  let inflight = 0;
  const resolvedMeanwhile = new Set<string>();
  const addedMeanwhile = new Map<string, PermissionRequestInfo>();

  function add(info: PermissionRequestInfo): void {
    if (raw.value.some((r) => r.requestId === info.requestId)) return;
    raw.value = [...raw.value, info].sort(byAge);
  }
  function remove(requestId: string): void {
    if (!raw.value.some((r) => r.requestId === requestId)) return;
    raw.value = raw.value.filter((r) => r.requestId !== requestId);
  }
  /**
   * A request of a background run that is not Claude's (OpenCode's: GitWand holds it itself, no hook
   * reports it): the run's row reads blocked, as a Claude run's does through its PermissionRequest
   * hook. A Claude run's own hook event does that, so it is left alone.
   */
  function noteRunAsked(info: PermissionRequestInfo): void {
    const found = useTerminalSessions().tabBySession(info.sessionId);
    if (!found || found.tab.type !== "run") return;
    const agent = found.tab.agentSeen;
    if (isRunAgent(agent) && agentCaps(agent).hooksReportAsks) return;
    handleHookEvent({ sessionId: info.sessionId, event: "PermissionRequest", toolName: info.toolName, message: info.summary.text ? `${info.toolName}: ${info.summary.text}` : info.toolName });
  }
  function onEvent(e: PermissionEvent): void {
    if (e.kind === "added") {
      noteRunAsked(e.request);
      if (inflight > 0) {
        resolvedMeanwhile.delete(e.request.requestId);
        addedMeanwhile.set(e.request.requestId, e.request);
      }
      add(e.request);
    } else {
      if (inflight > 0) {
        addedMeanwhile.delete(e.requestId);
        resolvedMeanwhile.add(e.requestId);
      }
      remove(e.requestId);
    }
  }

  /**
   * The one way a snapshot of the hub enters the list: snapshot, minus what
   * was resolved and plus what was added while it was in flight, oldest first.
   * `replace`: the list becomes exactly that (a re-sync, so a stale card cannot
   * stay forever); otherwise the snapshot only completes the list (the start).
   * A snapshot that is no longer the latest asked for is discarded.
   */
  async function loadSnapshot(replace: boolean): Promise<void> {
    const mine = ++generation;
    inflight++;
    try {
      const snapshot = await agentPermissionsPending();
      if (mine !== generation || stopped) return;
      const merged = new Map<string, PermissionRequestInfo>();
      if (!replace) for (const r of raw.value) merged.set(r.requestId, r);
      for (const r of snapshot) merged.set(r.requestId, r);
      for (const [id, r] of addedMeanwhile) merged.set(id, r);
      for (const id of resolvedMeanwhile) merged.delete(id);
      raw.value = [...merged.values()].sort(byAge);
    } finally {
      if (--inflight === 0) {
        resolvedMeanwhile.clear();
        addedMeanwhile.clear();
      }
    }
  }

  async function resync(): Promise<void> {
    try {
      await loadSnapshot(true);
    } catch (err) {
      console.error("[agent-permissions] resync failed", err);
    }
  }

  void (async () => {
    try {
      await agentPermissionsAttach();
      const unsub = await onAgentPermission(onEvent);
      if (stopped) {
        unsub();
        return;
      }
      off = unsub;
      await loadSnapshot(false);
    } catch (err) {
      console.error("[agent-permissions] start failed", err);
    }
  })();

  // A page that goes away without unmounting the workspace (a closed browser
  // tab in dev:web) still detaches: `stop` never runs there. A page brought
  // back from the back/forward cache attaches again and re-syncs.
  const onPageHide = () => {
    agentPermissionsDetachOnUnload();
  };
  const onPageShow = (e: Event) => {
    if (stopped || !(e as PageTransitionEvent).persisted) return;
    void agentPermissionsAttach()
      .then(() => (stopped ? undefined : resync()))
      .catch((err) => console.error("[agent-permissions] re-attach failed", err));
  };
  const page = typeof window !== "undefined" && typeof window.addEventListener === "function" ? window : null;
  page?.addEventListener("pagehide", onPageHide);
  page?.addEventListener("pageshow", onPageShow);

  const list = computed<PendingRequest[]>(() =>
    (listed.value ? raw.value : []).map((r) => {
      const at = deps.locate(r.sessionId);
      return { ...r, scope: at?.scope ?? null, tabId: at?.tabId ?? null };
    }),
  );

  return {
    list,
    forTab: (scope, tabId) => list.value.filter((r) => r.scope === scope && r.tabId === tabId),
    async answer(requestId, decision, reason) {
      const info = raw.value.find((r) => r.requestId === requestId);
      let result: "answered" | "notPending";
      try {
        result = await agentPermissionAnswer(requestId, decision, reason);
      } catch (err) {
        console.error("[agent-permissions] answer failed", err);
        // A call that failed although the answer landed drops the card without
        // noteAnswered: the next hook event sets the tab's status. Keeping a
        // card the hub no longer holds would be worse.
        await resync();
        return "error";
      }
      if (result === "answered") {
        remove(requestId);
        // The session goes on only when no other request of it still waits.
        if (info && !raw.value.some((r) => r.sessionId === info.sessionId)) noteAnswered(info.sessionId);
      } else {
        await resync();
      }
      return result;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      if (current === mine) current = null;
      page?.removeEventListener("pagehide", onPageHide);
      page?.removeEventListener("pageshow", onPageShow);
      off?.();
      off = null;
      void agentPermissionsDetach().catch((err) => console.error("[agent-permissions] detach failed", err));
    },
  };
}
