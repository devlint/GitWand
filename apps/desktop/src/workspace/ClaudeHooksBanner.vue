<script setup lang="ts">
/**
 * Offered once, in a shell tab where `claude` runs: GitWand's hooks go into
 * the user's Claude Code settings only after a click on Install. The
 * disclosure shows exactly what would be added.
 */
import { computed } from "vue";
import type { ClaudeHooksStatus } from "../utils/backend-agent";
import { tw } from "../utils/workspaceStrings";

/** `done`: just installed; the banner then only says running sessions need a restart. */
const props = defineProps<{ status: ClaudeHooksStatus; error?: string | null; busy?: boolean; done?: boolean }>();
defineEmits<{ install: []; "not-now": []; never: []; close: [] }>();

const planned = computed(() => JSON.stringify(props.status.planned, null, 2));
</script>

<template>
  <section v-if="done" class="ws-hooks" :aria-label="tw('hooks.setting')">
    <p class="ws-hooks__text" role="status">{{ tw("hooks.restart") }}</p>
    <div class="ws-hooks__actions">
      <button type="button" class="btn ws-btn--primary ws-btn--sm ws-hooks__ok" @click="$emit('close')">{{ tw("hooks.ok") }}</button>
    </div>
  </section>
  <section v-else class="ws-hooks" :aria-label="tw('hooks.setting')">
    <p class="ws-hooks__text">{{ tw("hooks.banner") }}</p>
    <details class="ws-hooks__details">
      <summary>{{ tw("hooks.disclosure") }}</summary>
      <p class="ws-hooks__path mono">{{ status.path }}</p>
      <pre class="ws-hooks__json mono" tabindex="0">{{ planned }}</pre>
    </details>
    <p v-if="error" class="ws-hooks__error" role="alert">{{ error }}</p>
    <div class="ws-hooks__actions">
      <button type="button" class="btn ws-btn--primary ws-btn--sm" :disabled="busy" @click="$emit('install')">{{ tw("hooks.install") }}</button>
      <button type="button" class="btn ws-btn--secondary ws-btn--sm" @click="$emit('not-now')">{{ tw("hooks.notNow") }}</button>
      <button type="button" class="btn ws-btn--link ws-btn--sm" @click="$emit('never')">{{ tw("hooks.never") }}</button>
    </div>
  </section>
</template>

<style scoped>
.ws-hooks {
  margin: 0 20px 12px;
  padding: 12px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  background: var(--ws-inset);
  border: 1px solid var(--ws-line);
  border-radius: var(--ws-radius-frame);
  color: var(--ws-text);
  font-size: var(--font-size-base);
}
.ws-hooks__text {
  margin: 0;
}
.ws-hooks__details summary {
  cursor: pointer;
  color: var(--ws-text-muted);
}
.ws-hooks__path {
  margin: var(--space-2) 0 0;
  color: var(--ws-text-muted);
  font-size: var(--font-size-sm);
}
.ws-hooks__json {
  margin: var(--space-2) 0 0;
  padding: var(--space-3);
  max-height: 200px;
  overflow: auto;
  background: var(--ws-panel);
  border: 1px solid var(--ws-line);
  border-radius: var(--ws-radius-sm);
  font-size: var(--font-size-sm);
}
.ws-hooks__error {
  margin: 0;
  color: var(--ws-danger-text);
}
.ws-hooks__actions {
  display: flex;
  gap: var(--space-2);
}
</style>
