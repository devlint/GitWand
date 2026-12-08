<script setup lang="ts">
/**
 * IntegrationPublish — step 2 of the Integration mode: where the branch stands
 * against its remote (Push), the branch's PR (Ready for review for a draft), and
 * the form that opens one when none is open. Props in, events out: the mode
 * runs the actions and re-reads the state, whoever acted.
 */
import { computed, ref, watch } from "vue";
import type { PushStanding } from "./pushStanding";
import type { PrStanding } from "./usePrStanding";
import type { PrFormState } from "./prDraft";
import type { Refusal } from "./integrationRefusal";
import type { TaskTarget } from "../utils/backend-task-changes";
import { tw, twCount } from "../utils/workspaceStrings";

const props = defineProps<{
  /** Null until the state is read. */
  push: PushStanding | null;
  /** Uncommitted changes: noted (they are not pushed), never a refusal. */
  dirty: boolean;
  pr: PrStanding;
  target: TaskTarget | null;
  /** The target's branch name (the PR's base); null when the target is not a branch. */
  base: string | null;
  /** The task's form: edited in place, it is kept per task by the mode. */
  form: PrFormState;
  busy: string | null;
  error: string;
  /** A stopped action's sentence that is no error ("nothing to push"). */
  notice: string;
  /** Why the push is refused (agent, operation, detached HEAD). */
  refusal: Refusal | null;
  aiAvailable: boolean;
  generating: boolean;
}>();

const emit = defineEmits<{
  push: [anyway: boolean];
  create: [];
  ready: [];
  generate: [];
  "show-files": [];
  open: [url: string];
}>();

const pushLine = computed(() => {
  const p = props.push;
  if (!p) return "";
  switch (p.kind) {
    case "unpublished":
      return tw("integration.pushUnpublished");
    case "untracked":
      return tw("integration.pushUntracked");
    case "ahead":
      return twCount(p.ahead, "integration.pushAheadOne", "integration.pushAheadOther");
    case "up-to-date":
      return tw("integration.pushUpToDate");
    case "behind":
      return tw("integration.pushBehind", p.behind);
    case "diverged":
      return tw("integration.pushDiverged", p.ahead, p.behind);
  }
  return "";
});
/** Behind / diverged: a sentence, no button. Up to date: nothing to push. */
const canPush = computed(() => props.push?.kind === "unpublished" || props.push?.kind === "untracked" || props.push?.kind === "ahead");
const pushWarns = computed(() => props.push?.kind === "behind" || props.push?.kind === "diverged");

const refusalLine = computed(() => {
  const r = props.refusal;
  if (!r) return "";
  switch (r.kind) {
    case "agent-working":
    case "agent-unknown":
      return tw("integration.pushAgentWorking");
    case "detached":
      return tw("integration.detached");
    case "operation":
      return tw("integration.otherOp", tw(`integration.op.${r.op}`));
    default:
      return "";
  }
});

/** No open or draft PR: a new one may be opened (a closed one is named above the form). */
const noOpenPr = computed(() => props.pr.kind === "none" || (props.pr.kind === "pr" && props.pr.state === "closed"));
const formShown = computed(() => noOpenPr.value && props.push?.kind === "up-to-date" && props.target !== null && props.base !== null);
const formBlocked = computed(() => {
  if (!noOpenPr.value || !props.target || !props.push) return "";
  if (props.base === null) return tw("integration.targetNotBranch");
  return props.push.kind === "up-to-date" ? "" : tw("integration.pushFirst");
});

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

function onTitle(e: Event) {
  props.form.title = (e.target as HTMLInputElement).value;
  props.form.edited = true;
}
function onBody(e: Event) {
  props.form.body = (e.target as HTMLTextAreaElement).value;
  props.form.edited = true;
}
function onDraft(e: Event) {
  props.form.draft = (e.target as HTMLInputElement).checked;
}

