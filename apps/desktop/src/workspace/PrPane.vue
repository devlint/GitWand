<script setup lang="ts">
/**
 * PrPane — the selected task's own pull request in the workspace's split pane
 * (v4, slice 14), beside the task. Fed by `usePrPaneStanding` (which PR, if
 * any) and `usePrPaneRepo` (the live `usePrPanel` instance and the error of
 * its first open); this component only chooses what to show:
 *
 *  - standing loading, or a PR whose detail is still opening: a loading line;
 *  - `none`: its line and a way to Integration, where the PR is opened;
 *  - `unavailable` (not GitHub): its line;
 *  - the open failed (`error`): the message and Retry;
 *  - a PR with its panel: v3's `PrDetailView` in `pane` mode (no checkout,
 *    merge, ready or file-writing actions), lazy, fed the panel under
 *    `PR_PANEL_KEY`.
 *
 * `PrDetailView` injects the panel once at setup, so the panel is provided by
 * a tiny wrapper keyed on the panel's identity: another task's instance
 * rebuilds the view, which then injects the current panel.
 *
 * The first tab is Diff when the PR has an unresolved review thread (what the
 * reader has to answer), else Info. Chosen once per opened PR, only if the
 * tab is still on Info when the detail has loaded.
 */
import { computed, defineAsyncComponent, defineComponent, inject, provide, ref, watch, type PropType } from "vue";
import { PR_PANEL_KEY, type PrPanelState } from "../composables/usePrPanel";
import { tw } from "../utils/workspaceStrings";
import { ACTION_RUN_KEY } from "./actionRun";
import { sendableThreads } from "./agentReviewText";
import type { BuiltinKey } from "./actionCatalog";
import type { KnownFacts } from "./actionResolve";
import ToolIcon from "../components/icons/ToolIcon.vue";
import WorkspaceEmpty from "./WorkspaceEmpty.vue";
import { RAIL_VIEW_ICON } from "./toolRail";
import { ciRollup, type PrStanding } from "./usePrStanding";
import { isCheckOnOtherCommit } from "../utils/ciChecks";

const PrDetailView = defineAsyncComponent(() => import("../components/PrDetailView.vue"));

const props = defineProps<{
  standing: PrStanding;
  /** The live instance (`usePrPaneRepo().panel`); null until a PR is opened. */
  panel: PrPanelState | null;
  /** Why the PR could not be opened (`usePrPaneRepo().error`). */
  error: string | null;
  /** A "Send to agent" that pasted nothing (the workspace's `usePrSendToAgent`). */
  sendError?: string | null;
  /** The task whose PR this is (the Actions run on it). */
  taskPath: string;
}>();

const emit = defineEmits<{
  close: [];
  "open-integration": [];
  retry: [];
}>();

// ── Contextual Actions (the service opens the form; a refusal shows in a line above the view).
const actionRun = inject(ACTION_RUN_KEY, null);
const actionReason = computed(() => (actionRun ? actionRun.disabledReason(props.taskPath) : null));
const actionPending = ref<BuiltinKey | null>(null);
const actionError = ref("");
/** The panel's comments and checks belong to the PR on screen: it has selected this PR's number (the diff loading is no reason to hide them). */
const panelShowsThisPr = computed(() => {
  const p = props.panel;
  return p !== null && props.standing.kind === "pr" && p.selectedPr.value?.number === props.standing.number;
});
/**
 * The panel's checks, not the standing's: the pane's standing reads no checks
 * (`usePrPaneStanding`). Only the PR head's count: a check another commit ran
 * on says nothing about the code the agent would fix. With no head there is no
 * button: checks that arrive before the detail when nothing was cached
 * (`prDetail` null), and a forge that reports an empty head sha ("" is
 * unknown), fail closed. A cache hit restores the detail and its checks
 * together, so stale cached failures are not caught here: the resolver re-reads
 * the checks at launch (head only) and refuses when none fails.
 */
