<script setup lang="ts">
/**
 * Starts, or continues, a background run in a task. Presentational: the
 * start is the shell's (`useRuns().startRun`). What it asks, top to bottom:
 * the instruction, the agent, what the run may do, its limits. The agent's
 * state is read when it opens (and again when the agent changes); until then
 * Start is disabled.
 */
import { computed, nextTick, onMounted, reactive, ref, useId, watch } from "vue";
import { defaultTabTitle } from "../composables/useTerminalSessions";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import { useSettings } from "../composables/useSettings";
import { guardrailsGet } from "../utils/backend-guardrails";
import { decides } from "./guardrails";
import { runAgentInfo, type LoginKind, type RunAgentId, type RunAgentInfo } from "../utils/backend-runs";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw } from "../utils/workspaceStrings";
import { isTyped, useTypedDraft } from "../utils/unsavedWork";
import { markInvisible } from "./actionFile";
import RunAgentPicker from "./RunAgentPicker.vue";
import { LEVEL_HINT_KEY, agentCaps, subscriptionKey as subscriptionKeyOf } from "./runAgents";
import type { RunRecord } from "./runRecords";
import {
  BUDGET_MAX,
  BUDGET_MIN,
  CONFIRM_GUARD_MS,
  TURNS_MAX,
  TURNS_MIN,
  formDefaults,
  formRefusal,
  formRequest,
  needsWriteConfirm,
  runRefusalText,
  type ActionPreset,
  type RunRefusal,
  type RunStartRequest,
} from "./runLaunch";
import type { Task } from "./useTasks";

const props = defineProps<{ task: Task; resumeOf?: RunRecord | null; preset?: ActionPreset | null; thirdParty?: boolean }>();
const emit = defineEmits<{ start: [request: RunStartRequest]; cancel: [] }>();

const { t } = useI18n();
const { settings } = useSettings();
const id = useId();
const info = ref<RunAgentInfo | null>(null);
const infoError = ref<string | null>(null);
// The Action the form was opened with, pinned: the confirmation follows what is in the textarea, not a later prop.
const preset = props.preset ?? null;
const form = reactive(formDefaults(settings.value, null, props.resumeOf, undefined, preset));
// The instruction comes from an Action, maybe somebody else's: hidden characters show as markers.
form.prompt = markInvisible(form.prompt);
const startPrompt = form.prompt;
useTypedDraft(() => isTyped(form.prompt, startPrompt));
/** The repository-write confirmation is showing in the footer. */
const confirming = ref(false);
let confirmShownAt = 0;
const backButton = ref<HTMLButtonElement | null>(null);
// The sentence was for this level and this agent: changing either asks again.
watch(
  () => [form.level, form.agent],
  () => (confirming.value = false),
);
const input = ref<HTMLTextAreaElement | null>(null);
const caps = computed(() => agentCaps(form.agent));
const agentName = computed(() => defaultTabTitle(form.agent));

/** Reads the agent's state; an answer for an agent left since is dropped. */
async function loadInfo(agent: RunAgentId) {
  info.value = null;
  infoError.value = null;
  try {
    const got = await runAgentInfo(agent);
    if (form.agent !== agent) return;
    info.value = got;
    // The login decides the dollar limit's default.
    form.useBudget = formDefaults(settings.value, got, props.resumeOf, agent, preset).useBudget;
  } catch (e) {
    if (form.agent !== agent) return;
    infoError.value = e instanceof Error ? e.message : String(e);
    // Unknown login: the form keeps the API-key shape, with the dollar limit on.
    info.value = { installed: true, supported: true, login: "unknown", platformRefused: false };
  }
}

function pickAgent(agent: RunAgentId) {
  if (props.resumeOf || form.agent === agent) return;
  const d = formDefaults(settings.value, null, null, agent, preset);
  form.agent = agent;
  form.useBudget = d.useBudget;
  void loadInfo(agent);
}

/** The task holds commits: the run cannot commit either (a run never pushes, whatever the task says). */
const noCommit = ref(false);
/** The task has rules on files or commands: only a Claude run asks about them. */
const hasLists = ref(false);

onMounted(() => {
  input.value?.focus();
  // Unreadable guardrails: the start itself is refused, and says why.
  void guardrailsGet(props.task.path).then((g) => {
    noCommit.value = g.rules.commit === "blocked";
    hasLists.value = decides(g.rules);
  }, () => {});
  void loadInfo(form.agent);
});

