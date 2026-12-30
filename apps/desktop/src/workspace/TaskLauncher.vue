<script setup lang="ts">
/**
 * What the centre shows for a task with no session: where a session starts, a
 * shell, one of the agents GitWand knows, then what works alone (a background
 * run, an Action). Presentational: the parent opens the session or the form.
 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { useI18n } from "../composables/useI18n";
import type { TerminalTabType } from "../composables/useTerminalSessions";
import { clipboardWriteText } from "../utils/backend";
import { tw } from "../utils/workspaceStrings";
import { helpTopic, type HelpTopicId } from "./helpTopics";
import { shortenPath } from "./paths";
import type { AgentType } from "./taskSummary";
import type { Task } from "./useTasks";

const props = defineProps<{ task: Task }>();
const emit = defineEmits<{ launch: [type?: TerminalTabType]; run: []; action: []; help: [topic: HelpTopicId]; newTask: [] }>();
const { t } = useI18n();

/** The accessible name and tooltip of a topic's ? button. */
function helpLabel(id: HelpTopicId): string {
  return tw("help.named", tw(helpTopic(id).title));
}

/** Under each name, who makes it: a company's name is not translated. */
const AGENTS: Array<{ type: AgentType; label: () => string; maker: () => string }> = [
  { type: "claude", label: () => t("terminal.menuClaude"), maker: () => "Anthropic" },
  { type: "codex", label: () => t("terminal.menuCodex"), maker: () => "OpenAI" },
  { type: "opencode", label: () => t("terminal.menuOpenCode"), maker: () => tw("launcher.openSource") },
  { type: "antigravity", label: () => t("terminal.menuAntigravity"), maker: () => "Google" },
  { type: "vibe", label: () => t("terminal.menuVibe"), maker: () => "Mistral" },
];

/** The sentence around the folder: each language puts the folder where it reads best. */
const hint = computed(() => {
  const [before, after = ""] = tw("launcherHint", "\u0000").split("\u0000");
  return { before, after };
});

/** What the last copy did, said for a moment; null before and after. */
const copied = ref<"done" | "failed" | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;
function clearCopied(): void {
  clearTimeout(copiedTimer);
  copied.value = null;
}
async function copyPath(): Promise<void> {
  const path = props.task.path;
  const ok = await clipboardWriteText(path);
  if (props.task.path !== path) return;
  clearTimeout(copiedTimer);
  copied.value = ok ? "done" : "failed";
  copiedTimer = setTimeout(clearCopied, 2000);
}
watch(() => props.task.path, clearCopied);
onBeforeUnmount(clearCopied);

/** Enter held on the sidebar's row that brought the focus here must not start a shell. */
function onShellKey(e: KeyboardEvent): void {
  if (e.repeat && e.key === "Enter") e.preventDefault();
}
</script>

