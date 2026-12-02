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
 * A JSON array of the hashes of the planned hooks a silent refresh already
 * wrote. Two GitWand builds that plan different hooks would otherwise rewrite
 * settings.json at every start, each undoing the other.
 */
export const REFRESHED_KEY = "gitwand-claude-hooks-refreshed";
const REFRESHED_MAX = 8;

/** FNV-1a over the planned hooks' JSON: enough to tell two plans apart. */
function planHash(planned: unknown): string {
  let h = 0x811c9dc5;
  const text = JSON.stringify(planned) ?? "";
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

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
  /**
   * The tab whose banner installed the hooks: that banner stays to say that
   * Claude Code reads its hooks at startup (running sessions must be restarted).
   */
  const installedAt: Ref<{ scope: string; tabId: number } | null> = ref(null);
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

  /** Whether this call wrote the hooks. */
  async function write(): Promise<boolean> {
    if (busy.value) return false;
    busy.value = true;
    error.value = null;
    try {
      status.value = await deps.install();
      return true;
    } catch (err) {
      error.value = errorText(err);
      return false;
    } finally {
      busy.value = false;
    }
  }

  /** `at`: the tab whose banner asked; the restart note shows there only. */
  async function install(at?: { scope: string; tabId: number }) {
    if ((await write()) && at) installedAt.value = { scope: at.scope, tabId: at.tabId };
  }

  function installedNoteFor(scope: string, tabId: number): boolean {
    const at = installedAt.value;
    return at !== null && at.scope === scope && at.tabId === tabId;
  }

  function closeInstalled() {
    installedAt.value = null;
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

  function refreshedPlans(): string[] {
    try {
      const v: unknown = JSON.parse(deps.storage.getItem(REFRESHED_KEY) ?? "[]");
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  }

  function rememberRefreshed(hash: string) {
    try {
      const list = [...refreshedPlans().filter((h) => h !== hash), hash].slice(-REFRESHED_MAX);
      deps.storage.setItem(REFRESHED_KEY, JSON.stringify(list));
    } catch {
      // Not stored: the next start may refresh once more.
    }
  }

  /**
   * Reads the state once. Hooks the user installed and that are now outdated
   * are refreshed silently, at most once per distinct planned command.
   */
  async function refreshOnStart() {
    try {
      status.value = await deps.status();
    } catch {
      status.value = null;
      return;
    }
    if (status.value.state !== "outdated") return;
    const hash = planHash(status.value.planned);
    if (refreshedPlans().includes(hash)) return;
    await write();
    if (error.value) console.warn("Claude Code hooks: silent update failed:", error.value);
    else rememberRefreshed(hash);
  }

  return { status, error, busy, installedAt, installedNoteFor, offerFor, install, closeInstalled, notNow, never, setNever, refreshOnStart };
}

let instance: ReturnType<typeof createClaudeHooksConsent> | null = null;

export function useClaudeHooksConsent() {
  return (instance ??= createClaudeHooksConsent({
    status: claudeHooksStatus,
    install: claudeHooksInstall,
    storage: localStorage,
  }));
}
