<script setup lang="ts">
/**
 * The workspace's empty state: an accent icon, one sentence, at most one main
 * action (the default slot). The `icon` slot replaces the ToolIcon (the bell);
 * the `detail` slot is a secondary line under the sentence.
 */
import ToolIcon from "../components/icons/ToolIcon.vue";
import type { ToolIconName } from "../components/icons/toolIcons";

defineProps<{
  /** A ToolIcon name; the `icon` slot replaces it. */
  icon?: ToolIconName;
  /** The one sentence. */
  line: string;
  /** "status" for a line that changes while shown; none by default. */
  role?: "status";
}>();
</script>

<template>
  <div class="ws-empty" :role="role">
    <span class="ws-empty__icon" aria-hidden="true"><slot name="icon"><ToolIcon v-if="icon" :name="icon" :size="20" /></slot></span>
    <p class="ws-empty__line">{{ line }}</p>
    <slot name="detail" />
    <div v-if="$slots.default" class="ws-empty__actions"><slot /></div>
  </div>
</template>

<style scoped>
.ws-empty {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  text-align: center;
}
.ws-empty__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border-radius: var(--ws-radius-row);
  background: var(--ws-accent-soft);
  color: var(--ws-empty-icon);
}
.ws-empty__icon :deep(svg) {
  width: 20px;
  height: 20px;
}
.ws-empty__line {
  margin: 0;
  max-width: 40ch;
  font-size: var(--font-size-base);
  line-height: 1.5;
  color: var(--ws-text-secondary);
  overflow-wrap: anywhere;
}
.ws-empty__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 4px;
}
</style>
