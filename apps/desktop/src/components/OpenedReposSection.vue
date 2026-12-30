<script setup lang="ts">
/**
 * Settings: the list of the opened folders, loaded with the section. A list that could not be loaded says so, and can be asked again.
 */
import { nextTick, onMounted, ref, shallowRef, type Component } from "vue";
import { useI18n } from "../composables/useI18n";
import { focusIsNowhere } from "../utils/focusVisible";

const { t } = useI18n();
const list = shallowRef<Component | null>(null);
const error = ref<string | null>(null);
const loading = ref(false);
const root = ref<HTMLElement | null>(null);

async function load() {
  if (loading.value) return;
  loading.value = true;
  try {
    list.value = (await import("./OpenedReposList.vue")).default;
    error.value = null;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    loading.value = false;
  }
}
onMounted(load);

async function onRetry() {
  await load();
  await nextTick();
  if (focusIsNowhere()) root.value?.focus();
}
</script>

<template>
  <section ref="root" class="opened-section" tabindex="-1" :aria-label="t('openedRepos.title')">
    <component :is="list" v-if="list" />
    <div v-else-if="error !== null" class="opened-section__error" role="alert">
      <span>{{ t("openedRepos.loadFailed", error) }}</span>
      <!-- Not `disabled` while it loads: the button would lose the focus. -->
      <button type="button" class="opened-section__retry" :aria-disabled="loading || undefined" @click="onRetry">
        {{ loading ? t("repoAccess.trying") : t("repoAccess.tryAgain") }}
      </button>
    </div>
    <p v-else class="opened-section__loading" role="status">{{ t("common.loading") }}</p>
  </section>
</template>

<style scoped>
.opened-section:focus {
  outline: none;
}
.opened-section__loading,
.opened-section__error {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}
.opened-section__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  color: var(--color-danger);
  overflow-wrap: anywhere;
}
.opened-section__retry {
  padding: var(--space-2) var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text);
  font-size: var(--font-size-sm);
  cursor: pointer;
}
.opened-section__retry[aria-disabled="true"] {
  opacity: 0.6;
  cursor: default;
}
</style>