const failingChecks = computed(() => {
  const p = props.panel;
  if (!panelShowsThisPr.value || !p) return null;
  const head = p.prDetail.value?.headSha;
  if (!head) return null;
  const ci = ciRollup(p.prChecks.value.filter((c) => !isCheckOnOtherCommit(c, head)));
  return ci.kind === "failing" ? ci.failed : null;
});
const hasThreads = computed(() => (panelShowsThisPr.value && props.panel ? sendableThreads(props.panel.prComments.value).length > 0 : false));
/** What a refusal was about: it is dropped once the task, the PR or the condition changes. */
const actionContext = computed(() => `${props.taskPath}:${props.standing.kind === "pr" ? props.standing.number : ""}:${failingChecks.value !== null}:${hasThreads.value}`);
watch(actionContext, () => {
  actionError.value = "";
});

async function runAction(key: BuiltinKey): Promise<void> {
  const st = props.standing;
  if (!actionRun || actionPending.value !== null || st.kind !== "pr" || actionRun.disabledReason(props.taskPath) !== null) return;
  // The PR's URL goes with its number on both paths: a replacing Action may also use {failingChecks}.
  const known: KnownFacts = { prNumber: st.number, prUrl: st.url };
  // The head the panel shows: the resolver counts only the checks run on it.
  const head = panelShowsThisPr.value ? props.panel?.prDetail.value?.headSha : undefined;
  if (head) known.headSha = head;
  if (key === "fix-ci") {
    // No `failed`: the panel's list may be stale, so the resolver reads the checks again (and refuses if CI passes now).
    if (!failingChecks.value) return;
  } else {
    if (!props.panel || !hasThreads.value) return;
    known.comments = props.panel.prComments.value;
  }
  actionPending.value = key;
  actionError.value = "";
  const context = actionContext.value;
  try {
    const refusal = await actionRun.runByKey(props.taskPath, key, known);
    if (actionContext.value === context) actionError.value = refusal ?? "";
  } finally {
    actionPending.value = null;
  }
}

/** Provides the panel the wrapper is given to the view under it. */
const PanelProvider = defineComponent({
  props: { panel: { type: Object as PropType<PrPanelState>, required: true } },
  setup(p, { slots }) {
    provide(PR_PANEL_KEY, p.panel);
    return () => slots.default?.();
  },
});

let nextId = 0;
const ids = new WeakMap<object, number>();
function panelKey(p: PrPanelState): number {
  let id = ids.get(p);
  if (id === undefined) ids.set(p, (id = ++nextId));
  return id;
}

/**
 * The panel loads checks lazily (Diff and Checks tabs), and a PR with no open
 * thread opens on Info: with the Actions strip on, the pane asks for this PR's
 * checks itself so that Fix the CI can show. Keyed on the panel and the PR, so
 * it asks once per PR opened (again only after the panel reset them);
 * `loadChecks` is itself a no-op while loaded or in flight.
 */
watch(
  () => {
    const p = props.panel;
    if (!actionRun || !p || !panelShowsThisPr.value || p.checksLoaded.value) return null;
    return `${panelKey(p)}:${p.selectedPr.value?.number}`;
  },
  (key) => {
    if (key !== null) void props.panel?.loadChecks();
  },
  { immediate: true },
);

const tabChosen = new WeakMap<object, number>();
watch(
  () => {
    const p = props.panel;
    if (!p || p.detailLoading.value || p.detailRefreshing.value || !p.prDetail.value) return null;
    return p.selectedPr.value?.number ?? null;
  },
  (number) => {
    const p = props.panel;
    if (!p || number === null || tabChosen.get(p) === number) return;
    tabChosen.set(p, number);
    if (p.detailTab.value !== "info") return;
    if (p.prComments.value.some((c) => c.resolved === false)) p.detailTab.value = "diff";
  },
  { immediate: true },
);
</script>

