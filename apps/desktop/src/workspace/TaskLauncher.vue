<script setup lang="ts">
/**
 * What the centre shows for a task with no session: start a shell or one of
 * the agents GitWand knows. Presentational: the parent opens the session.
 */
import AgentIcon from "../components/AgentIcon.vue";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { useI18n } from "../composables/useI18n";
import type { TerminalTabType } from "../composables/useTerminalSessions";
import { tw } from "../utils/workspaceStrings";
import { helpTopic, type HelpTopicId } from "./helpTopics";
import type { AgentType } from "./taskSummary";
import type { Task } from "./useTasks";
import WorkspaceEmpty from "./WorkspaceEmpty.vue";

defineProps<{ task: Task }>();
const emit = defineEmits<{ launch: [type?: TerminalTabType]; run: []; action: []; help: [topic: HelpTopicId] }>();
const { t } = useI18n();

/** The accessible name and tooltip of a topic's ? button. */
function helpLabel(id: HelpTopicId): string {
  return tw("help.named", tw(helpTopic(id).title));
}

const AGENTS: Array<{ type: AgentType; label: () => string }> = [
  { type: "claude", label: () => t("terminal.menuClaude") },
  { type: "codex", label: () => t("terminal.menuCodex") },
  { type: "opencode", label: () => t("terminal.menuOpenCode") },
  { type: "antigravity", label: () => t("terminal.menuAntigravity") },
  { type: "vibe", label: () => t("terminal.menuVibe") },
];
</script>

<template>
  <WorkspaceEmpty class="ws-launcher" icon="session" :line="tw('launcherTitle')">
    <template #detail>
      <p class="ws-launcher__hint" :title="task.path">{{ tw("launcherHint", task.path) }}</p>
    </template>
    <button type="button" class="btn ws-btn--primary" data-launch="shell" @click="emit('launch')">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
      </svg>
      {{ tw("launchShell") }}
    </button>
    <button
      v-for="agent in AGENTS"
      :key="agent.type"
      type="button"
      class="btn ws-btn--secondary"
      :data-launch="agent.type"
      @click="emit('launch', agent.type)"
    >
      <AgentIcon :agent="agent.type" />
      {{ agent.label() }}
    </button>
    <!-- A background run works in a task's own worktree: not offered on the main checkout. -->
    <template v-if="!task.isMain">
    <span class="ws-launcher__pair">
      <button type="button" class="btn ws-btn--secondary" data-launch="run" @click="emit('run')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polygon points="6 4 20 12 6 20 6 4" />
        </svg>
        {{ tw("run.menuItem") }}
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
      <button type="button" class="btn ws-btn--secondary" data-launch="action" @click="emit('action')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M13 2 4 14h7l-1 8 9-12h-7z" />
        </svg>
        {{ tw("action.menuItem") }}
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
    </template>
    <p v-else class="ws-launcher__hint ws-launcher__runhint" data-launch-hint="run">{{ tw("run.mainTaskHint") }}</p>
  </WorkspaceEmpty>
</template>

<style scoped>
.ws-launcher {
  height: 100%;
}
.ws-launcher__pair {
  display: inline-flex;
  align-items: stretch;
  gap: 4px;
}
.ws-launcher__help {
  align-self: stretch;
  height: auto;
  min-width: 32px;
  border-radius: var(--ws-radius-btn);
  color: var(--ws-text-muted);
}
.ws-launcher__help:hover:not(:disabled) {
  background: var(--ws-hover);
  color: var(--ws-accent);
}
.ws-launcher__runhint {
  font-family: inherit;
  white-space: normal;
}
.ws-launcher__hint {
  margin: 0;
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  color: var(--ws-text-muted);
}
</style>
