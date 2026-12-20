<script setup lang="ts">
/** The agent radio group: the run form's, and the Action editor's. */
import { useId } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import { defaultTabTitle } from "../composables/useTerminalSessions";
import type { RunAgentId } from "../utils/backend-runs";
import { tw } from "../utils/workspaceStrings";
import { RUN_AGENTS } from "./runAgents";

defineProps<{ modelValue: RunAgentId | string; disabled?: boolean }>();
const emit = defineEmits<{ "update:modelValue": [agent: RunAgentId] }>();
const id = useId();
</script>

<template>
  <div class="ws-run__agents" role="radiogroup" :aria-label="tw('run.agent')">
    <label v-for="a in RUN_AGENTS" :key="a" class="ws-run__agent" :class="{ 'ws-run__agent--off': disabled && modelValue !== a }">
      <input type="radio" :name="`${id}-agent`" :value="a" :checked="modelValue === a" :disabled="disabled" @change="emit('update:modelValue', a)" />
      <AgentIcon :agent="a" :size="16" />
      <span>{{ defaultTabTitle(a) }}</span>
    </label>
  </div>
</template>

<style scoped>
.ws-run__agents {
  display: flex;
  gap: var(--space-4);
}
.ws-run__agent--off {
  opacity: 0.5;
}
.ws-run__agent {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-md);
  color: var(--ws-text);
}
</style>