// ── Focus: a button that had the focus may leave once its action is over (Push
// when the branch is pushed, the form once the PR is open): the focus then goes
// to the step's status line rather than to the document.
const statusEl = ref<HTMLElement | null>(null);
let focusOwner: EventTarget | null = null;
function noteFocus(e: Event) {
  focusOwner = document.activeElement === e.currentTarget ? e.currentTarget : null;
}
watch(
  () => [props.busy, props.push, props.pr],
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
  <section class="im__step" aria-labelledby="im-step2">
    <div class="im__step-head">
      <span class="im__num" aria-hidden="true">2</span>
      <h2 id="im-step2" class="im__title">{{ tw("integration.step2") }}</h2>
      <span v-if="push && !pushWarns" class="im__value">{{ pushLine }}</span>
    </div>
    <div class="im__step-body">
      <div ref="statusEl" class="im__status" tabindex="-1">
        <p v-if="pushWarns" class="im__line">{{ pushLine }}</p>
        <p v-if="refusalLine" class="im__line" role="status">
          {{ refusalLine }}
          <button
            v-if="refusal?.kind === 'agent-unknown'"
            type="button"
            class="btn btn--ghost btn--sm"
            :disabled="busy !== null"
            @click="(e: MouseEvent) => { noteFocus(e); emit('push', true); }"
          >{{ tw("integration.pushAnyway") }}</button>
        </p>
        <p v-if="notice" class="im__line im__muted" role="status">{{ notice }}</p>
        <p v-if="error" class="im__line im__alert" role="alert">{{ error }}</p>
      </div>
      <p v-if="dirty && push" class="im__line im__muted">
        {{ tw("integration.dirtyNotPushed") }}
        <button type="button" class="btn btn--ghost btn--sm" @click="emit('show-files')">{{ tw("integration.openFiles") }}</button>
      </p>
      <div v-if="canPush">
        <button
          type="button"
          class="btn btn--primary btn--sm"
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
        {{ prLine }}
        <button type="button" class="im__link" :aria-label="tw('integration.openOnForge')" :title="tw('integration.openOnForge')" @click="emit('open', pr.url)">↗</button>
        <button
          v-if="pr.state === 'draft'"
          type="button"
          class="btn btn--ghost btn--sm"
          :disabled="busy !== null"
          @click="(e: MouseEvent) => { noteFocus(e); emit('ready'); }"
        >{{ busy === "ready" ? tw("integration.readying") : tw("integration.ready") }}</button>
      </p>

      <!-- The form: no open PR, the branch published with nothing unpushed, a branch target -->
      <p v-if="formBlocked" class="im__line im__muted">{{ formBlocked }}</p>
      <form v-else-if="formShown" class="im__form" @submit.prevent="emit('create')">
        <label class="im__field">
          <span class="im__label">{{ tw("integration.formTitle") }}</span>
          <input type="text" class="im__input" :value="form.title" :disabled="busy === 'create'" @input="onTitle" />
        </label>
        <label class="im__field">
          <span class="im__label">{{ tw("integration.formBody") }}</span>
          <textarea class="im__input im__textarea" rows="6" :value="form.body" :disabled="busy === 'create' || generating" @input="onBody" />
        </label>
        <div class="im__line">
          <label class="im__check">
            <input type="checkbox" :checked="form.draft" :disabled="busy === 'create'" @change="onDraft" />
            {{ tw("integration.formDraft") }}
          </label>
          <span class="im__muted im__base">{{ tw("integration.formBase", base!) }}</span>
        </div>
        <div class="im__line">
          <button
            v-if="aiAvailable"
            type="button"
            class="btn btn--ghost btn--sm"
            :disabled="generating || busy !== null"
            @click="emit('generate')"
          >{{ generating ? tw("integration.generating") : tw("integration.generate") }}</button>
          <button
            type="submit"
            class="btn btn--primary btn--sm"
            :disabled="busy !== null || generating || !form.title.trim()"
            @click="noteFocus"
          >{{ busy === "create" ? tw("integration.creating") : tw("integration.openPr") }}</button>
        </div>
      </form>
    </div>
  </section>
</template>

<style scoped>
.im__step-head { display: flex; align-items: baseline; gap: var(--space-2); }
.im__num { width: 1.5em; flex-shrink: 0; color: var(--color-text-muted); font-variant-numeric: tabular-nums; }
.im__title { margin: 0; font-size: var(--font-size-sm, 13px); font-weight: 600; color: var(--color-text); }
.im__value { margin-left: auto; display: inline-flex; align-items: center; gap: var(--space-1); font-size: 12px; color: var(--color-text-muted); }
.im__step-body { display: flex; flex-direction: column; gap: var(--space-2); padding-left: calc(1.5em + var(--space-2)); }
.im__status { display: flex; flex-direction: column; gap: var(--space-2); }
.im__status:empty { display: none; }
.im__status:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
.im__line { margin: 0; font-size: 12px; color: var(--color-text); display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.im__muted { color: var(--color-text-muted); }
.im__alert { color: var(--color-danger); }
.im__link { padding: 0 var(--space-1); background: transparent; color: var(--color-accent); border-radius: var(--radius-sm); }
.im__link:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 1px; }
.im__form { display: flex; flex-direction: column; gap: var(--space-2); max-width: 640px; }
.im__field { display: flex; flex-direction: column; gap: var(--space-1); font-size: 12px; }
.im__label { color: var(--color-text-muted); }
.im__input { font: inherit; font-size: 12px; padding: var(--space-1) var(--space-2); color: var(--color-text); background: var(--color-bg-secondary, var(--color-bg)); border: 1px solid var(--color-border); border-radius: var(--radius-sm); }
.im__input:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 0; }
.im__textarea { resize: vertical; font-family: var(--font-mono); }
.im__check { display: inline-flex; align-items: center; gap: var(--space-1); }
.im__base { margin-left: auto; font-family: var(--font-mono); }
</style>
