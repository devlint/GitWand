<script setup lang="ts">
/**
 * GitTreePane — v3's Git Tree (`CommitGraph`), read-only, in a pane beside
 * the selected task (v4, slice 13). Fed by the pane's own `useGitRepo`
 * instance (`useTreePaneRepo`) on the task's worktree.
 *
 * A commit opens its diff (all its files) over the graph in one click; a
 * multi-selection opens the combined diff; ✕ returns to the graph. The graph
 * stays mounted and laid out under the diff (made `inert`), so its scroll
 * position, its paging and its viewport size survive the round trip — a
 * `display: none` graph would measure a zero-height viewport and ask for
 * more pages. Esc in the pane closes the diff on top, as ✕ does. The WIP row
 * hands over to the task's Files mode (`open-files`). A read that failed
 * (`openError`, the open only) shows as a line under the header; a commit
 * whose diff could not be read says so in its layer (`commitError`).
 *
 * Props v3's App passes from App-level features are left out (fork point,
 * worktree / AI-task branches, branch PRs, pinned branches, submodule
 * changes, hidden count, WIP summary): none is needed for a read-only graph.
 *
 * Lazy (the workspace chunk), and so are the three views it shows.
 */
import { computed, defineAsyncComponent, onBeforeUnmount, ref, watch } from "vue";
import type { TreePaneGitRepo } from "./useTreePaneRepo";
import type { CombinedRequest } from "../composables/useCombinedDiff";
import { clearCombinedCache } from "../utils/combinedCache";
import { getPersistedDiffMode, type DiffMode } from "../utils/diffMode";
import { isEditableTarget } from "../utils/editableTarget";
import { tw } from "../utils/workspaceStrings";

const CommitGraph = defineAsyncComponent(() => import("../components/CommitGraph.vue"));
const CommitDiffViewer = defineAsyncComponent(() => import("../components/CommitDiffViewer.vue"));
const CombinedDiffView = defineAsyncComponent(() => import("../components/CombinedDiffView.vue"));

const props = defineProps<{
  /** The pane's repository instance, on the task's worktree. */
  repo: TreePaneGitRepo;
  /** The task's worktree path. */
  cwd: string;
  /** Why the worktree could not be opened (`useTreePaneRepo().openError`); null: it opened. */
  openError?: string | null;
}>();

const emit = defineEmits<{
  close: [];
  "open-files": [];
}>();

/** The commit whose diff is shown over the graph (null: the graph). */
const shownCommit = ref<string | null>(null);
/** The combined diff shown over the graph (null: none). */
const combined = ref<CombinedRequest | null>(null);
/** The viewer's own unified / split toggle; starts as v3's setting. */
const diffMode = ref<DiffMode>(getPersistedDiffMode());

const covered = computed(() => combined.value !== null || shownCommit.value !== null);
/** Why the shown commit's diff could not be read (null: it was, or it is loading). */
const commitError = computed(() => {
  const e = props.repo.commitError.value;
  return e !== null && e.hash === shownCommit.value ? e.message : null;
});
const commitInfo = computed(() => props.repo.log.value.find((e) => e.hashFull === shownCommit.value) ?? null);

const rootEl = ref<HTMLElement | null>(null);
/** The layer showing a diff, when one is open (one element at a time). */
const layerEl = ref<HTMLElement | null>(null);
/** What had focus in the pane before a diff covered the graph. */
let focusBefore: HTMLElement | null = null;

function rememberFocus() {
  if (covered.value) return;
  const a = document.activeElement;
  focusBefore = a instanceof HTMLElement && a !== rootEl.value && rootEl.value?.contains(a) ? a : null;
}

// The graph goes inert under a diff, so focus moves into the diff (Esc and the
// keyboard then reach it); when the diff closes, focus goes back to what held
// it in the graph, else to the pane. Only when focus was lost with the closed
// layer (on body) — never pulled from anywhere else, the pane included.
watch(
  layerEl,
  (el) => {
    if (el) {
      el.focus({ preventScroll: true });
      return;
    }
    const a = document.activeElement;
    const lost = !a || a === document.body;
    const back = focusBefore;
    focusBefore = null;
    if (!lost) return;
    if (back?.isConnected && rootEl.value?.contains(back)) back.focus({ preventScroll: true });
    else rootEl.value?.focus({ preventScroll: true });
  },
  { flush: "post" },
);

function openCommit(hash: string) {
  rememberFocus();
  closeCombined();
  shownCommit.value = hash;
  void props.repo.selectCommit(hash);
}

/** ✕ on a commit's diff: back to the graph, the diff dropped. */
function closeCommit() {
  shownCommit.value = null;
  props.repo.clearSelectedCommit();
}

function openCombined(hashes: string[]) {
  rememberFocus();
  if (shownCommit.value !== null) closeCommit();
  combined.value = { hashes };
}

function closeCombined() {
  if (combined.value === null) return;
  combined.value = null;
  // The kept result can weigh up to the 16 MB payload budget (as App does).
  clearCombinedCache();
}

/** A modal dialog or an open menu on top owns the Esc. */
const ESC_OWNED = '[aria-modal="true"], dialog[open], [role="menu"]';

/**
 * Esc with focus in the pane closes the combined diff, else the commit diff
 * (App's Escape ladder knows nothing of the pane). Not an Esc already
 * handled, typed in a field, or meant for a modal or menu on top.
 */
