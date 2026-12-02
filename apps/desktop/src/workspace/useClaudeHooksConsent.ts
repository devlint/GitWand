import { ref, type Ref } from "vue";
import {
  claudeHooksInstall,
  claudeHooksStatus,
  type ClaudeHooksState,
  type ClaudeHooksStatus,
} from "../utils/backend-agent";
import type { AgentType, TerminalTab, TerminalTabType } from "../composables/useTerminalSessions";

/** Set to "1" once the user chose "Never". */
export const NEVER_KEY = "gitwand-claude-hooks-never";

/**
 * The banner is offered once, in a plain shell tab where a `claude` was seen,
 * while GitWand's hooks are absent and the user has not declined.
 */
export function shouldOffer(i: {
  tabType: TerminalTabType;
  agentSeen: AgentType | null;
  state: ClaudeHooksState | null;
  never: boolean;
  dismissed: boolean;
}): boolean {
  return i.tabType === "shell" && i.agentSeen === "claude" && i.state === "absent" && !i.never && !i.dismissed;
}

const errorText = (err: unknown) => (err as { message?: string })?.message ?? String(err);

export function createClaudeHooksConsent(deps: {
  status(): Promise<ClaudeHooksStatus>;
  install(): Promise<ClaudeHooksStatus>;
  storage: Pick<Storage, "getItem" | "setItem">;
}) {
  const status: Ref<ClaudeHooksStatus | null> = ref(null);
  /** The last install failure, shown in the banner; the state is left as it was. */
  const error: Ref<string | null> = ref(null);
  const busy = ref(false);
  const dismissed = ref(false);
  const neverFlag = ref(false);
  try {
    neverFlag.value = deps.storage.getItem(NEVER_KEY) === "1";
  } catch {
    // Storage unavailable: "Never" simply does not persist.
  }

  function offerFor(tab: TerminalTab): boolean {
    return shouldOffer({
      tabType: tab.type,
      agentSeen: tab.agentSeen,
      state: status.value?.state ?? null,
      never: neverFlag.value,
      dismissed: dismissed.value,
    });
  }

  async function install() {
    if (busy.value) return;
    busy.value = true;
    error.value = null;
    try {
      status.value = await deps.install();
    } catch (err) {
      error.value = errorText(err);
    } finally {
      busy.value = false;
    }
  }

  function notNow() {
    dismissed.value = true;
  }

  /** Stored as "1" / "0"; kept for this run only if storage is unavailable. */
  function setNever(flag: boolean) {
    neverFlag.value = flag;
    try {
      deps.storage.setItem(NEVER_KEY, flag ? "1" : "0");
    } catch {
      // Kept for this run only.
    }
  }
  const never = () => setNever(true);

  /** Reads the state once; hooks the user installed and that are now outdated are refreshed silently. */
  async function refreshOnStart() {
    try {
      status.value = await deps.status();
    } catch {
      status.value = null;
      return;
    }
    if (status.value.state === "outdated") {
      await install();
      if (error.value) console.warn("Claude Code hooks: silent update failed:", error.value);
    }
  }

  return { status, error, busy, offerFor, install, notNow, never, setNever, refreshOnStart };
}

let instance: ReturnType<typeof createClaudeHooksConsent> | null = null;

export function useClaudeHooksConsent() {
  return (instance ??= createClaudeHooksConsent({
    status: claudeHooksStatus,
    install: claudeHooksInstall,
    storage: localStorage,
  }));
}
