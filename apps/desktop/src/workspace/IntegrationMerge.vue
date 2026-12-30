<script setup lang="ts">
/**
 * IntegrationMerge — step 3 of the Integration mode: the PR's CI, then Merge
 * with its method, or the sentence that says why it cannot be merged; once
 * merged, Archive the task. Props in, events out: the mode asks for the
 * confirmation and runs the merge, and sends a failing CI to the task's agent.
 */
import { computed, ref, watch } from "vue";
import type { CiRollup, PrStanding } from "./usePrStanding";
import { mergeBlockSentence, type MergeBlock } from "./mergeBlock";
import type { MergeMethod } from "./useIntegrationActions";
import { refusalSentence, type Refusal } from "./integrationRefusal";
import { tw, twCount } from "../utils/workspaceStrings";
import "./integrationSteps.css";
import { step3LaterKey, type StepState } from "./integrationChrome";

const props = withDefaults(defineProps<{
  pr: PrStanding;
  /** The first reason the open PR cannot be merged, or null. */
  block: MergeBlock | null;
  method: MergeMethod;
  busy: string | null;
  error: string;
  /** Why the merge is refused (agent, operation, detached HEAD). */
  refusal: Refusal | null;
  /** The PR is being read again after Retry. */
  retrying: boolean;
  /** The send service is provided (v4 workspace): `reason` disables Send to agent; null: no button. */
  agent?: { reason: string | null } | null;
  /** The Action service is provided: `reason` disables Fix the CI, `pending` while its launch is open; null: no button. */
  actionRun?: { reason: string | null; pending?: boolean } | null;
  /** The last CI send's failure line ("" when none). */
  agentError?: string;
  /** The step's state on the rail (IntegrationMode's `stepStates`); open when mounted alone. */
  step?: StepState;
}>(), { step: "open" });

const emit = defineEmits<{
  merge: [];
  "merge-anyway": [];
  "update:method": [method: MergeMethod];
  archive: [];
  open: [url: string];
  /** Read the PR again (its checks could not be read). */
  retry: [];
  /** Paste the failing checks into the task's agent. */
  "send-ci": [];
  /** Run the Fix the CI Action in the background. */
  "fix-ci-run": [];
}>();

const METHODS: readonly MergeMethod[] = ["merge", "squash", "rebase"];

function ciLine(ci: CiRollup): string {
  const passing = (n: number) => (n > 0 ? twCount(n, "integration.ciPassingOne", "integration.ciPassingOther") : "");
  switch (ci.kind) {
    case "none":
      return tw("integration.ciNone");
    case "failing":
      return [twCount(ci.failing, "integration.ciFailingOne", "integration.ciFailingOther"), passing(ci.passing)].filter(Boolean).join(tw("integration.sepDot"));
    case "running":
      return [twCount(ci.running, "integration.ciRunningOne", "integration.ciRunningOther"), passing(ci.passing)].filter(Boolean).join(tw("integration.sepDot"));
    case "passing":
      return passing(ci.passing) || tw("integration.ciNone");
  }
}

const open = computed(() => (props.pr.kind === "pr" && props.pr.state === "open" ? props.pr : null));

const blockLine = computed(() => (props.block ? mergeBlockSentence(props.block, open.value?.base ?? "") : ""));

const refusalLine = computed(() => refusalSentence(props.refusal, "integration.mergeAgentWorking"));

/** Merge and Archive are primary only while this is the current step; otherwise secondary (never hidden). */
const lead = computed(() => (props.step === "current" ? "ws-btn--primary" : "ws-btn--secondary"));

/** Why the step is not available yet: asked only when it is "later" (never while the PR loads). */
const laterKey = computed(() => (props.step === "later" ? step3LaterKey(props.pr) : null));

function onMethod(e: Event) {
  emit("update:method", (e.target as HTMLSelectElement).value as MergeMethod);
}

// ── Focus: Merge leaves once the PR is merged (Archive takes its place) or
// blocked: the focus then goes to the step's status line.
const statusEl = ref<HTMLElement | null>(null);
let focusOwner: EventTarget | null = null;
function noteFocus(e: Event) {
  focusOwner = document.activeElement === e.currentTarget ? e.currentTarget : null;
}
watch(
  () => [props.busy, props.retrying, props.pr, props.block],
  () => {
    if (!focusOwner || props.busy || props.retrying) return;
    const el = document.activeElement;
    if (!el || el === document.body || !el.isConnected) statusEl.value?.focus();
    focusOwner = null;
  },
  { flush: "post" },
);
</script>

