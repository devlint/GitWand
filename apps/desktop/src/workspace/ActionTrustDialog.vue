<script setup lang="ts">
/**
 * Asks once per repository before its Actions can start: each untrusted or changed Action's file, in full.
 * The text is shown as text, with hidden characters turned into markers, so nothing in it is invisible.
 */
import { nextTick, onMounted, ref } from "vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import { tw } from "../utils/workspaceStrings";
import { markInvisible } from "./actionFile";
import type { CatalogEntry } from "./actionCatalog";
import { CONFIRM_GUARD_MS } from "./runLaunch";

const props = defineProps<{ entries: { entry: CatalogEntry; text: string }[]; busy?: boolean }>();
/** What the user was shown, and so what a "trust" answers for. */
export interface TrustedFile {
  key: string;
  name: string;
  hash: string;
}
const emit = defineEmits<{ trust: [files: TrustedFile[]]; cancel: [] }>();

const { t } = useI18n();
const cancelButton = ref<HTMLButtonElement | null>(null);
let shownAt = 0;

onMounted(() => {
  shownAt = Date.now();
  // Cancel is the safe button: a held or repeated Enter cannot trust anything.
  void nextTick(() => cancelButton.value?.focus());
});

// Pinned when the dialog opens: a later change of the prop neither swaps the text under the reader's eyes
// nor changes what "trust" answers for. A parent that wants to show other text mounts a new dialog.
// An entry with no file hash cannot be trusted: it is neither shown nor answered for.
const shown = props.entries.filter(({ entry }) => entry.file !== null).map(({ entry, text }) => {
  const marked = markInvisible(text);
  const name = entry.file!.name;
  const lines = text === "" ? 0 : text.endsWith("\n") ? text.split("\n").length - 1 : text.split("\n").length;
  return {
    key: entry.key,
    name,
    hash: entry.file!.hash,
    path: `.gitwand/actions/${name}`,
    text: marked,
    marked: marked !== text,
    lines,
  };
});
const anyMarked = shown.some((s) => s.marked);

function trust(e: MouseEvent) {
  if (props.busy) return;
  // The second click of a double click, however slow, is not an answer; nor is one within the guard.
  if (e.detail > 1) return;
  if (Date.now() - shownAt < CONFIRM_GUARD_MS) return;
  const files: TrustedFile[] = [];
  for (const s of shown) files.push({ key: s.key, name: s.name, hash: s.hash });
  emit("trust", files);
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
        <h3 class="ws-trust__path">{{ s.path }} <span class="ws-trust__lines">· {{ s.lines === 1 ? tw("action.trustLinesOne") : tw("action.trustLinesOther", s.lines) }}</span></h3>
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
.ws-trust__lines {
  font-weight: 400;
  color: var(--color-text-muted);
}
.ws-trust__text {
  margin: 0;
  padding: 8px 10px;
  font: 12px/1.5 var(--font-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: 6px;
}
</style>
