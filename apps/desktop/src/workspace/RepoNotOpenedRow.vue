<script setup lang="ts">
/**
 * In the sidebar, under a repository whose folder GitWand may not use: why,
 * the folder, and Open when opening it is what is missing. Presentational.
 */
import { useI18n } from "../composables/useI18n";
import type { BlockedState } from "../composables/useRepoAdmission";
import { blockedLine } from "../utils/repoBlock";
import { tw } from "../utils/workspaceStrings";

defineProps<{ path: string; name: string; state: BlockedState }>();
const emit = defineEmits<{ open: [] }>();
const { t } = useI18n();
</script>

<template>
  <div class="ws-blocked">
    <p class="ws-blocked__line">{{ blockedLine(state) }}</p>
    <p class="ws-blocked__path">{{ path }}</p>
    <button
      v-if="state === 'not-opened'"
      type="button"
      class="btn ws-btn--secondary ws-btn--sm"
      :aria-label="tw('access.openNamed', name)"
      @click="emit('open')"
    >
      {{ t("repoAccess.open") }}
    </button>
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