const subscription = computed(() => caps.value.dollar && info.value?.login === "subscription");
const refusal = computed<RunRefusal | null>(() => formRefusal(form, info.value));
/** The refusal sentence (`runRefusalText`). */
const refusalText = (r: RunRefusal): string => runRefusalText(r, form.agent, agentName.value, tw);
/** Why the form has no dollar limit (null: it has one). */
const NO_DOLLAR_KEY: Record<RunAgentId, WorkspaceKey | null> = { claude: null, codex: "run.codexNoDollar", vibe: null, opencode: "run.opencodeNoDollar" };
const noDollarKey = computed(() => NO_DOLLAR_KEY[form.agent]);
const subscriptionKey = computed(() => subscriptionKeyOf(form.agent));
/** The login line by agent and login (null: none shown; Claude Code's login shows through the dollar limit). */
const LOGIN_LINE_KEY: Record<RunAgentId, Record<LoginKind, WorkspaceKey> | null> = {
  claude: null,
  codex: { subscription: "run.loginChatGpt", apiKey: "run.loginApiKeyCodex", unknown: "run.loginUnknownCodex" },
  vibe: { subscription: "run.loginVibeAccount", apiKey: "run.loginVibeApiKey", unknown: "run.loginVibeUnknown" },
  opencode: { subscription: "run.loginOpencode", apiKey: "run.loginOpencode", unknown: "run.loginOpencode" },
};
const loginLine = computed(() => {
  const l = info.value?.login;
  if (!l) return null;
  const keys = LOGIN_LINE_KEY[form.agent];
  return keys ? tw(keys[l]) : null;
});
/** An empty instruction is not an error to shout about before anything was typed: Start is just off. */
const shown = computed(() => (refusal.value === "emptyPrompt" ? null : refusal.value));

const sourceLine = computed(() => {
  const p = preset;
  if (!p) return null;
  if (p.source === "repository") return tw("action.fromRepo", p.fileName ?? p.name);
  return p.source === "personal" ? tw("action.fromMine") : tw("action.fromBuiltin");
});

/** The confirm button: not within the guard of the sentence appearing. */
function confirmStart(e: MouseEvent) {
  // The second click of a double click (slower than the guard) is not an answer either.
  if (e.detail > 1) return;
  if (Date.now() - confirmShownAt < CONFIRM_GUARD_MS) return;
  submit();
}

function submit() {
  if (refusal.value !== null) return;
  if (!confirming.value && needsWriteConfirm(form, preset)) {
    confirming.value = true;
    confirmShownAt = Date.now();
    // Focus Back: a held or repeated Enter then cannot pass the question.
    void nextTick(() => backButton.value?.focus());
    return;
  }
  emit("start", formRequest(form, props.resumeOf ?? null));
}

/** Cmd/Ctrl+Enter submits; Enter alone is a new line, and a composing Enter is the input method's. */
function onKey(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    // A key held down repeats; and the shortcut never answers the confirmation.
    if (e.repeat || confirming.value) return;
    submit();
  }
}
</script>

