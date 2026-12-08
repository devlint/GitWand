<script setup lang="ts">
/**
 * IntegrationMode — a task's third mode (v4): bring the task up to date with
 * its target, then follow its pull request and CI. One column of three steps:
 *
 * 1. Update from the target: where the task stands (behind / ahead, the merge
 *    predicted), the refusals, the update and its result; during a merge in
 *    progress, the residual view (IntegrationResidual). The state comes from
 *    git (`useIntegrationState`), never from what an update returned.
 * 2. / 3. The branch's PR and its CI, read-only (`usePrStanding`, GitHub only).
 *
 * Mounted like FilesMode (lazy, once its task first shows Integration, then
 * kept): hidden, it reads nothing and polls nothing; shown, everything is read
 * again. Nothing in the main chunk imports it.
 */
import { computed, inject, onBeforeUnmount, ref, shallowRef, toRef, watch } from "vue";
import IntegrationResidual from "./IntegrationResidual.vue";
import type { TreeWatcher } from "../composables/useLazyRepoTree";
import { useGitWand } from "../composables/useGitWand";
import { gitRemoteInfo } from "../utils/backend";
import { ghBranchPr, ghPrChecks, ghPrDetail, openExternalUrl } from "../utils/backend-pr";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";
import { isDetached, isDirty, otherOperation, updateRefusal, type AgentState, type Refusal } from "./integrationRefusal";
import { useGatedWatcher } from "./useGatedWatcher";
import { useIntegrationState } from "./useIntegrationState";
import { createPrStanding, type CiRollup } from "./usePrStanding";
import { backendResidualDeps, createResidual } from "./useResidual";
import { backendTaskUpdateDeps, createTaskUpdate, type UpdateResult } from "./useTaskUpdate";

const props = defineProps<{
  /** The task's worktree (or checkout) path: where git is read and the merge runs. */
  taskPath: string;
  /** The repository the task belongs to: where the forge is asked about the PR. */
  repoPath: string;
  /** The task's branch: the PR's head. */
  branch: string;
  /** Integration mode is the one on screen. While hidden nothing is read or polled. */
  shown: boolean;
  /** The workspace watcher (it follows the task on screen; it may change or arrive after mount). */
  watcher: TreeWatcher | null;
  /** Agents in this task's tabs: working refuses the update, unknown asks first. */
  agentState: AgentState;
}>();

const emit = defineEmits<{
  /** The update is refused on uncommitted changes: show Files mode (its commit section). */
  "show-files": [];
  "open-in-editor": [path: string];
}>();

const taskPath = toRef(props, "taskPath");
const shown = toRef(props, "shown");

// ── The pieces: one conflict session per mounted mode, shared by the update
// (its apply) and the residual (the decisions after it).
const session = useGitWand({ rememberFolders: false, snapshotOnSave: false });
const updater = createTaskUpdate(() => props.taskPath, backendTaskUpdateDeps(session));
// useIntegrationState takes the watcher as it is at call time: this always-open
// pass-through follows the prop (it may arrive after mount, or change). Gating
// on `shown` is the state's own.
const followedWatcher = useGatedWatcher(toRef(props, "watcher"), ref(true));
const state = useIntegrationState(taskPath, followedWatcher, { active: shown, suspended: updater.running });
const snapshot = state.snapshot;

type ConfirmOptions = { title: string; message: string; confirmLabel?: string; danger?: boolean };
const askConfirm = inject<((o: ConfirmOptions) => Promise<boolean>) | null>("askConfirm", null);
// The shell's dialog holds one question at a time (a new one answers the open one "no").
const askConfirmBusy = inject<(() => boolean) | null>("askConfirmBusy", null);

const residual = createResidual(
  () => props.taskPath,
  backendResidualDeps(session, {
    // Another question open, or no provider: not asked means "no".
    confirm: async (o) => (!askConfirm || askConfirmBusy?.() ? false : !!(await askConfirm(o))),
    // Neither waits for `residual.sync` (it runs in the residual's queue: it would wait for itself).
    // Finish / Abort move HEAD: the whole state. A decision moves the index and files only.
    refresh: () => state.refresh(),
    refreshSnapshot: () => state.refreshSnapshot(),
  }),
);

