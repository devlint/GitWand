<script setup lang="ts">
/**
 * InterfaceToggle — "Classic | Workspace", the same control in the classic
 * header, the workspace's sidebar and the launch screen. It only asks: `mode`
 * is what is on screen, and changes when the parent has switched (which
 * reloads the window, after a question when something would be lost).
 * In the main chunk (AppHeader): keep it small.
 */
import { useI18n } from "../composables/useI18n";

type Interface = "classic" | "workspace";
defineProps<{ mode: Interface }>();
const emit = defineEmits<{ pick: [mode: Interface] }>();
const { t } = useI18n();
const OPTIONS = [["classic", "header.interfaceClassic"], ["workspace", "header.interfaceWorkspace"]] as const;
</script>

<template>
  <div class="itf-toggle" role="group" :aria-label="t('header.interfaceSwitch')">
    <button
      v-for="[id, label] in OPTIONS"
      :key="id"
      type="button"
      class="itf-toggle__opt"
      :data-interface="id"
      :aria-pressed="mode === id"
      @click="mode !== id && emit('pick', id)"
    >{{ t(label) }}</button>
  </div>
</template>

<style scoped>
.itf-toggle {
  display: inline-grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-md);
  background: var(--color-bg-tertiary);
}
.itf-toggle__opt {
  padding: 4px 10px;
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-muted);
  font: inherit;
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  white-space: nowrap;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}
.itf-toggle__opt:hover {
  color: var(--color-text);
}
.itf-toggle__opt[aria-pressed="true"] {
  background: var(--color-accent);
  color: var(--color-accent-text);
  cursor: default;
}
.itf-toggle__opt:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: 2px;
}
</style>
