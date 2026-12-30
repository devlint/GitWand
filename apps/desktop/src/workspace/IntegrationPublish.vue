<script setup lang="ts">
/**
 * IntegrationPublish — step 2 of the Integration mode: where the branch stands
 * against its remote (Push), the branch's PR (Ready for review for a draft), and
 * the form that opens one when none is open, or asks the task's agent to open
 * it. Props in, events out: the mode runs the actions and re-reads the state,
 * whoever acted.
 */
import { computed, h, ref, watch } from "vue";
import { canPush as pushCanPush, type PushStanding } from "./pushStanding";
import type { PrStanding } from "./usePrStanding";
import { formAvailability, type PrFormState } from "./prDraft";
import { refusalSentence, type Refusal } from "./integrationRefusal";
import type { FormPatch } from "./useIntegrationFlow";
import type { IdentityFact } from "./useIdentityFact";
import "./integrationSteps.css";
import { prChipTone, type StepState } from "./integrationChrome";
import type { TaskTarget } from "../utils/backend-task-changes";
import { tw, twCount } from "../utils/workspaceStrings";

const props = withDefaults(defineProps<{
  /** Null until the state is read. */
  push: PushStanding | null;
  /** Uncommitted changes: noted (they are not pushed), never a refusal. */
  dirty: boolean;
  pr: PrStanding;
  target: TaskTarget | null;
  /** The target's branch name (the PR's base); null when the target is not a branch. */
  base: string | null;
  /** The task's form (kept per task by the mode); edits go back through `update:form`. */
  form: Readonly<PrFormState>;
  busy: string | null;
  error: string;
  /** A stopped action's sentence that is no error ("nothing to push"). */
  notice: string;
  /** Why the push is refused (agent, operation, detached HEAD). */
  refusal: Refusal | null;
  aiAvailable: boolean;
  generating: boolean;
  /** The PR's base is not the task's target: a warning under the PR line, Merge stays. */
  mismatch: { prBase: string; target: string } | null;
  /** The send service is provided (v4 workspace): `reason` disables Ask the agent; null: no button. */
  agent?: { reason: string | null } | null;
  /** Commits not pushed yet that are not by the project's identity. */
  identity?: IdentityFact | null;
  identityError?: string;
  /** The last ask's failure line ("" when none). */
  agentError?: string;
  /** The step's state on the rail (IntegrationMode's `stepStates`); open when mounted alone. */
  step?: StepState;
}>(), { step: "open" });

const emit = defineEmits<{
  push: [anyway: boolean];
  create: [];
  ready: [];
  generate: [];
  /** Make the task's commits again by the project's identity. */
  "rewrite-committer": [];
  /** Write the project's identity in the repository's git config. */
  "use-identity": [];
  "show-files": [];
  open: [url: string];
  /** The user typed in the form or ticked Draft. */
  "update:form": [patch: FormPatch];
  /** Paste an instruction to open the PR into the task's agent. */
  "ask-pr": [];
}>();

/** The step's lead actions are primary only while it is the current step; otherwise secondary (never hidden). */
const lead = computed(() => (props.step === "current" ? "ws-btn--primary" : "ws-btn--secondary"));

const pushLine = computed(() => {
  const p = props.push;
  if (!p) return "";
  switch (p.kind) {
    case "behind":
      return twCount(p.behind, "integration.pushBehindOne", "integration.pushBehindOther");
    case "unchecked":
      return tw("freshness.state.failed");
    case "unpublished":
      return tw("integration.pushUnpublished");
    case "untracked":
      return tw("integration.pushUntracked");
    case "ahead":
      return twCount(p.ahead, "integration.pushAheadOne", "integration.pushAheadOther");
    case "up-to-date":
      return tw("integration.pushUpToDate");
    case "diverged":
      return tw("integration.pushDiverged", p.ahead, p.behind);
  }
  return "";
});
/** Behind / diverged / unchecked: a sentence, no button. Up to date: nothing to push. */
const canPush = computed(() => pushCanPush(props.push));
/** A draft with commits to push shows both Push and Ready for review: Push leads (one primary per surface). */
const readyLead = computed(() => (canPush.value ? "ws-btn--secondary" : lead.value));
const pushWarns = computed(() => props.push?.kind === "behind" || props.push?.kind === "diverged" || props.push?.kind === "unchecked");

const refusalLine = computed(() => refusalSentence(props.refusal, "integration.pushAgentWorking"));

/** The form, or why not, under the PR line: the rule the mode's prefill follows too. */
const offer = computed(() => formAvailability({ pr: props.pr, push: props.push, hasTarget: props.target !== null, base: props.base }));
/** Ask the agent where the form is offered, or where a plain push comes first (never behind / diverged). */
const canAsk = computed(() => props.agent != null && (offer.value === "form" || (offer.value === "push-first" && canPush.value)));
/** Why the agent cannot be asked (no agent in the task), or null. */
const askReason = computed(() => props.agent?.reason ?? null);
/** One button for both places (the push-first sentence, the form's row); held while the step is busy. */
const AskAgentButton = () =>
  h(
    "button",
    {
      type: "button",
      class: "btn ws-btn--secondary ws-btn--sm",
      disabled: askReason.value !== null || props.busy !== null || props.generating,
      title: askReason.value ?? tw("integration.askAgentPrTitle"),
      onClick: () => emit("ask-pr"),
    },
    tw("integration.askAgentPr"),
  );