<template>
  <section class="ws-pr" :aria-label="tw('pr.title')">
    <header class="ws-pr__head ws-pane-head">
      <span class="ws-pane-head__icon" aria-hidden="true"><ToolIcon :name="RAIL_VIEW_ICON.pr" :size="14" /></span>
      <h2 class="ws-pr__title ws-pane-head__title">{{ tw("pr.title") }}</h2>
      <button type="button" class="btn btn--icon ws-pr__close ws-pane-head__close" :aria-label="tw('pr.close')" :title="tw('pr.close')" @click="emit('close')">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <div v-if="error && standing.kind === 'pr'" class="ws-pr__state ws-pr__state--line">
      <p class="ws-pr__line ws-pr__line--error" role="alert">{{ tw("pr.loadError", error) }}</p>
      <button type="button" class="btn ws-btn--secondary ws-btn--sm ws-pr__retry" @click="emit('retry')">{{ tw("pr.retry") }}</button>
    </div>
    <WorkspaceEmpty v-else-if="standing.kind === 'none'" class="ws-pr__state" icon="pr" :line="tw('pr.none')">
      <button type="button" class="btn ws-btn--primary ws-btn--sm ws-pr__integration" @click="emit('open-integration')">{{ tw("pr.openIntegration") }}</button>
    </WorkspaceEmpty>
    <WorkspaceEmpty v-else-if="standing.kind === 'unavailable'" class="ws-pr__state" icon="pr" :line="tw('pr.githubOnly')" />
    <div v-else-if="standing.kind === 'pr' && panel" class="ws-pr__body">
      <p v-if="sendError" class="ws-pr__line ws-pr__line--error ws-pr__send-error" role="alert">{{ sendError }}</p>
      <div v-if="actionRun && (failingChecks || hasThreads)" class="ws-pr__actions">
        <button
          v-if="failingChecks"
          type="button"
          class="btn ws-btn--secondary ws-btn--sm"
          :disabled="actionReason !== null || actionPending !== null"
          :title="actionReason ?? tw('action.builtin.fixCiDescription')"
          @click="void runAction('fix-ci')"
        >{{ tw("action.fixCiButton") }}</button>
        <button
          v-if="hasThreads"
          type="button"
          class="btn ws-btn--secondary ws-btn--sm"
          :disabled="actionReason !== null || actionPending !== null"
          :title="actionReason ?? tw('action.builtin.addressReviewDescription')"
          @click="void runAction('address-review-comments')"
        >{{ tw("action.addressReviewButton") }}</button>
        <p v-if="actionError" class="ws-pr__line ws-pr__line--error ws-pr__action-error" role="alert">{{ actionError }}</p>
      </div>
      <PanelProvider :key="panelKey(panel)" :panel="panel">
        <PrDetailView pane @refresh="emit('retry')" @open-help="() => {}" />
      </PanelProvider>
    </div>
    <div v-else class="ws-pr__state ws-pr__state--line">
      <p class="ws-pr__line" role="status">{{ tw("pr.loading") }}</p>
    </div>
  </section>
</template>

<style scoped>
.ws-pr {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--ws-panel);
  container-type: inline-size;
}
/* The error and loading lines: plain, left-aligned, padded. The empty states'
   layout (gap, padding, alignment) is WorkspaceEmpty's alone. */
.ws-pr__state--line {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  align-items: flex-start;
  padding: var(--space-5);
}
.ws-pr__line {
  margin: 0;
  color: var(--ws-text-muted);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
}
.ws-pr__line--error {
  color: var(--ws-danger-text);
}
.ws-pr__body {
  flex: 1;
  min-height: 0;
  min-width: 0;
  display: flex;
  flex-direction: column;
  overflow-x: hidden;
}
.ws-pr__body > .ws-pr__send-error {
  flex: none;
  padding: var(--space-2) var(--space-5);
}
.ws-pr__body > .ws-pr__actions {
  flex: none;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-5);
}
.ws-pr__action-error {
  flex-basis: 100%;
}
.ws-pr__body > :deep(*) {
  min-width: 0;
  flex: 1;
  min-height: 0;
}
/* Narrow pane (the minimum is 360 px): v3's detail view is laid out for a
   wide window. The tab bar scrolls instead of clipping, and the Diff tab
   stacks its file list above the diff instead of leaving it ~120 px. */
@container (max-width: 560px) {
  .ws-pr :deep(.pdv-tabs) {
    overflow-x: auto;
  }
  .ws-pr :deep(.pdv-tab) {
    flex-shrink: 0;
  }
  .ws-pr :deep(.pdv-diff-body) {
    flex-direction: column;
    overflow-y: auto;
  }
  .ws-pr :deep(.pdv-diff-sidebar) {
    width: auto;
    min-width: 0;
    max-height: 30%;
    min-height: 96px;
    border-right: none;
    border-bottom: 1px solid var(--ws-line);
  }
  .ws-pr :deep(.pdv-diff-viewer) {
    flex: 1 0 auto;
    min-width: 0;
  }
}
</style>
