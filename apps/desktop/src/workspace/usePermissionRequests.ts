// The permission requests held by GitWand's hook endpoint, as the workspace
// sees them. Lazy (workspace chunk): never imported by the main chunk.
import { computed, shallowRef, type ComputedRef } from "vue";
import {
  agentPermissionAnswer,
  agentPermissionsAttach,
  agentPermissionsDetach,
  agentPermissionsPending,
  onAgentPermission,
} from "../utils/backend-agent";
import type { PermissionEvent, PermissionRequestInfo } from "../utils/agentPermissions";
import { noteAnswered } from "../composables/useAgentStatus";

export type PendingRequest = PermissionRequestInfo & { scope: string | null; tabId: number | null };

export interface PermissionRequestsApi {
  list: ComputedRef<PendingRequest[]>;
  forTab(scope: string, tabId: number): PendingRequest[];
  answer(requestId: string, decision: "allow" | "deny", reason?: string): Promise<"answered" | "notPending" | "error">;
  stop(): void;
}

export function startPermissionRequests(deps: {
  locate(sessionId: number): { scope: string; tabId: number } | null;
}): PermissionRequestsApi {
  const raw = shallowRef<PermissionRequestInfo[]>([]);
  // Resolved while the initial list was loading: it must not bring them back.
  const resolvedEarly = new Set<string>();
  let loaded = false;
  let stopped = false;
  let off: (() => void) | null = null;

  function add(info: PermissionRequestInfo): void {
    if (raw.value.some((r) => r.requestId === info.requestId)) return;
    raw.value = [...raw.value, info].sort((a, b) => a.receivedAt - b.receivedAt);
  }
  function remove(requestId: string): void {
    if (!raw.value.some((r) => r.requestId === requestId)) return;
    raw.value = raw.value.filter((r) => r.requestId !== requestId);
  }
  function onEvent(e: PermissionEvent): void {
    if (e.kind === "added") add(e.request);
    else {
      if (!loaded) resolvedEarly.add(e.requestId);
      remove(e.requestId);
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
      const pending = await agentPermissionsPending();
      for (const info of pending) if (!resolvedEarly.has(info.requestId)) add(info);
    } catch (err) {
      console.error("[agent-permissions] start failed", err);
    } finally {
      loaded = true;
      resolvedEarly.clear();
    }
  })();

  // The hub is the truth: after a click that found nothing pending (or failed)
  // the list is replaced by its snapshot, so a stale card cannot stay forever
  // (a hub that is gone, a dev SSE frame missed across a reconnect).
  async function resync(): Promise<void> {
    try {
      const snapshot = await agentPermissionsPending();
      raw.value = [...snapshot].sort((a, b) => a.receivedAt - b.receivedAt);
    } catch (err) {
      console.error("[agent-permissions] resync failed", err);
    }
  }

  const list = computed<PendingRequest[]>(() =>
    raw.value.map((r) => {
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
        await resync();
        return "error";
      }
      if (result === "answered") {
        remove(requestId);
        if (info) noteAnswered(info.sessionId);
      } else {
        await resync();
      }
      return result;
    },
    stop() {
      if (stopped) return;
      stopped = true;
      off?.();
      off = null;
      void agentPermissionsDetach().catch((err) => console.error("[agent-permissions] detach failed", err));
    },
  };
}
