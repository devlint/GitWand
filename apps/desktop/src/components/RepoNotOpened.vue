<script setup lang="ts">
/**
 * The classic interface's tab whose folder GitWand may not use: why, the
 * folder, and Open when opening it is what is missing. As a `notice`, a bar
 * over the repository kept on screen. App.vue announces the sentence.
 */
import { useBlockedRecheck } from "../composables/useBlockedRecheck";
import { useI18n } from "../composables/useI18n";
import type { BlockedState } from "../composables/useRepoAdmission";
import { blockedLine } from "../utils/repoBlock";

const props = defineProps<{ path: string; state: BlockedState; notice?: boolean }>();
const emit = defineEmits<{ open: [] }>();
const { t } = useI18n();
useBlockedRecheck(() => [props]);
</script>

<template>
  <div v-if="notice" class="repo-blocked--notice">
    <p class="repo-blocked__text">{{ blockedLine(state) }}</p>
    <button v-if="state === 'not-opened'" type="button" class="btn btn--secondary" @click="emit('open')">
      {{ t("repoAccess.open") }}
    </button>
  </div>
  <div v-else class="repo-blocked">
    <svg class="repo-blocked__icon" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
    <p class="repo-blocked__line">{{ blockedLine(state) }}</p>
    <p class="repo-blocked__path">{{ path }}</p>
    <button v-if="state === 'not-opened'" type="button" class="btn btn--primary repo-blocked__open" @click="emit('open')">
      {{ t("repoAccess.open") }}
    </button>
  </div>
</template>

<style scoped>
.repo-blocked--notice {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--color-border);
  background: var(--color-warning-soft);
}
.repo-blocked__text {
  flex: 1;
  margin: 0;
}
.repo-blocked {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-4);
  padding: var(--space-10);
  text-align: center;
}
.repo-blocked__icon {
  color: var(--color-text-subtle);
}
.repo-blocked__line {
  margin: 0;
  max-width: 420px;
  font-size: var(--font-size-lg);
  line-height: var(--line-height-normal);
}
.repo-blocked__path {
  margin: 0;
  max-width: 100%;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
  overflow-wrap: anywhere;
  user-select: text;
}
.repo-blocked__open {
  margin-top: var(--space-3);
}
</style>