<template>
  <section
    class="im__step"
    :data-state="step"
    :aria-current="step === 'current' ? 'step' : undefined"
    aria-labelledby="im-step3"
  >
    <div class="im__rail" aria-hidden="true">
      <span class="im__dot"><svg v-if="step === 'done'" class="im__dot-check" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5l2.5 2.5L11 4.5" /></svg><template v-else>3</template></span>
    </div>
    <div class="im__card">
      <div class="im__step-head">
        <h2 id="im-step3" class="im__title">{{ tw("integration.step3") }}<span v-if="step === 'done'" class="im__sr">{{ tw("integration.stepDone") }}</span></h2>
        <span class="im__value">
          <template v-if="pr.kind === 'pr' && pr.ci">
            <span :class="{ im__fail: pr.ci.kind === 'failing' }">{{ ciLine(pr.ci) }}</span>
            <button type="button" class="im__link" :aria-label="tw('integration.openChecks')" :title="tw('integration.openChecks')" @click="emit('open', `${pr.url}/checks`)">↗</button>
            <button
              v-if="agent && pr.ci.kind === 'failing'"
              type="button"
              class="btn ws-btn--secondary ws-btn--sm"
              :disabled="agent.reason !== null"
              :title="agent.reason ?? tw('integration.ciSendTitle')"
              @click="emit('send-ci')"
            >{{ tw("integration.ciSend") }}</button>
            <button
              v-if="actionRun && pr.ci.kind === 'failing'"
              type="button"
              class="btn ws-btn--secondary ws-btn--sm"
              :disabled="actionRun.reason !== null || actionRun.pending === true"
              :title="actionRun.reason ?? tw('action.builtin.fixCiDescription')"
              @click="emit('fix-ci-run')"
            >{{ tw("action.fixCiButton") }}</button>
          </template>
          <!-- The checks read failed with no answer for this head: say so, with the link (it needs only the PR). -->
          <template v-else-if="pr.kind === 'pr' && pr.ciUnreadable">
            <span>{{ tw("integration.ciUnreadable") }}</span>
            <button type="button" class="im__link" :aria-label="tw('integration.openChecks')" :title="tw('integration.openChecks')" @click="emit('open', `${pr.url}/checks`)">↗</button>
          </template>
          <template v-else-if="pr.kind === 'pr' || pr.kind === 'loading'">{{ tw("integration.loading") }}</template>
          <!-- No PR (or no PR information): no checks to speak of. -->
        </span>
      </div>
      <div class="im__step-body">
        <p v-if="laterKey" class="im__line im__muted im__later">{{ tw(laterKey) }}</p>
        <div ref="statusEl" class="im__status" tabindex="-1">
          <p v-if="agentError" class="im__line im__alert" role="alert">{{ agentError }}</p>
          <p v-if="error" class="im__line im__alert" role="alert">{{ error }}</p>
          <template v-if="pr.kind === 'pr' && pr.state === 'merged'">
            <p class="im__line">
              {{ tw("integration.mergedInto", pr.base) }}
              <button type="button" class="im__link" :aria-label="tw('integration.openOnForge')" :title="tw('integration.openOnForge')" @click="emit('open', pr.url)">↗</button>
            </p>
            <div>
              <button type="button" class="btn" :class="[lead, 'ws-btn--sm']" @click="emit('archive')">{{ tw("integration.archive") }}</button>
            </div>
          </template>
          <p v-else-if="pr.kind === 'pr' && pr.state === 'draft'" class="im__line im__muted">{{ tw("integration.draftNoMerge") }}</p>
          <template v-else-if="open">
            <p v-if="refusalLine" class="im__line" role="status">
              {{ refusalLine }}
              <button
                v-if="refusal?.kind === 'agent-unknown'"
                type="button"
                class="btn ws-btn--secondary ws-btn--sm"
                :disabled="busy !== null"
                @click="(e: MouseEvent) => { noteFocus(e); emit('merge-anyway'); }"
              >{{ tw("integration.mergeAnyway") }}</button>
            </p>
            <p v-if="blockLine" class="im__line im__muted">
              {{ blockLine }}
              <button
                v-if="block?.kind === 'github-blocked'"
                type="button"
                class="im__link"
                :aria-label="tw('integration.openOnForge')"
                :title="tw('integration.openOnForge')"
                @click="emit('open', open.url)"
              >↗</button>
              <button
                v-if="block?.kind === 'github-unstable'"
                type="button"
                class="im__link"
                :aria-label="tw('integration.openChecks')"
                :title="tw('integration.openChecks')"
                @click="emit('open', `${open.url}/checks`)"
              >↗</button>
              <!-- aria-disabled, not disabled, while reading: a disabled button drops the focus to the
                   page, and a failed retry brings the button back with the focus on it. -->
              <button
                v-if="block?.kind === 'ci-unreadable'"
                type="button"
                class="btn ws-btn--secondary ws-btn--sm"
                :class="{ 'btn--disabled': retrying }"
                :aria-disabled="retrying ? 'true' : undefined"
                @click="(e: MouseEvent) => { if (retrying) return; noteFocus(e); emit('retry'); }"
              >{{ retrying ? tw("integration.retrying") : tw("integration.retry") }}</button>
            </p>
            <div v-else class="im__line">
              <select class="im__select" :value="method" :aria-label="tw('integration.mergeMethod')" :disabled="busy !== null" @change="onMethod">
                <option v-for="m in METHODS" :key="m" :value="m">{{ tw(`integration.method.${m}`) }}</option>
              </select>
              <button
                type="button"
                class="btn"
                :class="[lead, 'ws-btn--sm']"
                :disabled="busy !== null"
                @click="(e: MouseEvent) => { noteFocus(e); emit('merge'); }"
              >{{ busy === "merge" ? tw("integration.merging") : tw("integration.merge") }}</button>
            </div>
          </template>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
/* The step's shared rules (im__step, im__line, im__link, im__fail…) are in integrationSteps.css. */
.im__select { font: inherit; font-size: var(--font-size-sm); padding: 6px 10px; color: var(--ws-text); background: var(--ws-field-bg); border: 1px solid var(--ws-field-border); border-radius: var(--ws-radius-sm); }
.im__select:focus-visible { outline: 2px solid var(--ws-accent); outline-offset: 0; }
</style>
