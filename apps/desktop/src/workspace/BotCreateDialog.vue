<script setup lang="ts">
/**
 * Creates a Bot file: its name, the Action it starts, its daily limit. Presentational:
 * it emits the draft, the parent writes the file. The path it will have is shown, and so
 * is that the Bot starts off: turning it on is another dialog, with both texts to read.
 */
import { computed, nextTick, onMounted, reactive, ref, useId, watch } from "vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw } from "../utils/workspaceStrings";
import { NAME_MAX } from "./actionFile";
import { botFilePath } from "./botCatalog";
import { PER_DAY_DEFAULT, PER_DAY_MAX, PER_DAY_MIN, newBotFileName, newBotRefusal, type BotActionChoice, type NewBot, type NewBotRefusal } from "./botNew";

const props = defineProps<{
  choices: BotActionChoice[];
  /** The Bot files already there: the new one takes another name. */
  taken: string[];
  busy: boolean;
  /** Why the last Create was refused. */
  error?: string | null;
}>();
const emit = defineEmits<{ create: [draft: NewBot]; cancel: [] }>();

const { t } = useI18n();
const id = useId();
const nameInput = ref<HTMLInputElement | null>(null);
const form = reactive({
  name: props.choices[0]?.name ?? "",
  action: props.choices[0]?.key ?? "",
  perDay: PER_DAY_DEFAULT as number | string,
});
const attempted = ref(false);
/** The name follows the Action until the user types one. */
let named = false;
function onNameInput() {
  named = true;
}

const GROUPS: Array<{ source: BotActionChoice["source"]; label: WorkspaceKey }> = [
  { source: "repository", label: "action.sectionRepo" },
  { source: "builtin", label: "action.sectionBuiltin" },
];
const groups = computed(() =>
  GROUPS.map((g) => ({ ...g, choices: props.choices.filter((c) => c.source === g.source) })).filter((g) => g.choices.length > 0),
);
const chosen = computed(() => props.choices.find((c) => c.key === form.action) ?? null);
watch(
  () => form.action,
  () => {
    if (!named && chosen.value) form.name = chosen.value.name;
  },
);

const REFUSAL_KEY: Record<NewBotRefusal, WorkspaceKey> = {
  badName: "bot.createBadName",
  badAction: "bot.createBadAction",
  badPerDay: "bot.createBadPerDay",
};
const refusal = computed(() => newBotRefusal(form, props.choices));
const path = computed(() => botFilePath(newBotFileName(form, props.taken)));

onMounted(() => {
  void nextTick(() => {
    nameInput.value?.focus();
    nameInput.value?.select();
  });
});

function submit() {
  attempted.value = true;
  if (props.busy || refusal.value !== null) return;
  emit("create", { ...form });
}
</script>

<template>
  <BaseModal :title="tw('bot.createTitle')" size="md" @close="emit('cancel')">
    <form :id="`${id}-form`" class="ws-botnew" novalidate @submit.prevent="submit">
      <p class="ws-botnew__note">{{ tw("bot.createIntro") }}</p>
      <p class="ws-botnew__trigger">{{ tw("bot.trigger.ciFailed") }}</p>

      <label class="ws-botnew__label" :for="`${id}-name`">{{ tw("action.name") }}</label>
      <input
        :id="`${id}-name`"
        ref="nameInput"
        v-model="form.name"
        type="text"
        class="ws-botnew__input"
        spellcheck="false"
        autocomplete="off"
        :maxlength="NAME_MAX * 2"
        :aria-describedby="`${id}-path`"
        @input="onNameInput"
      />
      <p :id="`${id}-path`" class="ws-botnew__note ws-botnew__path">{{ path }}</p>

      <label class="ws-botnew__label" :for="`${id}-action`">{{ tw("bot.createAction") }}</label>
      <select :id="`${id}-action`" v-model="form.action" class="ws-botnew__input">
        <optgroup v-for="g in groups" :key="g.source" :label="tw(g.label)">
          <option v-for="c in g.choices" :key="c.key" :value="c.key">{{ c.name }}</option>
        </optgroup>
      </select>
      <p v-if="chosen?.description" class="ws-botnew__note">{{ chosen.description }}</p>

      <label class="ws-botnew__label" :for="`${id}-perday`">{{ tw("bot.createPerDay") }}</label>
      <input
        :id="`${id}-perday`"
        v-model="form.perDay"
        type="number"
        class="ws-botnew__input ws-botnew__num"
        :min="PER_DAY_MIN"
        :max="PER_DAY_MAX"
        step="1"
      />

      <p v-if="attempted && refusal" class="ws-botnew__refusal" role="alert">{{ tw(REFUSAL_KEY[refusal]) }}</p>
      <p v-else-if="error" class="ws-botnew__refusal" role="alert">{{ error }}</p>
    </form>
    <template #footer>
      <button type="button" class="bm-btn bm-btn--ghost" :disabled="busy" @click="emit('cancel')">{{ t("common.cancel") }}</button>
      <button type="submit" :form="`${id}-form`" class="bm-btn bm-btn--primary" :disabled="busy">{{ tw("bot.createButton") }}</button>
    </template>
  </BaseModal>
</template>

<style scoped>
.ws-botnew {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.ws-botnew__label {
  margin: var(--space-2) 0 0;
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  color: var(--color-text);
}
.ws-botnew__trigger {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text);
}
.ws-botnew__input {
  width: 100%;
  box-sizing: border-box;
  padding: var(--space-2) var(--space-3);
  font-size: var(--font-size-md);
  font-family: inherit;
  color: var(--color-text);
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}
.ws-botnew__input:focus {
  outline: none;
  border-color: var(--color-accent);
}
.ws-botnew__num {
  width: 110px;
  font-family: var(--font-mono);
}
.ws-botnew__note {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--ws-text-muted);
  line-height: 1.5;
}
.ws-botnew__path {
  font-family: var(--font-mono);
  overflow-wrap: anywhere;
}
.ws-botnew__refusal {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-danger);
  line-height: 1.5;
}
</style>