const pr = createPrStanding({
  repoPath: () => props.repoPath,
  branch: () => props.branch,
  shown,
  isGithub: async (repoPath) => (await gitRemoteInfo(repoPath))?.provider === "github",
  branchPr: ghBranchPr,
  checks: ghPrChecks,
  localHead: () => snapshot.value?.standing?.headOid ?? null,
  detail: ghPrDetail,
  now: () => Date.now(),
  setTimer: (fn, ms) => {
    const id = setTimeout(fn, ms);
    return () => clearTimeout(id);
  },
  hidden: () => document.hidden,
  events: window,
});

// ── Step 1: what the state says.
const merging = computed(() => snapshot.value?.repoState.state === "merge");
const otherOp = computed(() => (snapshot.value ? otherOperation(snapshot.value.repoState.state) : null));
/** Git's conflicted set, never the session's: a file the session dropped may still be unmerged. */
const canFinish = computed(() => merging.value && snapshot.value!.status.conflicted.length === 0);

// The residual follows git's conflicted set whenever the state is read again
// during a merge (not while an update runs: it drives the session itself).
watch(snapshot, (s) => {
  if (!s || updater.running.value || s.repoState.state !== "merge" || !s.target || s.ownTarget) return;
  void residual.sync(s.status.conflicted);
});

const standingLine = computed(() => {
  const st = snapshot.value?.standing;
  return st ? tw("integration.behindAhead", st.behind, st.ahead) : "";
});

const predictionLine = computed(() => {
  const p = state.prediction.value;
  if (!p) return "";
  switch (p.kind) {
    case "up-to-date":
      return tw("integration.upToDate");
    case "pending":
      return tw("integration.predicting");
    case "clean":
      return tw("integration.predictClean");
    case "failed":
      return tw("integration.predictFailed", p.message);
    case "conflicts": {
      const parts = twJoin([
        p.auto > 0 ? twCount(p.auto, "integration.predictAutoOne", "integration.predictAutoOther") : "",
        p.manual > 0 ? twCount(p.manual, "integration.predictManualOne", "integration.predictManualOther") : "",
      ]);
      const head = twCount(p.files, "integration.predictConflictsOne", "integration.predictConflictsOther");
      return parts ? `${head}${tw("integration.sepDash")}${parts}` : head;
    }
  }
  return "";
});

// ── Step 1: the update.
const refusal = shallowRef<Refusal | null>(null);
const result = shallowRef<UpdateResult | null>(null);

const upToDate = computed(() => (snapshot.value?.standing?.behind ?? 0) <= 0);
const dirty = computed(() => (snapshot.value ? isDirty(snapshot.value.status) : false));
// A refusal says what stands in the way now: it goes when that changes.
watch([() => props.agentState, dirty], () => {
  refusal.value = null;
});
// A merge in progress shows the residual: an update's "updated" / "up to date" is over,
// but a failure that left the merge in progress (a hook refusing the merge commit, say)
// keeps its reason above it. Once the merge is over, so is everything the update said.
watch(merging, (on) => {
  if (!on || result.value?.kind !== "failed") result.value = null;
});
// "Updated" / "Already up to date" hold until the target moves on: once a state
// read after them says 0 behind, the next one above 0 clears them. A stale read
// still carrying the count from before the update keeps them.
let resultSeenZero = false;
watch(result, () => {
  resultSeenZero = false;
});
watch(snapshot, (s) => {
  const k = result.value?.kind;
  if ((k !== "updated" && k !== "up-to-date") || updater.running.value) return;
  const behind = s?.standing?.behind;
  if (behind === undefined) return;
  if (behind === 0) resultSeenZero = true;
  else if (resultSeenZero) result.value = null;
});

