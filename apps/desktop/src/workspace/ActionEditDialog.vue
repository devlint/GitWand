<script setup lang="ts">
/**
 * The personal Action editor: creates or edits one saved run form. Presentational:
 * it emits the draft and the caller saves it (`savePersonalAction`), showing a
 * refusal it still throws. The refusal sentences appear after the first Save.
 */
import { computed, reactive, ref, useId, watch } from "vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import { useSettings, type PersonalRunAction } from "../composables/useSettings";
import type { RunAgentId, RunLevel } from "../utils/backend-runs";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw } from "../utils/workspaceStrings";
import { isTyped, useTypedDraft } from "../utils/unsavedWork";
import { NAME_MAX } from "./actionFile";
import { personalRefusal, type PersonalDraft, type PersonalRefusal } from "./personalActions";
import RunAgentPicker from "./RunAgentPicker.vue";
import { LEVEL_HINT_KEY, agentCaps, isRunAgent } from "./runAgents";
import { BUDGET_MAX, BUDGET_MIN, TURNS_MAX, TURNS_MIN } from "./runLaunch";

const props = defineProps<{
  action: PersonalRunAction | null;
  others: PersonalRunAction[];
  /** The sentence of the last save the caller refused. */
  error?: string | null;
  /** The caller's count of refused saves: a change frees Save even when the sentence and the list are the same. */
  refusals?: number;
}>();
const emit = defineEmits<{ save: [draft: PersonalDraft]; cancel: [] }>();

const { t } = useI18n();
const { settings } = useSettings();
const id = useId();
const a = props.action;
const form = reactive({
  name: a?.name ?? "",
  instruction: a?.instruction ?? "",
  // An agent this version does not know stays as stored until the user picks one.
  agent: (a?.agent ?? "claude") as string,
  level: (a?.level ?? "write") as RunLevel,
  maxTurns: (a?.maxTurns ?? "") as number | string,
  maxBudgetUsd: (a?.maxBudgetUsd ?? "") as number | string,
  startWithoutAsking: a?.startWithoutAsking ?? false,
});
useTypedDraft(() => isTyped(form.instruction, a?.instruction));
const attempted = ref(false);
/** What the limits and hints show for the agent: an unknown one shows Claude's, and is named in its own line. */
const knownAgent = computed<RunAgentId>(() => (isRunAgent(form.agent) ? form.agent : "claude"));
const unknownAgent = computed(() => (isRunAgent(form.agent) ? null : form.agent));
const caps = computed(() => agentCaps(knownAgent.value));
/** A number field holding something that is not a number yet (`1e`): the browser reads it as empty, we must not. */
const badInput = reactive({ turns: false, budget: false });
/** A save was emitted: a second one waits until the form or the list changes (the caller refused, say). */
let sent = false;
watch([() => props.others, () => props.error, () => props.refusals], () => (sent = false));
watch(form, () => (sent = false), { deep: true });
// The dollar field is unmounted (or remounted empty) with the agent: its half-typed text goes with it.
watch(
  () => form.agent,
  () => (badInput.budget = false),
);
function onNumber(which: "turns" | "budget", e: Event) {
  badInput[which] = (e.target as HTMLInputElement).validity?.badInput === true;
}

const REFUSAL_KEY: Record<PersonalRefusal, WorkspaceKey> = {
  badName: "action.badName",
  reservedName: "action.reservedName",
  nameTaken: "action.nameTaken",
  badInstruction: "action.badInstruction",
  badTurns: "action.badTurns",
  badBudget: "action.badBudget",
  tooMany: "action.tooMany",
};

function draft(): PersonalDraft {
  return {
    name: form.name,
    instruction: form.instruction,
    agent: form.agent,
    level: form.level,
    maxTurns: form.maxTurns,
    // A hidden field is not a value the user chose.
    maxBudgetUsd: caps.value.dollar ? form.maxBudgetUsd : "",
    startWithoutAsking: form.startWithoutAsking,
  };
}
const refusal = computed(() => personalRefusal(draft(), props.others, props.action?.id ?? null));
const numberRefusal = computed<PersonalRefusal | null>(() => (badInput.turns ? "badTurns" : badInput.budget && caps.value.dollar ? "badBudget" : null));
const shown = computed(() => numberRefusal.value ?? (attempted.value ? refusal.value : null));

function submit(e?: MouseEvent) {
  // The second click of a double click is not another save.
  if (e && e.detail > 1) return;
  attempted.value = true;
  if (sent || numberRefusal.value !== null || refusal.value !== null) return;
  sent = true;
  emit("save", draft());
}
</script>