const prLine = computed(() => {
  const p = props.pr;
  if (p.kind !== "pr") return "";
  switch (p.state) {
    case "open":
      return tw("integration.prOpen", p.number);
    case "draft":
      return tw("integration.prDraft", p.number);
    case "closed":
      return tw("integration.prClosed", p.number);
    case "merged":
      return tw("integration.prMerged", p.number);
  }
  return "";
});

/** Why the form waits for a push, by what the push would do. */
const pushFirstLine = computed(() => {
  const p = props.push;
  switch (p?.kind) {
    case "unpublished":
      return tw("integration.pushFirst");
    case "ahead":
      return tw("integration.pushCommitsFirst");
    case "untracked":
      // On the remote at this commit: the push only sets the upstream.
      return p.ahead > 0 ? tw("integration.pushCommitsFirst") : tw("integration.pushTrackFirst");
    default:
      return "";
  }
});

const valueOf = (e: Event) => (e.target as HTMLInputElement | HTMLTextAreaElement).value;

// ── Focus: a button that had the focus may leave once its action is over (Push
// when the branch is pushed, the form once the PR is open): the focus then goes
// to the step's status line rather than to the document.
const statusEl = ref<HTMLElement | null>(null);
let focusOwner: EventTarget | null = null;
function noteFocus(e: Event) {
  focusOwner = document.activeElement === e.currentTarget ? e.currentTarget : null;
}
watch(
  () => [props.busy, props.push, props.pr, props.identity],
  () => {
    if (!focusOwner || props.busy) return;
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
    aria-labelledby="im-step2"
  >
    <div class="im__rail" aria-hidden="true">
      <span class="im__dot"><svg v-if="step === 'done'" class="im__dot-check" width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7.5l2.5 2.5L11 4.5" /></svg><template v-else>2</template></span>
      <span class="im__rail-line" />
    </div>
    <div class="im__card">
      <div class="im__step-head">
        <h2 id="im-step2" class="im__title">{{ tw("integration.step2") }}<span v-if="step === 'done'" class="im__sr">{{ tw("integration.stepDone") }}</span></h2>
        <span v-if="push && !pushWarns" class="im__value">{{ pushLine }}</span>
      </div>
      <div class="im__step-body">
        <div ref="statusEl" class="im__status im__status--publish" tabindex="-1">
          <p v-if="pushWarns" class="im__line">{{ pushLine }}</p>
          <p v-if="refusalLine" class="im__line" role="status">
            {{ refusalLine }}
            <button
              v-if="refusal?.kind === 'agent-unknown'"
              type="button"
              class="btn ws-btn--secondary ws-btn--sm"
              :disabled="busy !== null"
              @click="(e: MouseEvent) => { noteFocus(e); emit('push', true); }"
            >{{ tw("integration.pushAnyway") }}</button>
          </p>
          <p v-if="notice" class="im__line im__muted" role="status">{{ notice }}</p>
          <p v-if="error" class="im__line im__alert" role="alert">{{ error }}</p>
        </div>
        <p v-if="dirty && push" class="im__line im__muted">
          {{ tw("integration.dirtyNotPushed") }}
          <button type="button" class="btn ws-btn--link ws-btn--sm" @click="emit('show-files')">{{ tw("integration.openFiles") }}</button>
        </p>
        <template v-if="identity">
          <p class="im__line im__warn">{{ identity.line }}</p>
          <p v-if="identity.rewrite || identity.use" class="im__line">
            <button
              v-if="identity.rewrite"
              type="button"
              class="btn ws-btn--secondary ws-btn--sm"
              :disabled="busy !== null"
              @click="(e: MouseEvent) => { noteFocus(e); emit('rewrite-committer'); }"
            >{{ tw("integration.identityRewrite", identity.name) }}</button>
            <button
              v-if="identity.use"
              type="button"
              class="btn ws-btn--secondary ws-btn--sm"
              :disabled="busy !== null"
              @click="(e: MouseEvent) => { noteFocus(e); emit('use-identity'); }"
            >{{ tw("integration.identityUse") }}</button>
          </p>
        </template>
        <p v-if="identityError" class="im__line im__alert" role="alert">{{ identityError }}</p>
        <div v-if="canPush">
          <button
            type="button"
            class="btn"
            :class="[lead, 'ws-btn--sm']"
            :disabled="busy !== null"
            @click="(e: MouseEvent) => { noteFocus(e); emit('push', false); }"
          >{{ busy === "push" ? tw("integration.pushing") : tw("integration.push") }}</button>
        </div>

        <!-- The branch's PR -->
        <p v-if="pr.kind === 'loading'" class="im__line im__muted">{{ tw("integration.loading") }}</p>
        <p v-else-if="pr.kind === 'unavailable'" class="im__line im__muted">{{ tw("integration.noPrInfo") }}</p>
        <template v-else-if="pr.kind === 'none'">
          <p class="im__line im__muted">{{ tw("integration.noPr") }}</p>
          <p v-if="pr.previous" class="im__line im__muted">
            {{ pr.previous.state === "merged" ? tw("integration.prevMerged", pr.previous.number) : tw("integration.prevClosed", pr.previous.number) }}
            <button type="button" class="im__link" :aria-label="tw('integration.openOnForge')" :title="tw('integration.openOnForge')" @click="emit('open', pr.previous.url)">↗</button>
          </p>
        </template>
        <p v-else class="im__line">
          <span class="im__chip" :data-tone="prChipTone(pr.state)">{{ prLine }}<button type="button" class="im__link im__chip-link" :aria-label="tw('integration.openOnForge')" :title="tw('integration.openOnForge')" @click="emit('open', pr.url)">↗</button></span>
          <button
            v-if="pr.state === 'draft'"
            type="button"
            class="btn"
            :class="[readyLead, 'ws-btn--sm']"
            :disabled="busy !== null"
            @click="(e: MouseEvent) => { noteFocus(e); emit('ready'); }"
          >{{ busy === "ready" ? tw("integration.readying") : tw("integration.ready") }}</button>
        </p>
        <p
          v-if="mismatch && pr.kind === 'pr' && (pr.state === 'open' || pr.state === 'draft')"
          class="im__line im__warn"
        >{{ tw("integration.baseMismatch", mismatch.prBase, mismatch.target) }}</p>

        <!-- The form: no open PR, the branch published with nothing unpushed, a branch target -->
        <!-- What the push would do; behind / diverged: the push line already says to update or pull. -->
        <p v-if="offer === 'push-first' && pushFirstLine" class="im__line im__muted">
          {{ pushFirstLine }}
          <AskAgentButton v-if="canAsk" />
        </p>
        <p v-else-if="offer === 'not-branch'" class="im__line im__muted">{{ tw("integration.targetNotBranch") }}</p>
        <form v-else-if="offer === 'form'" class="im__form" @submit.prevent="emit('create')">
          <label class="im__field">
            <span class="im__label">{{ tw("integration.formTitle") }}</span>
            <input
              type="text"
              class="im__input"
              :value="form.title"
              :disabled="busy === 'create' || generating"
              @input="(e: Event) => emit('update:form', { title: valueOf(e) })"
            />
          </label>
          <label class="im__field">
            <span class="im__label">{{ tw("integration.formBody") }}</span>
            <textarea
              class="im__input im__textarea"
              rows="6"
              :value="form.body"
              :disabled="busy === 'create' || generating"
              @input="(e: Event) => emit('update:form', { body: valueOf(e) })"
            />
          </label>
          <div class="im__line">
            <label class="im__check">
              <input
                type="checkbox"
                :checked="form.draft"
                :disabled="busy === 'create'"
                @change="(e: Event) => emit('update:form', { draft: (e.target as HTMLInputElement).checked })"
              />
              {{ tw("integration.formDraft") }}
            </label>
            <span class="im__muted im__base">{{ tw("integration.formBase", base!) }}</span>
          </div>
          <div class="im__line">
            <button
              v-if="aiAvailable"
              type="button"
              class="btn ws-btn--secondary ws-btn--sm"
              :disabled="generating || busy !== null"
              @click="emit('generate')"
            >{{ generating ? tw("integration.generating") : tw("integration.generate") }}</button>
            <button
              type="submit"
              class="btn"
              :class="[lead, 'ws-btn--sm']"
              :disabled="busy !== null || generating || !form.title.trim()"
              @click="noteFocus"
            >{{ busy === "create" ? tw("integration.creating") : tw("integration.openPr") }}</button>
            <AskAgentButton v-if="canAsk" />
          </div>
        </form>
        <p v-if="agentError" class="im__line im__alert" role="alert">{{ agentError }}</p>
      </div>
    </div>
  </section>
</template>

<style scoped>
/* The step's shared rules (im__step, im__line, im__link, im__chip…) and the modifiers that combine with
   them (im__warn, im__status--publish:empty, im__base) are in integrationSteps.css, which outranks scoped rules. */
.im__form { display: flex; flex-direction: column; gap: var(--space-2); max-width: 640px; }
.im__field { display: flex; flex-direction: column; gap: var(--space-1); font-size: var(--font-size-sm); }
.im__label { color: var(--ws-text-muted); }
.im__input { font: inherit; font-size: var(--font-size-sm); padding: 6px 10px; color: var(--ws-text); background: var(--ws-field-bg); border: 1px solid var(--ws-field-border); border-radius: var(--ws-radius-sm); }
.im__input:focus-visible { outline: 2px solid var(--ws-accent); outline-offset: 0; }
.im__textarea { resize: vertical; font-family: var(--font-mono); }
.im__check { display: inline-flex; align-items: center; gap: var(--space-1); }
.im__check input { accent-color: var(--ws-accent); }
/* Its margin and font are in integrationSteps.css, after .im__muted. */
.im__base { color: var(--ws-text-muted); }
</style>
