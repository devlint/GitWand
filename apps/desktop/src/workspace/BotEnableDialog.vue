<script setup lang="ts">
/**
 * Turns a Bot on (D4): the Bot's file and its Action's full text, with hidden characters
 * marked, the daily limit, the consent sentence, and the level its runs get. Turn on only
 * answers with the level: the parent re-reads both files and refuses if either changed.
 */
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import type { RunLevel } from "../utils/backend-runs";
import { tw } from "../utils/workspaceStrings";
import { markInvisible } from "./actionFile";
import type { BotEntry } from "./botCatalog";
import { CONFIRM_GUARD_MS } from "./runLaunch";

const props = defineProps<{
  entry: BotEntry;
  botText: string;
  actionText: string;
  actionLabel: string;
  suggested: RunLevel | null;
  current: RunLevel | null;
  busy: boolean;
  /** Why the last Turn on was refused (the files changed, the listing failed). */
  error?: string | null;
}>();
const emit = defineEmits<{ enable: [level: RunLevel]; cancel: [] }>();

const { t } = useI18n();
const cancelButton = ref<HTMLButtonElement | null>(null);
const id = `ws-bot-enable-${Math.random().toString(36).slice(2)}`;
// No level stated by the Action: read, the safer one for an unattended run.
const level = ref<RunLevel>(props.current ?? props.suggested ?? "read");
let shownAt = 0;
let answered = false;

// Pinned when the dialog opens: the text the reader sees is what Turn on answers for.
const botShown = markInvisible(props.botText);
const actionShown = markInvisible(props.actionText);
const trigger = props.entry.on === "ci-failed" ? tw("bot.trigger.ciFailed") : null;
const perDay = props.entry.perDay === 1 ? tw("bot.perDayOne") : tw("bot.perDayOther", props.entry.perDay);

function cancel() {
  answered = true;
  emit("cancel");
}
// Closed without an answer (the parent unmounts it): nothing stays waiting.
onBeforeUnmount(() => {
  if (!answered) cancel();
});
onMounted(() => {
  shownAt = Date.now();
  // Cancel is the safe button: a held or repeated Enter turns nothing on.
  void nextTick(() => cancelButton.value?.focus());
});

function enable(e: MouseEvent) {
  if (props.busy) return;
  // The second click of a double click, or a click within the guard, is not an answer.
  if (e.detail > 1) return;
  if (Date.now() - shownAt < CONFIRM_GUARD_MS) return;
  emit("enable", level.value);
}
function onEnableKey(e: KeyboardEvent) {
  if (e.repeat) e.preventDefault();
}
</script>

<template>
  <BaseModal :title="tw('bot.enableTitle')" size="md" @close="cancel">
    <div class="ws-botask">
      <p class="ws-botask__text">{{ tw("bot.enableIntro") }}</p>
      <p v-if="trigger" class="ws-botask__text ws-botask__strong">{{ trigger }}</p>
      <section class="ws-botask__file">
        <h3 class="ws-botask__path">{{ tw("bot.enableBotFile", entry.file) }}</h3>
        <pre class="ws-botask__pre">{{ botShown }}</pre>
      </section>
      <section class="ws-botask__file">
        <h3 class="ws-botask__path">{{ actionLabel }}</h3>
        <pre class="ws-botask__pre">{{ actionShown }}</pre>
      </section>
      <p class="ws-botask__text">{{ perDay }}</p>
      <p class="ws-botask__text">{{ tw("bot.enableAlready") }}</p>
      <p class="ws-botask__text ws-botask__strong">{{ tw("bot.enableConsent") }}</p>
      <fieldset class="ws-botask__fieldset">
        <legend class="ws-botask__label">{{ tw("bot.enableLevel") }}</legend>
        <label class="ws-botask__choice">
          <input v-model="level" type="radio" :name="`${id}-level`" value="write" />
          <span>{{ tw("run.levelWrite") }}</span>
        </label>
        <label class="ws-botask__choice">
          <input v-model="level" type="radio" :name="`${id}-level`" value="read" />
          <span>{{ tw("run.levelRead") }}</span>
        </label>
        <p v-if="suggested" class="ws-botask__note">{{ tw(suggested === "write" ? "action.suggestsWrite" : "action.suggestsRead") }}</p>
      </fieldset>
      <p v-if="error" class="ws-botask__error" role="alert">{{ error }}</p>
    </div>
    <template #footer>
      <button ref="cancelButton" type="button" class="bm-btn bm-btn--ghost" @click="cancel">{{ t("common.cancel") }}</button>
      <button type="button" class="bm-btn bm-btn--primary" :disabled="busy" @click="enable($event)" @keydown="onEnableKey">
        {{ tw("bot.enableButton") }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.ws-botask {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.ws-botask__text,
.ws-botask__note {
  margin: 0;
  font-size: 12px;
  color: var(--color-text-muted);
}
.ws-botask__strong {
  color: var(--color-text);
}
.ws-botask__path {
  margin: 0 0 4px;
  font: 600 12px var(--font-mono);
  overflow-wrap: anywhere;
}
.ws-botask__pre {
  margin: 0;
  max-height: 220px;
  overflow: auto;
  padding: 8px 10px;
  font: 12px/1.5 var(--font-mono);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}
.ws-botask__fieldset {
  margin: 0;
  padding: 0;
  border: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ws-botask__label {
  margin-bottom: 4px;
  font-size: 12px;
  font-weight: 600;
}
.ws-botask__choice {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.ws-botask__error {
  margin: 0;
  font-size: 12px;
  color: var(--ws-danger-text);
}
</style>
