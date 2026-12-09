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
import { defineAsyncComponent, defineComponent, provide, watch, type PropType } from "vue";
import { PR_PANEL_KEY, type PrPanelState } from "../composables/usePrPanel";
import { tw } from "../utils/workspaceStrings";
import type { PrStanding } from "./usePrStanding";

const PrDetailView = defineAsyncComponent(() => import("../components/PrDetailView.vue"));

const props = defineProps<{
  standing: PrStanding;
  /** The live instance (`usePrPaneRepo().panel`); null until a PR is opened. */
  panel: PrPanelState | null;
  /** Why the PR could not be opened (`usePrPaneRepo().error`). */
  error: string | null;
  /** A "Send to agent" that pasted nothing (the workspace's `usePrSendToAgent`). */
  sendError?: string | null;
}>();

const emit = defineEmits<{
  close: [];
  "open-integration": [];
  retry: [];
}>();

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
    <header class="ws-pr__head">
      <h2 class="ws-pr__title">{{ tw("pr.title") }}</h2>
      <button type="button" class="btn btn--icon ws-pr__close" :aria-label="tw('pr.close')" :title="tw('pr.close')" @click="emit('close')">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <div v-if="error && standing.kind === 'pr'" class="ws-pr__state" role="alert">
      <p class="ws-pr__line ws-pr__line--error">{{ tw("pr.loadError", error) }}</p>
      <button type="button" class="btn btn--ghost btn--sm ws-pr__retry" @click="emit('retry')">{{ tw("pr.retry") }}</button>
    </div>
    <div v-else-if="standing.kind === 'none'" class="ws-pr__state">
      <p class="ws-pr__line">{{ tw("pr.none") }}</p>
      <button type="button" class="btn btn--ghost btn--sm ws-pr__integration" @click="emit('open-integration')">{{ tw("pr.openIntegration") }}</button>
    </div>
    <div v-else-if="standing.kind === 'unavailable'" class="ws-pr__state">
      <p class="ws-pr__line">{{ tw("pr.githubOnly") }}</p>
    </div>
    <div v-else-if="standing.kind === 'pr' && panel" class="ws-pr__body">
      <p v-if="sendError" class="ws-pr__line ws-pr__line--error ws-pr__send-error" role="alert">{{ sendError }}</p>
      <PanelProvider :key="panelKey(panel)" :panel="panel">
        <PrDetailView pane @refresh="emit('retry')" @open-help="() => {}" />
      </PanelProvider>
    </div>
    <div v-else class="ws-pr__state">
      <p class="ws-pr__line">{{ tw("pr.loading") }}</p>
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
  background: var(--color-bg);
  container-type: inline-size;
}
.ws-pr__head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--color-border);
}
.ws-pr__title {
  flex: 1;
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
}
.ws-pr__close {
  width: 22px;
  height: 22px;
  border-radius: var(--radius-sm);
}
.ws-pr__state {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-5);
}
.ws-pr__line {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
}
.ws-pr__line--error {
  color: var(--color-danger);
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
    border-bottom: 1px solid var(--color-border);
  }
  .ws-pr :deep(.pdv-diff-viewer) {
    flex: 1 0 auto;
    min-width: 0;
  }
}
</style>