async function onUpdate(anyway = false) {
  const s = snapshot.value;
  if (!s?.plan || updater.running.value) return;
  result.value = null;
  // Checked here too (the update checks again from git): a refusal never reaches git.
  refusal.value = updateRefusal({
    state: s.repoState.state,
    detached: isDetached(s.status.branch),
    agent: props.agentState,
    dirty: isDirty(s.status),
    anyway,
  });
  if (refusal.value) return;
  const p = state.prediction.value;
  const out = await updater.update({
    plan: s.plan,
    agent: props.agentState,
    anyway,
    estimate: p?.kind === "conflicts" ? p.estimate : 0,
  });
  if (out.kind === "closed") return;
  // The state read after the update is what shows its outcome (the merge view, say).
  stateAtResult = snapshot.value;
  if (out.kind === "refused") {
    refusal.value = out.refusal;
    return;
  }
  result.value = out;
  if (out.kind === "updated") void pr.refresh();
}

const refusalLine = computed(() => {
  const r = refusal.value;
  if (!r) return "";
  switch (r.kind) {
    case "agent-working":
    case "agent-unknown":
      return tw("integration.agentWorking");
    case "dirty":
      return tw("integration.dirty");
    case "detached":
      return tw("integration.detached");
    case "operation":
      return tw("integration.otherOp", tw(`integration.op.${r.op}`));
  }
  return "";
});

const resultLine = computed(() => {
  const r = result.value;
  if (!r) return "";
  switch (r.kind) {
    case "fetch-failed":
      return tw("integration.fetchFailed", r.remote, r.message);
    case "up-to-date":
      return tw("integration.alreadyUpToDate");
    case "updated":
      return twJoin([
        twCount(r.commits, "integration.updatedOne", "integration.updatedOther"),
        r.resolvedFiles > 0 ? twCount(r.resolvedFiles, "integration.resolvedOne", "integration.resolvedOther") : "",
      ]);
    case "failed":
      return tw("integration.failed", r.message);
    default:
      return ""; // a residual shows itself through the state
  }
});
const resultFailed = computed(() => result.value?.kind === "fetch-failed" || result.value?.kind === "failed");

const runningLine = computed(() => {
  const remote = snapshot.value?.plan?.fetchRemote;
  return updater.stage.value === "fetching" && remote ? tw("integration.fetching", remote) : tw("integration.updating");
});

// ── Focus: an Update / Update anyway button that had the focus may leave the
// DOM (the refusal goes, the merge view replaces step 1): the focus then moves
// to the step's status line, or to the merge view's heading.
const statusEl = ref<HTMLElement | null>(null);
const mergeHeadingEl = ref<HTMLElement | null>(null);
/** The button that had the focus when clicked; null once its click has played out. */
let focusOwner: EventTarget | null = null;
/** The state when the update answered (undefined: no update since the click); settled once it changes. */
let stateAtResult: unknown = undefined;
function noteFocus(e: Event) {
  focusOwner = document.activeElement === e.currentTarget ? e.currentTarget : null;
  stateAtResult = undefined;
}
function onFocusIn(e: FocusEvent) {
  if (focusOwner && e.target !== focusOwner) focusOwner = null;
}
function focusLost(): boolean {
  const el = document.activeElement;
  return !el || el === document.body || !el.isConnected;
}
watch(
  [merging, () => updater.running.value, refusal, result, snapshot],
  () => {
    if (!focusOwner || !props.shown) return;
    if (focusLost()) {
      const target = merging.value ? mergeHeadingEl.value : statusEl.value;
      if (!target) return;
      target.focus();
      focusOwner = null;
      return;
    }
    // The click has played out (no update running, the state after it read):
    // a button still holding the focus keeps it, and nothing pulls it later.
    if (!updater.running.value && (stateAtResult === undefined || snapshot.value !== stateAtResult)) focusOwner = null;
  },
  { flush: "post" },
);
watch(shown, (on) => {
  if (!on) focusOwner = null;
});

// ── Steps 2 and 3.
const standing = pr.standing;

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

function openLink(url: string) {
  void openExternalUrl(url);
}

onBeforeUnmount(() => {
  updater.dispose();
  pr.stop();
});

defineExpose({
  /** A new watch is up: read the state again (nothing while hidden). */
  catchUp(): void {
    state.catchUp();
  },
});
</script>

