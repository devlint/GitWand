<script setup lang="ts">
/**
 * The classic interface's tab whose folder GitWand may not use: why, the
 * folder, and Open when opening it is what is missing.
 */
import { onBeforeUnmount, onMounted } from "vue";
import { useI18n } from "../composables/useI18n";
import { useRepoAdmission, type BlockedState } from "../composables/useRepoAdmission";
import { blockedLine } from "../utils/repoBlock";

const props = defineProps<{ path: string; state: BlockedState }>();
const emit = defineEmits<{ open: [] }>();
const { t } = useI18n();
const { refresh } = useRepoAdmission();

// Back in the window: the disk may have been plugged in meanwhile.
const look = () => void refresh([props.path]);
onMounted(() => window.addEventListener("focus", look));
onBeforeUnmount(() => window.removeEventListener("focus", look));
</script>

<template>
  <div class="repo-blocked">
    <svg class="repo-blocked__icon" width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
    </svg>
    <p class="repo-blocked__line" role="status">{{ blockedLine(state) }}</p>
    <p class="repo-blocked__path">{{ path }}</p>
    <button v-if="state === 'not-opened'" type="button" class="btn btn--primary repo-blocked__open" @click="emit('open')">
      {{ t("repoAccess.open") }}
    </button>
  </div>
</template>

<style scoped>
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
