<script setup lang="ts">
/**
 * In the sidebar, under a repository whose folder GitWand may not use: why,
 * the folder, and what can be done about it.
 */
import RepoBlockAction from "../components/RepoBlockAction.vue";
import type { BlockedState } from "../composables/useRepoAdmission";
import { blockedLine } from "../utils/repoBlock";
import { tw } from "../utils/workspaceStrings";

defineProps<{ path: string; name: string; state: BlockedState }>();
const emit = defineEmits<{ open: []; retry: [] }>();
</script>

<template>
  <div class="ws-blocked">
    <p class="ws-blocked__line">{{ blockedLine(state) }}</p>
    <p class="ws-blocked__path">{{ path }}</p>
    <RepoBlockAction
      class="btn ws-btn--secondary ws-btn--sm"
      :path="path"
      :state="state"
      :aria-label="tw(state === 'no-answer' || state === 'busy' ? 'access.tryAgainNamed' : 'access.openNamed', name)"
      @open="emit('open')"
      @retry="emit('retry')"
    />
  </div>
</template>

<style scoped>
.ws-blocked {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 6px;
  margin: 2px 0 14px 16px;
  padding: 2px 8px 2px 18px;
  border-left: 2px solid var(--ws-trunk);
}
.ws-blocked__line {
  margin: 0;
  font-size: var(--font-size-sm);
  line-height: 1.4;
  color: var(--ws-text-secondary);
}
.ws-blocked__path {
  margin: 0;
  max-width: 100%;
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  color: var(--ws-text-muted);
  overflow-wrap: anywhere;
}
</style>