<template>
  <BaseModal :title="action ? tw('action.editTitle') : tw('action.editTitleNew')" size="md" @close="emit('cancel')">
    <div class="ws-ae">
      <label class="ws-ae__label" :for="`${id}-name`">{{ tw("action.name") }}</label>
      <input :id="`${id}-name`" v-model="form.name" type="text" class="ws-ae__input" spellcheck="false" :maxlength="NAME_MAX * 2" />

      <label class="ws-ae__label" :for="`${id}-prompt`">{{ tw("run.instruction") }}</label>
      <textarea :id="`${id}-prompt`" v-model="form.instruction" class="ws-ae__input ws-ae__prompt" rows="6" spellcheck="false" />
      <p class="ws-ae__note">{{ tw("action.variablesHint") }}</p>

      <span class="ws-ae__label">{{ tw("run.agent") }}</span>
      <RunAgentPicker v-model="form.agent" />
      <p v-if="unknownAgent !== null" class="ws-ae__refusal" role="status">{{ tw("run.notInstalled", unknownAgent.slice(0, 40)) }}</p>

      <fieldset class="ws-ae__fieldset">
        <legend class="ws-ae__label">{{ tw("run.level") }}</legend>
        <label class="ws-ae__choice">
          <input v-model="form.level" type="radio" :name="`${id}-level`" value="write" />
          <span>
            <span>{{ tw("run.levelWrite") }}</span>
            <span class="ws-ae__note">{{ tw(LEVEL_HINT_KEY[knownAgent].write) }}</span>
          </span>
        </label>
        <label class="ws-ae__choice">
          <input v-model="form.level" type="radio" :name="`${id}-level`" value="read" />
          <span>
            <span>{{ tw("run.levelRead") }}</span>
            <span class="ws-ae__note">{{ tw(LEVEL_HINT_KEY[knownAgent].read) }}</span>
          </span>
        </label>
      </fieldset>

      <div class="ws-ae__limits">
        <div class="ws-ae__field">
          <label class="ws-ae__label" :for="`${id}-turns`">{{ caps.limitWord === "steps" ? tw("run.steps") : tw("run.turns") }}</label>
          <input :id="`${id}-turns`" v-model="form.maxTurns" type="number" class="ws-ae__input ws-ae__num" :min="TURNS_MIN" :max="TURNS_MAX" step="1" @input="onNumber('turns', $event)" />
          <p class="ws-ae__note">{{ tw("action.defaultLimit", settings.runMaxTurns) }}</p>
          <p v-if="caps.limitWord === 'steps'" class="ws-ae__note">{{ tw("run.stepsHint") }}</p>
        </div>
        <div v-if="caps.dollar" class="ws-ae__field">
          <label class="ws-ae__label" :for="`${id}-budget`">{{ tw("run.budget") }}</label>
          <input :id="`${id}-budget`" v-model="form.maxBudgetUsd" type="number" class="ws-ae__input ws-ae__num" :min="BUDGET_MIN" :max="BUDGET_MAX" step="0.01" @input="onNumber('budget', $event)" />
          <p class="ws-ae__note">{{ tw("action.noBudget") }}</p>
        </div>
      </div>

      <label class="ws-ae__check">
        <input v-model="form.startWithoutAsking" type="checkbox" />
        <span>
          <span>{{ tw("action.startWithoutAsking") }}</span>
          <span class="ws-ae__note">{{ tw("action.startWithoutAskingHint") }}</span>
        </span>
      </label>

      <p v-if="shown" class="ws-ae__refusal" role="alert">{{ tw(REFUSAL_KEY[shown]) }}</p>
      <p v-else-if="error" class="ws-ae__refusal" role="alert">{{ error }}</p>
    </div>
    <template #footer>
      <button type="button" class="bm-btn bm-btn--ghost" @click="emit('cancel')">{{ t("common.cancel") }}</button>
      <button type="button" class="bm-btn bm-btn--primary" :disabled="numberRefusal !== null" @click="submit($event)">
        {{ tw("action.save") }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.ws-ae {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.ws-ae__label {
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  color: var(--color-text);
  padding: 0;
}
.ws-ae__input {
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
.ws-ae__input:focus {
  outline: none;
  border-color: var(--color-accent);
}
.ws-ae__prompt {
  resize: vertical;
  min-height: 96px;
  line-height: 1.5;
}
.ws-ae__num {
  width: 110px;
  font-family: var(--font-mono);
}
.ws-ae__note {
  display: block;
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--ws-text-muted);
  line-height: 1.5;
}
.ws-ae__fieldset {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  border: none;
}
.ws-ae__choice,
.ws-ae__check {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  font-size: var(--font-size-md);
  color: var(--ws-text);
}
.ws-ae__choice input,
.ws-ae__check input {
  margin-top: 3px;
}
.ws-ae__limits {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
}
.ws-ae__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.ws-ae__refusal {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-danger);
  line-height: 1.5;
}
</style>