<template>
  <div class="ws-launcher">
    <div class="ws-launcher__column">
      <h2 class="ws-launcher__title">{{ tw("launcherTitle") }}</h2>
      <div class="ws-launcher__where">
        <p class="ws-launcher__hint">{{ hint.before }}<span class="ws-launcher__path" :title="task.path">{{ shortenPath(task.path) }}</span>{{ hint.after }}</p>
        <button
          type="button"
          class="btn btn--icon ws-launcher__copy"
          v-tooltip="tw('launcher.copyPath')"
          :aria-label="tw('launcher.copyPath')"
          @click="copyPath"
        >
          <svg v-if="copied === 'done'" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="20 6 9 17 4 12" />
          </svg>
          <svg v-else width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="8" y="8" width="13" height="13" rx="2" /><path d="M16 8V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h3" />
          </svg>
        </button>
        <span class="ws-launcher__copied" role="status">{{ copied === null ? "" : tw(copied === "done" ? "launcher.copied" : "launcher.copyFailed") }}</span>
      </div>

      <div class="ws-launcher__shell">
        <svg class="ws-launcher__prompt" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
        </svg>
        <span class="ws-launcher__words">
          <span class="ws-launcher__name">{{ tw("launcher.shell") }}</span>
          <span class="ws-launcher__sub">{{ tw("launcher.shellHint") }}</span>
        </span>
        <button type="button" class="btn ws-btn--primary ws-launcher__start" data-launch="shell" @keydown="onShellKey" @click="emit('launch')">
          {{ tw("launchShell") }}
          <!-- Shown only while the button has the focus: that is when Enter starts the shell. -->
          <svg class="ws-launcher__enter" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="9 10 4 15 9 20" /><path d="M20 4v7a4 4 0 0 1-4 4H4" />
          </svg>
        </button>
      </div>

      <h3 class="ws-launcher__section">{{ tw("launcher.agents") }}</h3>
      <div class="ws-launcher__agents">
        <button
          v-for="agent in AGENTS"
          :key="agent.type"
          type="button"
          class="ws-launcher__card ws-launcher__agent"
          :data-launch="agent.type"
          @click="emit('launch', agent.type)"
        >
          <AgentIcon :agent="agent.type" :size="20" />
          <span class="ws-launcher__words">
            <span class="ws-launcher__name">{{ agent.label() }}</span>
            <span class="ws-launcher__sub">{{ agent.maker() }}</span>
          </span>
        </button>
      </div>

      <!-- A background run works in a task's own worktree: not offered on the main checkout. -->
      <template v-if="!task.isMain">
        <h3 class="ws-launcher__section">{{ tw("launcher.unattended") }}</h3>
        <div class="ws-launcher__alone">
          <span class="ws-launcher__pair">
            <button type="button" class="ws-launcher__card ws-launcher__wide" data-launch="run" @click="emit('run')">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polygon points="6 4 20 12 6 20 6 4" />
              </svg>
              <span class="ws-launcher__words">
                <span class="ws-launcher__name">{{ tw("run.menuItem") }}</span>
                <span class="ws-launcher__sub">{{ tw("launcher.runHint") }}</span>
              </span>
            </button>
            <button
              type="button"
              class="btn btn--icon ws-launcher__help"
              data-help="background-runs"
              v-tooltip="helpLabel('background-runs')"
              :aria-label="helpLabel('background-runs')"
              @click="emit('help', 'background-runs')"
            >
              <ToolIcon name="help" :size="14" aria-hidden="true" />
            </button>
          </span>
          <span class="ws-launcher__pair">
            <button type="button" class="ws-launcher__card ws-launcher__wide" data-launch="action" @click="emit('action')">
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
              </svg>
              <span class="ws-launcher__words">
                <span class="ws-launcher__name">{{ tw("action.menuItem") }}</span>
                <span class="ws-launcher__sub">{{ tw("launcher.actionHint") }}</span>
              </span>
            </button>
            <button
              type="button"
              class="btn btn--icon ws-launcher__help"
              data-help="actions"
              v-tooltip="helpLabel('actions')"
              :aria-label="helpLabel('actions')"
              @click="emit('help', 'actions')"
            >
              <ToolIcon name="help" :size="14" aria-hidden="true" />
            </button>
          </span>
        </div>
      </template>
      <div v-else class="ws-launcher__main">
        <p class="ws-launcher__runhint" data-launch-hint="run">{{ tw("run.mainTaskHint") }}</p>
        <button type="button" class="btn ws-btn--link ws-launcher__newtask" @click="emit('newTask')">{{ tw("launcher.newTask") }}</button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.ws-launcher {
  /* The cards fold by the room the centre has, not the window. */
  container: ws-launcher / inline-size;
  height: 100%;
  display: flex;
  overflow-y: auto;
}
/* Automatic margins centre it, and give way (no cut top) when it is taller than the view. */
.ws-launcher__column {
  box-sizing: border-box;
  width: 100%;
  max-width: 768px;
  margin: auto;
  padding: 24px;
}
.ws-launcher__title {
  margin: 0;
  font-size: 22px;
  font-weight: 600;
  line-height: 1.3;
  letter-spacing: -0.01em;
  color: var(--ws-text);
}
.ws-launcher__where {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin-top: 6px;
}
.ws-launcher__hint {
  margin: 0;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-md);
  color: var(--ws-text-muted);
}
.ws-launcher__path {
  font-family: var(--font-mono);
  font-size: var(--font-size-base);
  color: var(--ws-text);
}
.ws-launcher__copy {
  flex: none;
  width: 26px;
  height: 26px;
  border-radius: var(--ws-radius-sm);
  color: var(--ws-text-muted);
}
.ws-launcher__copy:hover:not(:disabled) {
  background: var(--ws-hover);
  color: var(--ws-text);
}
.ws-launcher__copied {
  flex: none;
  font-size: var(--font-size-sm);
  color: var(--ws-text-muted);
}
.ws-launcher__shell {
  display: flex;
  align-items: center;
  gap: 16px;
  margin-top: 24px;
  padding: 14px 16px 14px 20px;
  border: 1px solid var(--ws-line-strong);
  border-radius: var(--ws-radius-frame);
  background: var(--ws-card);
}
.ws-launcher__prompt {
  flex: none;
  color: var(--ws-empty-icon);
}
.ws-launcher__words {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ws-launcher__name {
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--ws-text);
}
.ws-launcher__sub {
  font-size: var(--font-size-sm);
  line-height: 1.4;
  color: var(--ws-text-muted);
}
.ws-launcher__start {
  flex: none;
}
.ws-launcher__enter {
  display: none;
}
.ws-launcher__start:focus .ws-launcher__enter {
  display: block;
}
.ws-launcher__section {
  margin: 24px 0 10px;
  font-size: var(--font-size-md);
  font-weight: 500;
  color: var(--ws-text-secondary);
}
.ws-launcher__agents {
  display: grid;
  grid-template-columns: repeat(5, minmax(0, 1fr));
  gap: 8px;
}
.ws-launcher__card {
  min-width: 0;
  border: 1px solid var(--ws-line-strong);
  border-radius: var(--ws-radius-frame);
  background: var(--ws-card);
  color: var(--ws-text-secondary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.ws-launcher__card:hover {
  background: var(--ws-card-hover);
}
.ws-launcher__card:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: 2px;
}
.ws-launcher__agent {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 16px;
  padding: 16px;
}
.ws-launcher__alone {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}
/* One card: the button fills it, its ? sits in the corner, beside it for the keyboard. */
.ws-launcher__pair {
  position: relative;
  display: flex;
  min-width: 0;
}
.ws-launcher__wide {
  flex: 1;
  display: flex;
  align-items: flex-start;
  gap: 12px;
  padding: 14px 44px 14px 16px;
}
.ws-launcher__wide > svg {
  flex: none;
  margin-top: 1px;
}
.ws-launcher__help {
  position: absolute;
  top: 8px;
  right: 8px;
  width: 28px;
  height: 28px;
  border-radius: var(--ws-radius-btn);
  color: var(--ws-text-muted);
}
.ws-launcher__help:hover:not(:disabled) {
  background: var(--ws-hover);
  color: var(--ws-link);
}
.ws-launcher__main {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 4px 16px;
  margin-top: 24px;
  padding-top: 14px;
  border-top: 1px solid var(--ws-line);
}
.ws-launcher__runhint {
  margin: 0;
  font-size: var(--font-size-base);
  color: var(--ws-text-muted);
}
@container ws-launcher (max-width: 640px) {
  .ws-launcher__agents {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
}
@container ws-launcher (max-width: 500px) {
  .ws-launcher__alone {
    grid-template-columns: minmax(0, 1fr);
  }
}
@container ws-launcher (max-width: 400px) {
  .ws-launcher__agents {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  .ws-launcher__shell {
    flex-wrap: wrap;
  }
}
</style>
