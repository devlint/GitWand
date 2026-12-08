<script setup lang="ts">
/**
 * What the centre shows for a task with no session: start a shell or one of
 * the agents GitWand knows. Presentational: the parent opens the session.
 */
import AgentIcon from "../components/AgentIcon.vue";
import GitWandIllustration from "../components/GitWandIllustration.vue";
import { useI18n } from "../composables/useI18n";
import type { TerminalTabType } from "../composables/useTerminalSessions";
import { tw } from "../utils/workspaceStrings";
import type { AgentType } from "./taskSummary";
import type { Task } from "./useTasks";

defineProps<{ task: Task }>();
const emit = defineEmits<{ launch: [type?: TerminalTabType] }>();
const { t } = useI18n();

const AGENTS: Array<{ type: AgentType; label: () => string }> = [
  { type: "claude", label: () => t("terminal.menuClaude") },
  { type: "codex", label: () => t("terminal.menuCodex") },
  { type: "opencode", label: () => t("terminal.menuOpenCode") },
  { type: "antigravity", label: () => t("terminal.menuAntigravity") },
];
</script>

<template>
  <div class="ws-launcher">
    <GitWandIllustration class="ws-launcher__art" :width="210" />
    <p class="ws-launcher__title">{{ tw("launcherTitle") }}</p>
    <p class="ws-launcher__hint">{{ tw("launcherHint", task.path) }}</p>
    <div class="ws-launcher__actions">
      <button type="button" class="btn btn--primary" data-launch="shell" @click="emit('launch')">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
        </svg>
        {{ tw("launchShell") }}
      </button>
      <button
        v-for="agent in AGENTS"
        :key="agent.type"
        type="button"
        class="btn btn--secondary"
        :data-launch="agent.type"
        @click="emit('launch', agent.type)"
      >
        <AgentIcon :agent="agent.type" />
        {{ agent.label() }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.ws-launcher {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
  height: 100%;
  padding: var(--space-8);
  text-align: center;
}
.ws-launcher__art {
  margin-bottom: var(--space-5);
}
.ws-launcher__title {
  margin: 0;
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-semibold);
  color: var(--color-text);
}
.ws-launcher__hint {
  margin: 0 0 var(--space-5);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}
.ws-launcher__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: var(--space-4);
}
</style>
