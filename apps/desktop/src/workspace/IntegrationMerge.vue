<script setup lang="ts">
/**
 * IntegrationMerge — step 3 of the Integration mode: the PR's CI, then Merge
 * with its method, or the sentence that says why it cannot be merged; once
 * merged, Archive the task. Props in, events out: the mode asks for the
 * confirmation and runs the merge.
 */
import { computed, ref, watch } from "vue";
import type { CiRollup, PrStanding } from "./usePrStanding";
import type { MergeBlock } from "./mergeBlock";
import type { MergeMethod } from "./useIntegrationActions";
import type { Refusal } from "./integrationRefusal";
import { tw, twCount } from "../utils/workspaceStrings";

const props = defineProps<{
  pr: PrStanding;
  /** The first reason the open PR cannot be merged, or null. */
  block: MergeBlock | null;
  /** The PR's base is not the task's target: a warning, Merge stays. */
  mismatch: { prBase: string; target: string } | null;
  method: MergeMethod;
  busy: string | null;
  error: string;
  /** Why the merge is refused (agent, operation, detached HEAD). */
  refusal: Refusal | null;
}>();

const emit = defineEmits<{
  merge: [];
  "merge-anyway": [];
  "update:method": [method: MergeMethod];
  archive: [];
  open: [url: string];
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

const blockLine = computed(() => {
  const b = props.block;
  const base = open.value?.base ?? "";
  if (!b) return "";
  switch (b.kind) {
    case "unpushed":
      return tw("integration.block.unpushed");
    case "ci-failing":
      return tw("integration.block.ciFailing");
    case "ci-running":
      return tw("integration.block.ciRunning");
    case "conflicts":
      return tw("integration.block.conflicts", base);
    case "github-blocked":
      return tw("integration.block.githubBlocked");
    case "behind-base":
      return tw("integration.block.behindBase", base);
    case "no-permission":
      return tw("integration.block.noPermission");
    case "unknown":
      return tw("integration.block.unknown");
  }
  return "";
});

const refusalLine = computed(() => {
  const r = props.refusal;
  if (!r) return "";
  switch (r.kind) {
    case "agent-working":
    case "agent-unknown":
      return tw("integration.mergeAgentWorking");
    case "detached":
      return tw("integration.detached");
    case "operation":
      return tw("integration.otherOp", tw(`integration.op.${r.op}`));
    default:
      return "";
  }
});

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
  () => [props.busy, props.pr, props.block],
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
  <section class="im__step" aria-labelledby="im-step3">
    <div class="im__step-head">
      <span class="im__num" aria-hidden="true">3</span>
      <h2 id="im-step3" class="im__title">{{ tw("integration.step3") }}</h2>
      <span class="im__value">
        <template v-if="pr.kind === 'pr' && pr.ci">
          <span :class="{ im__fail: pr.ci.kind === 'failing' }">{{ ciLine(pr.ci) }}</span>
          <button type="button" class="im__link" :aria-label="tw('integration.openChecks')" :title="tw('integration.openChecks')" @click="emit('open', `${pr.url}/checks`)">↗</button>
        </template>
        <template v-else-if="pr.kind === 'pr' || pr.kind === 'loading'">{{ tw("integration.loading") }}</template>
        <template v-else>{{ tw("integration.ciNone") }}</template>
      </span>
    </div>
    <div class="im__step-body">
      <div ref="statusEl" class="im__status" tabindex="-1">
        <p v-if="error" class="im__line im__alert" role="alert">{{ error }}</p>
        <template v-if="pr.kind === 'pr' && pr.state === 'merged'">
          <p class="im__line">
            {{ tw("integration.mergedInto", pr.base) }}
            <button type="button" class="im__link" :aria-label="tw('integration.openOnForge')" :title="tw('integration.openOnForge')" @click="emit('open', pr.url)">↗</button>
          </p>
          <div>
            <button type="button" class="btn btn--primary btn--sm" @click="emit('archive')">{{ tw("integration.archive") }}</button>
          </div>
        </template>
        <p v-else-if="pr.kind === 'pr' && pr.state === 'draft'" class="im__line im__muted">{{ tw("integration.draftNoMerge") }}</p>
        <template v-else-if="open">
          <p v-if="mismatch" class="im__line im__warn">{{ tw("integration.baseMismatch", mismatch.prBase, mismatch.target) }}</p>
          <p v-if="refusalLine" class="im__line" role="status">
            {{ refusalLine }}
            <button
              v-if="refusal?.kind === 'agent-unknown'"
              type="button"
              class="btn btn--ghost btn--sm"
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
          </p>
          <div v-else class="im__line">
            <select class="im__select" :value="method" :aria-label="tw('integration.mergeMethod')" :disabled="busy !== null" @change="onMethod">
              <option v-for="m in METHODS" :key="m" :value="m">{{ tw(`integration.method.${m}`) }}</option>
            </select>
            <button
              type="button"
              class="btn btn--primary btn--sm"
              :disabled="busy !== null"
              @click="(e: MouseEvent) => { noteFocus(e); emit('merge'); }"
            >{{ busy === "merge" ? tw("integration.merging") : tw("integration.merge") }}</button>
          </div>
        </template>
      </div>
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
.im__status:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
.im__line { margin: 0; font-size: 12px; color: var(--color-text); display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.im__muted { color: var(--color-text-muted); }
.im__warn { color: var(--color-warning, var(--color-text)); }
.im__alert { color: var(--color-danger); }
.im__fail { color: var(--color-danger); }
.im__link { padding: 0 var(--space-1); background: transparent; color: var(--color-accent); border-radius: var(--radius-sm); }
.im__link:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 1px; }
.im__select { font: inherit; font-size: 12px; padding: var(--space-1) var(--space-2); color: var(--color-text); background: var(--color-bg-secondary, var(--color-bg)); border: 1px solid var(--color-border); border-radius: var(--radius-sm); }
.im__select:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 0; }
</style>
