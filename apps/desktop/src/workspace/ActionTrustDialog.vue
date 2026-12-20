<script setup lang="ts">
/**
 * Asks once per repository before its Actions can start: each untrusted or changed Action's file, in full.
 * The text is shown as text, with hidden characters turned into markers, so nothing in it is invisible.
 */
import { computed, nextTick, onMounted, ref } from "vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import { tw } from "../utils/workspaceStrings";
import { markInvisible } from "./actionFile";
import type { CatalogEntry } from "./actionCatalog";
import { CONFIRM_GUARD_MS } from "./runLaunch";

const props = defineProps<{ entries: { entry: CatalogEntry; text: string }[]; busy?: boolean }>();
const emit = defineEmits<{ trust: []; cancel: [] }>();

const { t } = useI18n();
const cancelButton = ref<HTMLButtonElement | null>(null);
let shownAt = 0;

onMounted(() => {
  shownAt = Date.now();
  // Cancel is the safe button: a held or repeated Enter cannot trust anything.
  void nextTick(() => cancelButton.value?.focus());
});

const shown = computed(() =>
  props.entries.map(({ entry, text }) => {
    const marked = markInvisible(text);
    return { key: entry.key, path: `.gitwand/actions/${entry.file?.name ?? entry.name}`, text: marked, marked: marked !== text };
  }),
);
const anyMarked = computed(() => shown.value.some((s) => s.marked));

function trust(e: MouseEvent) {
  if (props.busy) return;
  // The second click of a double click, however slow, is not an answer; nor is one within the guard.
  if (e.detail > 1) return;
  if (Date.now() - shownAt < CONFIRM_GUARD_MS) return;
  emit("trust");
}

/** A key held down on the button repeats: it never answers. */
function onTrustKey(e: KeyboardEvent) {
  if (e.repeat) e.preventDefault();
}
</script>

<template>
  <BaseModal :title="tw('action.trustTitle')" size="md" @close="emit('cancel')">
    <div class="ws-trust">
      <p class="ws-trust__intro">{{ tw("action.trustIntro") }}</p>
      <p v-if="anyMarked" class="ws-trust__note">{{ tw("action.trustInvisible") }}</p>
      <section v-for="s in shown" :key="s.key" class="ws-trust__file">
        <h3 class="ws-trust__path">{{ s.path }}</h3>
        <pre class="ws-trust__text">{{ s.text }}</pre>
      </section>
    </div>
    <template #footer>
      <button ref="cancelButton" type="button" class="bm-btn bm-btn--ghost" @click="emit('cancel')">{{ t("common.cancel") }}</button>
      <button
        type="button"
        class="bm-btn bm-btn--primary"
        :disabled="busy"
        @click="trust($event)"
        @keydown="onTrustKey"
      >
        {{ tw("action.trustButton") }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.ws-trust {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ws-trust__intro,
.ws-trust__note {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-muted);
}
.ws-trust__path {
  margin: 0 0 4px;
  font: 600 12px var(--font-mono);
  overflow-wrap: anywhere;
}
.ws-trust__text {
  margin: 0;
  max-height: 220px;
  overflow: auto;
  padding: 8px 10px;
  font: 12px/1.5 var(--font-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: 6px;
}
</style>
