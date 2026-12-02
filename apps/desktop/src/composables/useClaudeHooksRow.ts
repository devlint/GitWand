import { computed, ref } from "vue";
import { claudeHooksInstall, claudeHooksRemove, claudeHooksStatus, type ClaudeHooksStatus } from "../utils/backend-agent";
import { tw } from "../utils/workspaceStrings";

/**
 * Settings › Terminal, "Track Claude Code sessions started by hand": the
 * state of GitWand's hooks in the Claude Code settings, with Install / Remove.
 *
 * Imported only by `SettingsPanel.vue` (lazy), like `useWorkspacePreviewRow`.
 */
export function useClaudeHooksRow() {
  const status = ref<ClaudeHooksStatus | null>(null);
  const busy = ref(false);
  /** The last failure, shown as it came; the state is left as it was. */
  const error = ref<string | null>(null);

  const stateText = computed(() => (status.value ? tw(`hooks.${status.value.state}`) : ""));

  claudeHooksStatus().then(
    (s) => {
      status.value = s;
    },
    (err) => {
      error.value = (err as { message?: string })?.message ?? String(err);
    },
  );

  async function run(call: () => Promise<ClaudeHooksStatus>) {
    if (busy.value) return;
    busy.value = true;
    error.value = null;
    try {
      status.value = await call();
    } catch (err) {
      error.value = (err as { message?: string })?.message ?? String(err);
    } finally {
      busy.value = false;
    }
  }

  async function install() {
    // An unreadable file is never overwritten.
    if (status.value?.state === "unreadable") return;
    await run(claudeHooksInstall);
  }

  async function remove() {
    await run(claudeHooksRemove);
  }

  return { status, busy, error, stateText, install, remove };
}