<template>
  <div v-show="shown" class="im" :data-scope="taskPath" @focusin="onFocusIn">
    <header class="im__head">
      <span v-if="snapshot?.plan" class="im__target">{{ tw("integration.target", snapshot.plan.ref) }}</span>
    </header>

    <!-- Step 1 -->
    <section class="im__step im__step--grow" :aria-labelledby="snapshot?.plan ? 'im-step1' : undefined">
      <div class="im__step-head">
        <span class="im__num" aria-hidden="true">1</span>
        <!-- No plan (no target yet, or none): the step's sentence stands alone. -->
        <h2 v-if="snapshot?.plan" id="im-step1" class="im__title">{{ tw("integration.step1", snapshot.plan.ref) }}</h2>
        <span v-if="snapshot?.plan && !snapshot.ownTarget && !otherOp && !merging" class="im__value">{{ standingLine }}</span>
      </div>
      <div class="im__step-body">
        <p v-if="state.error.value" class="im__alert" role="alert">{{ state.error.value }}</p>
        <p v-if="!snapshot" class="im__muted" role="status">{{ tw("integration.loading") }}</p>
        <!-- A merge with no target, or into the target itself (a conflicted pull): not this mode's to decide. -->
        <p v-else-if="merging && (!snapshot.target || snapshot.ownTarget)" class="im__muted">{{ tw("integration.mergeElsewhere") }}</p>
        <p v-else-if="!snapshot.target" class="im__muted">{{ tw("integration.noTarget") }}</p>
        <p v-else-if="snapshot.ownTarget" class="im__muted">{{ tw("integration.ownTarget") }}</p>
        <p v-else-if="otherOp" class="im__muted">{{ tw("integration.otherOp", tw(`integration.op.${otherOp}`)) }}</p>
        <template v-else-if="merging">
          <h3 ref="mergeHeadingEl" class="im__line im__subhead" tabindex="-1">{{ tw("integration.mergeInProgress") }}</h3>
          <p v-if="resultFailed" class="im__line im__alert" role="alert">{{ resultLine }}</p>
          <IntegrationResidual
            :files="session.files.value"
            :selected="session.selectedFile.value?.path ?? null"
            :cwd="taskPath"
            :can-finish="canFinish"
            :busy="residual.busy.value"
            :error="residual.error.value"
            :unreadable="residual.unreadable.value"
            @select="(p: string) => session.selectFile(p)"
            @resolve="residual.acceptProposal"
            @resolve-hunk="residual.resolveHunk"
            @resolve-hunk-custom="residual.resolveHunkCustom"
            @resolve-file-bulk="residual.resolveFileBulk"
            @apply-file-memory="residual.applyMemory"
            @resolve-tree-conflict="residual.resolveTree"
            @keep-working-tree="residual.keepWorkingTree"
            @reconstruct-conflict="residual.reconstruct"
            @open-externally="(p: string) => emit('open-in-editor', p)"
            @finish="residual.finish"
            @abort="residual.abort"
          />
        </template>
        <template v-else-if="snapshot.plan">
          <p v-if="predictionLine" class="im__line">{{ predictionLine }}</p>
          <!-- Where the focus goes when the button that had it leaves (tabindex -1: not a tab stop). -->
          <div ref="statusEl" class="im__status" tabindex="-1">
            <p v-if="refusalLine" class="im__line im__refusal" role="status">
              {{ refusalLine }}
              <button
                v-if="refusal?.kind === 'agent-unknown'"
                type="button"
                class="btn btn--ghost btn--sm"
                @click="(e: MouseEvent) => { noteFocus(e); void onUpdate(true); }"
              >{{ tw("integration.updateAnyway") }}</button>
              <button v-if="refusal?.kind === 'dirty'" type="button" class="btn btn--ghost btn--sm" @click="emit('show-files')">{{ tw("integration.openFiles") }}</button>
            </p>
            <p v-if="updater.running.value" class="im__line im__muted" role="status">{{ runningLine }}</p>
            <p v-else-if="resultLine" class="im__line" :class="{ im__alert: resultFailed }" :role="resultFailed ? 'alert' : 'status'">{{ resultLine }}</p>
          </div>
          <div>
            <button
              type="button"
              class="btn btn--primary btn--sm im__update"
              :disabled="updater.running.value || (upToDate && !snapshot.plan.fetchRemote)"
              @click="(e: MouseEvent) => { noteFocus(e); void onUpdate(false); }"
            >{{ tw("integration.update", snapshot.plan.ref) }}</button>
          </div>
        </template>
      </div>
    </section>

    <!-- Step 2 -->
    <section class="im__step" aria-labelledby="im-step2">
      <div class="im__step-head">
        <span class="im__num" aria-hidden="true">2</span>
        <h2 id="im-step2" class="im__title">{{ tw("integration.step2") }}</h2>
        <span class="im__value">
          <template v-if="standing.kind === 'loading'">{{ tw("integration.loading") }}</template>
          <template v-else-if="standing.kind === 'unavailable'">{{ tw("integration.noPrInfo") }}</template>
          <template v-else-if="standing.kind === 'none'">{{ tw("integration.noPr") }}</template>
          <template v-else>
            {{ standing.state === "merged" ? tw("integration.prMerged", standing.number) : tw("integration.prOpen", standing.number) }}
            <button type="button" class="im__link" :aria-label="tw('integration.openOnForge')" :title="tw('integration.openOnForge')" @click="openLink(standing.url)">↗</button>
          </template>
        </span>
      </div>
    </section>

    <!-- Step 3 -->
    <section class="im__step" aria-labelledby="im-step3">
      <div class="im__step-head">
        <span class="im__num" aria-hidden="true">3</span>
        <h2 id="im-step3" class="im__title">{{ tw("integration.step3") }}</h2>
        <span class="im__value">
          <template v-if="standing.kind === 'pr' && standing.ci">
            <span :class="{ im__fail: standing.ci.kind === 'failing' }">{{ ciLine(standing.ci) }}</span>
            <button type="button" class="im__link" :aria-label="tw('integration.openChecks')" :title="tw('integration.openChecks')" @click="openLink(`${standing.url}/checks`)">↗</button>
          </template>
          <template v-else-if="standing.kind === 'pr' || standing.kind === 'loading'">{{ tw("integration.loading") }}</template>
          <template v-else>{{ tw("integration.ciNone") }}</template>
        </span>
      </div>
    </section>
  </div>