function onKeydown(e: KeyboardEvent) {
  if (e.key !== "Escape" || e.defaultPrevented) return;
  if (!covered.value || isEditableTarget(e.target)) return;
  if (document.querySelector(ESC_OWNED)) return;
  e.preventDefault();
  if (combined.value !== null) closeCombined();
  else closeCommit();
}

function onChangeView(mode: "changes" | "history") {
  if (mode === "changes") emit("open-files");
}

// Another task's instance: start from its graph.
watch(
  () => props.repo,
  () => {
    shownCommit.value = null;
    closeCombined();
  },
);
onBeforeUnmount(closeCombined);
</script>

<template>
  <section ref="rootEl" class="ws-tree" tabindex="-1" :aria-label="tw('tree.title')" @keydown="onKeydown">
    <header class="ws-tree__head">
      <h2 class="ws-tree__title">{{ tw("tree.title") }}</h2>
      <button type="button" class="btn btn--icon ws-tree__close" :aria-label="tw('tree.close')" :title="tw('tree.close')" @click="emit('close')">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <p v-if="openError" class="ws-tree__error" role="alert">{{ tw("tree.loadError", openError) }}</p>
    <div class="ws-tree__body">
      <div class="ws-tree__graph" :inert="covered || undefined" :aria-hidden="covered || undefined">
        <CommitGraph
          :commits="repo.log.value"
          :selected-hash="shownCommit"
          :current-branch="repo.status.value?.branch"
          :branches="repo.branches.value"
          :stashes="repo.stashes.value"
          :repo-stats="repo.repoStats.value"
          :has-more="repo.logHasMore.value"
          :loading-more="repo.logLoadingMore.value"
          :log-branch-filter="repo.logBranchFilter.value"
          :log-author-filter="repo.logAuthorFilter.value"
          :cwd="cwd"
          read-only
          @select-commit="openCommit"
          @open-combined="openCombined"
          @change-view="onChangeView"
          @load-more="repo.loadMoreLog()"
          @load-branches="repo.loadBranches()"
          @set-log-branch-filter="repo.setLogBranchFilter"
          @set-log-author-filter="repo.setLogAuthorFilter"
          @view-anchor="repo.setLogViewAnchor"
        />
      </div>
      <div v-if="combined" ref="layerEl" class="ws-tree__layer" tabindex="-1">
        <CombinedDiffView
          :cwd="cwd"
          :request="combined"
          :diff-mode="diffMode"
          @update:diff-mode="diffMode = $event"
          @close="closeCombined"
          @select-commit="openCommit"
        />
      </div>
      <div v-else-if="shownCommit" ref="layerEl" class="ws-tree__layer" tabindex="-1">
        <button type="button" class="btn btn--icon ws-tree__back" :aria-label="tw('tree.backToGraph')" :title="tw('tree.backToGraph')" @click="closeCommit">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path d="M4 4l8 8M12 4l-8 8" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" />
          </svg>
        </button>
        <p v-if="commitError" class="ws-tree__commit-error" role="alert">{{ tw("tree.commitError", commitError) }}</p>
        <CommitDiffViewer
          class="ws-tree__diff"
          :diffs="repo.commitDiffs.value"
          :diffs-hash="repo.commitDiffsHash.value"
          :commit-hash="shownCommit"
          :commit-info="commitInfo"
          :diff-mode="diffMode"
          @update:diff-mode="diffMode = $event"
        />
      </div>
    </div>
  </section>
</template>

<style scoped>
.ws-tree {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--color-bg);
}
.ws-tree__head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--color-border);
}
.ws-tree__title {
  flex: 1;
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
}
.ws-tree__close {
  width: 22px;
  height: 22px;
  border-radius: var(--radius-sm);
}
.ws-tree__error {
  margin: 0;
  padding: var(--space-2) var(--space-5);
  border-bottom: 1px solid var(--color-border);
  color: var(--color-danger);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
}
.ws-tree__body {
  position: relative;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
/* Its own stacking context: nothing the graph raises inside it (the
   multi-selection chip, z-index 3) climbs over the diff layer. */
.ws-tree__graph {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  isolation: isolate;
}
/* A diff over the graph, which stays laid out underneath. */
.ws-tree__layer {
  position: absolute;
  inset: 0;
  z-index: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
  background: var(--color-bg);
  /* What the back ✕ (28 px, --space-3 from the edge) takes off the right. */
  --ws-tree-back-room: calc(28px + 2 * var(--space-3));
}
/* The ✕ sits over the top right of the layer: the commit card, or without
   one (no log entry for the commit) the file headers, sticky at the top. */
.ws-tree__layer :deep(.cdv-commit-card) {
  padding-right: var(--ws-tree-back-room);
}
.ws-tree__layer :deep(.commit-diff-viewer > .cdv-body:first-child .cdv-file-header) {
  padding-right: var(--ws-tree-back-room);
}
.ws-tree__commit-error {
  margin: 0;
  padding: var(--space-2) var(--ws-tree-back-room) var(--space-2) var(--space-5);
  min-height: var(--ws-tree-back-room);
  box-sizing: border-box;
  display: flex;
  align-items: center;
  border-bottom: 1px solid var(--color-border);
  color: var(--color-danger);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
}
.ws-tree__diff {
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.ws-tree__back {
  position: absolute;
  top: var(--space-3);
  right: var(--space-3);
  z-index: 2;
  width: 28px;
  height: 28px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary);
}
</style>
