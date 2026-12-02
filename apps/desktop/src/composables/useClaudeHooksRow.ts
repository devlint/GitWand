import { computed, ref } from "vue";
import { claudeHooksInstall, claudeHooksRemove, claudeHooksStatus, type ClaudeHooksStatus } from "../utils/backend-agent";
import { useClaudeHooksConsent } from "../workspace/useClaudeHooksConsent";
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
  /** After an install: Claude Code reads hooks at startup, running sessions must be restarted. */
  const justInstalled = ref(false);
  const note = computed(() => (justInstalled.value ? tw("hooks.restart") : null));

  /** Busy here or in the workspace banner: the buttons are blocked either way. */
  const blocked = computed(() => busy.value || useClaudeHooksConsent().busy.value);

  const stateText = computed(() => (status.value ? tw(`hooks.${status.value.state}`) : ""));

  claudeHooksStatus().then(
    (s) => {
      status.value = s;
      useClaudeHooksConsent().status.value = s;
    },
    (err) => {
      error.value = (err as { message?: string })?.message ?? String(err);
    },
  );

  async function run(call: () => Promise<ClaudeHooksStatus>, removing: boolean) {
    // One write at a time, whichever of the row and the banner started it.
    const consent = useClaudeHooksConsent();
    if (busy.value || consent.busy.value) return;
    busy.value = true;
    error.value = null;
    try {
      status.value = await call();
      justInstalled.value = !removing;
      // The workspace banner shares this state; an explicit Remove is also a
      // "Never" (it must not re-offer what was just removed), an Install lifts it.
      consent.status.value = status.value;
      consent.setNever(removing);
    } catch (err) {
      error.value = (err as { message?: string })?.message ?? String(err);
    } finally {
      busy.value = false;
    }
  }

  async function install() {
    // An unreadable file is never overwritten.
    if (status.value?.state === "unreadable") return;
    await run(claudeHooksInstall, false);
  }

  async function remove() {
    await run(claudeHooksRemove, true);
  }

  return { status, busy, blocked, error, note, stateText, install, remove };
}