<template>
  <BaseModal
    :title="resumeOf ? tw('run.formTitleContinue') : preset ? tw('action.formTitle', preset.name) : tw('run.formTitle')"
    size="md"
    @close="emit('cancel')"
  >
    <div class="ws-run">
      <p v-if="sourceLine" class="ws-run__note">{{ sourceLine }}</p>
      <p v-if="thirdParty" class="ws-run__note">{{ tw("action.thirdParty") }}</p>
      <label class="ws-run__label" :for="`${id}-prompt`">{{ tw("run.instruction") }}</label>
      <textarea
        :id="`${id}-prompt`"
        ref="input"
        v-model="form.prompt"
        class="ws-run__input ws-run__prompt"
        rows="5"
        spellcheck="false"
        :placeholder="resumeOf ? tw('run.placeholderContinue') : tw('run.placeholder', agentName)"
        @keydown="onKey"
      />

      <span class="ws-run__label">{{ tw("run.agent") }}</span>
      <RunAgentPicker :model-value="form.agent" :disabled="!!resumeOf" @update:model-value="pickAgent" />

      <fieldset class="ws-run__fieldset">
        <legend class="ws-run__label">{{ tw("run.level") }}</legend>
        <label class="ws-run__choice">
          <input v-model="form.level" type="radio" :name="`${id}-level`" value="write" />
          <span>
            <span class="ws-run__choice-main">{{ tw("run.levelWrite") }}</span>
            <span class="ws-run__note">{{ tw(LEVEL_HINT_KEY[form.agent].write) }}</span>
          </span>
        </label>
        <label class="ws-run__choice">
          <input v-model="form.level" type="radio" :name="`${id}-level`" value="read" />
          <span>
            <span class="ws-run__choice-main">{{ tw("run.levelRead") }}</span>
            <span class="ws-run__note">{{ tw(LEVEL_HINT_KEY[form.agent].read) }}</span>
          </span>
        </label>
        <p v-if="preset?.source === 'repository'" class="ws-run__note">{{ tw("action.suggestedLevel") }}</p>
      </fieldset>

      <div class="ws-run__limits">
        <div class="ws-run__field">
          <label class="ws-run__label" :for="`${id}-turns`">{{ caps.limitWord === "steps" ? tw("run.steps") : tw("run.turns") }}</label>
          <input
            :id="`${id}-turns`"
            v-model="form.maxTurns"
            type="number"
            class="ws-run__input ws-run__num"
            :min="TURNS_MIN"
            :max="TURNS_MAX"
            step="1"
          />
          <p v-if="caps.limitWord === 'steps'" class="ws-run__note">{{ tw("run.stepsHint") }}</p>
        </div>
        <div v-if="subscription" class="ws-run__field ws-run__field--wide">
          <p v-if="subscriptionKey" class="ws-run__note">{{ tw(subscriptionKey) }}</p>
          <label class="ws-run__check">
            <input v-model="form.useBudget" type="checkbox" />
            <span>{{ tw("run.setDollarLimit") }}</span>
          </label>
        </div>
      </div>
      <p v-if="noCommit" class="ws-run__note ws-run__guard">{{ tw(form.agent === "vibe" ? "guard.runNoCommitVibe" : "guard.runNoCommit") }}</p>
      <p v-if="hasLists" class="ws-run__note ws-run__guard-lists">{{ form.agent === "claude" ? tw("guard.runLists") : tw("guard.runListsNotHeld", agentName) }}</p>
      <p v-if="noDollarKey" class="ws-run__note">{{ tw(noDollarKey) }}</p>
      <p v-if="loginLine" class="ws-run__note">{{ loginLine }}</p>
      <div v-if="caps.dollar && (!subscription || form.useBudget)" class="ws-run__field">
        <label class="ws-run__label" :for="`${id}-budget`">{{ tw("run.budget") }}</label>
        <input
          :id="`${id}-budget`"
          v-model="form.maxBudgetUsd"
          type="number"
          class="ws-run__input ws-run__num"
          :min="BUDGET_MIN"
          :max="BUDGET_MAX"
          step="0.01"
        />
      </div>

      <!-- Checking the agent is a wait, not a refusal: muted and polite, not red and alerting. -->
      <p v-if="shown === 'checking'" class="ws-run__refusal ws-run__refusal--checking" role="status">{{ refusalText(shown) }}</p>
      <p v-else-if="shown" class="ws-run__refusal" role="alert">{{ refusalText(shown) }}</p>
    </div>
    <template #footer>
      <template v-if="confirming">
        <p class="ws-run__confirm" role="alert">{{ tw("action.confirmWrite") }}</p>
        <button ref="backButton" type="button" class="bm-btn bm-btn--ghost" @click="confirming = false">{{ tw("action.back") }}</button>
        <button type="button" class="bm-btn bm-btn--primary" :disabled="refusal !== null" @click="confirmStart($event)">
          {{ tw("action.confirmWriteStart") }}
        </button>
      </template>
      <template v-else>
        <button type="button" class="bm-btn bm-btn--ghost" @click="emit('cancel')">{{ t("common.cancel") }}</button>
        <button type="button" class="bm-btn bm-btn--primary" :disabled="refusal !== null" @click="submit">
          {{ tw("run.start") }}
        </button>
      </template>
    </template>
  </BaseModal>
</template>

<style scoped>
.ws-run {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.ws-run__label {
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  color: var(--color-text);
  padding: 0;
}
.ws-run__input {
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
.ws-run__input:focus {
  outline: none;
  border-color: var(--color-accent);
}
.ws-run__prompt {
  resize: vertical;
  min-height: 96px;
  line-height: 1.5;
}
.ws-run__num {
  width: 110px;
  font-family: var(--font-mono);
}
.ws-run__note {
  display: block;
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--ws-text-muted);
  line-height: 1.5;
}
.ws-run__fieldset {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  border: none;
}
.ws-run__choice {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  font-size: var(--font-size-md);
  color: var(--ws-text);
}
.ws-run__choice input {
  margin-top: 3px;
}
.ws-run__choice-main {
  display: block;
}
.ws-run__limits {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
}
.ws-run__field {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.ws-run__field--wide {
  flex: 1;
  min-width: 0;
}
.ws-run__check {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-sm);
  color: var(--ws-text);
}
.ws-run__refusal {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-danger);
  line-height: 1.5;
}
/*
 * The write confirmation sits in BaseModal's footer, beside Back and "Start and
 * allow changes". At the md width only ~180px are left beside them, so the
 * sentence takes at least 16rem: when that does not fit, the footer (which
 * wraps only while it holds the sentence) puts it on its own row above the
 * buttons, at full width. The buttons are not restyled here.
 */
:global(.base-modal__footer:has(> .ws-run__confirm)) {
  flex-wrap: wrap;
}
.ws-run__confirm {
  flex: 1 1 16rem;
  min-width: 0;
  margin: 0;
  font-size: var(--font-size-sm);
  line-height: 1.5;
  color: var(--ws-text);
}
.ws-run__refusal--checking {
  color: var(--ws-text-muted);
}
</style>
