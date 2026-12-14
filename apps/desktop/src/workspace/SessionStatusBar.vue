<script setup lang="ts">
/**
 * Session mode's status bar: chips under the terminal, what the workspace
 * knows about the active tab. Only known parts get a chip (no model, context,
 * pause or stop). Task 7 adds the restore-point chip after the agent chip.
 */
import AgentIcon from "../components/AgentIcon.vue";
import { tw } from "../utils/workspaceStrings";
import type { StatusChips } from "./sessionChrome";

defineProps<{ chips: StatusChips }>();
defineEmits<{ restore: [] }>();
</script>

<template>
  <div class="ws-statusbar" role="group" :aria-label="tw('statusBar.label')">
    <span v-if="chips.agent" class="ws-statusbar__chip ws-statusbar__agent">
      <AgentIcon :agent="chips.agent.type" :size="14" />
      <span>{{ chips.agent.name }}</span>
      <span v-if="chips.agent.status" class="ws-statusbar__status"><span aria-hidden="true">·</span> {{ chips.agent.status }}</span>
    </span>
  </div>
</template>

<style scoped>
.ws-statusbar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
  padding: 8px 12px;
  background: var(--ws-inset);
  border: 1px solid var(--ws-inset-border);
  border-top-color: var(--ws-line);
  border-radius: 0 0 var(--ws-radius-frame) var(--ws-radius-frame);
  color: var(--ws-text-muted);
  font-size: var(--font-size-sm);
}
.ws-statusbar__chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: var(--ws-radius-sm);
  background: var(--ws-chip-bg);
  box-shadow: var(--ws-chip-shadow);
}
</style>