</template>

<style scoped>
.im { display: flex; flex-direction: column; flex: 1; min-height: 0; min-width: 0; height: 100%; padding: var(--space-3) var(--space-4); gap: var(--space-3); background: var(--color-bg); overflow-y: auto; }
.im__head { display: flex; justify-content: flex-end; font-size: 12px; color: var(--color-text-muted); }
.im__target { font-family: var(--font-mono); }
.im__step { display: flex; flex-direction: column; gap: var(--space-2); padding-bottom: var(--space-3); border-bottom: 1px solid var(--color-border); }
.im__step--grow { flex: 1 0 auto; min-height: 0; }
.im__step-head { display: flex; align-items: baseline; gap: var(--space-2); }
.im__num { width: 1.5em; flex-shrink: 0; color: var(--color-text-muted); font-variant-numeric: tabular-nums; }
.im__title { margin: 0; font-size: var(--font-size-sm, 13px); font-weight: 600; color: var(--color-text); }
.im__value { margin-left: auto; display: inline-flex; align-items: center; gap: var(--space-1); font-size: 12px; color: var(--color-text-muted); }
.im__step-body { display: flex; flex-direction: column; gap: var(--space-2); padding-left: calc(1.5em + var(--space-2)); min-height: 0; flex: 1; }
.im__line { margin: 0; font-size: 12px; color: var(--color-text); display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
.im__subhead { font-weight: 600; }
.im__subhead:focus-visible, .im__status:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 2px; }
.im__status { display: flex; flex-direction: column; gap: var(--space-2); }
.im__muted { margin: 0; font-size: 12px; color: var(--color-text-muted); }
.im__alert { margin: 0; font-size: 12px; color: var(--color-danger); }
.im__fail { color: var(--color-danger); }
.im__link { padding: 0 var(--space-1); background: transparent; color: var(--color-accent); border-radius: var(--radius-sm); }
.im__link:focus-visible { outline: 2px solid var(--color-accent); outline-offset: 1px; }
</style>
