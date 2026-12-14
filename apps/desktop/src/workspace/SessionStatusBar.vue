<script setup lang="ts">
/**
 * Session mode's status bar: chips under the terminal, what the workspace
 * knows about the active tab. Only known parts get a chip (no model, context,
 * pause or stop). The restore-point chip, after the agent chip, is a button that
 * opens the restore view; it exists only for a count the workspace has read.
 * When the view cannot open (`restoreOpens` false: the tool rail is disabled),
 * the count stays, as plain text with the same look, never a dead button.
 */
import AgentIcon from "../components/AgentIcon.vue";
import { tw, twCount } from "../utils/workspaceStrings";
import type { StatusChips } from "./sessionChrome";

withDefaults(defineProps<{ chips: StatusChips; restoreOpens?: boolean }>(), { restoreOpens: true });
const restoreLabel = (n: number) => twCount(n, "statusBar.restoreOne", "statusBar.restoreOther");
const restoreCount = (n: number) => twCount(n, "statusBar.restoreCountOne", "statusBar.restoreCountOther");
defineEmits<{ restore: [] }>();
</script>

<template>
  <div class="ws-statusbar" role="group" :aria-label="tw('statusBar.label')">
    <span v-if="chips.agent" class="ws-statusbar__chip ws-statusbar__agent">
      <AgentIcon :agent="chips.agent.type" :size="14" />
      <span>{{ chips.agent.name }}</span>
      <span v-if="chips.agent.status" class="ws-statusbar__status"><span aria-hidden="true">·</span> {{ chips.agent.status }}</span>
    </span>
    <template v-if="chips.restorePoints !== null">
      <button
        v-if="restoreOpens"
        type="button"
        class="ws-statusbar__chip ws-statusbar__restore"
        :aria-label="restoreLabel(chips.restorePoints)"
        v-tooltip="restoreLabel(chips.restorePoints)"
        @click="$emit('restore')"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.07" />
          <path d="M2.5 2.5v3h3" />
          <path d="M8 5v3.2l2 1.3" />
        </svg>
        <span aria-hidden="true">{{ chips.restorePoints }}</span>
      </button>
      <span
        v-else
        class="ws-statusbar__chip ws-statusbar__restore ws-statusbar__restore--static"
        v-tooltip="restoreCount(chips.restorePoints)"
      >
        <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M2.5 8a5.5 5.5 0 1 0 1.8-4.07" />
          <path d="M2.5 2.5v3h3" />
          <path d="M8 5v3.2l2 1.3" />
        </svg>
        <span aria-hidden="true">{{ chips.restorePoints }}</span>
        <span class="ws-statusbar__sr">{{ restoreCount(chips.restorePoints) }}</span>
      </span>
    </template>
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
.ws-statusbar__restore {
  border: 0;
  font: inherit;
  color: inherit;
}
button.ws-statusbar__restore {
  cursor: pointer;
}
button.ws-statusbar__restore:hover {
  color: var(--ws-text);
}
/* The count as text when the restore view cannot open: the same chip, no pointer. */
.ws-statusbar__restore--static {
  position: relative;
  cursor: default;
}
.ws-statusbar__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
button.ws-statusbar__restore:focus-visible {
  outline: 2px solid var(--color-focus-ring);
  outline-offset: 2px;
}
</style>
