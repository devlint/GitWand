<script setup lang="ts">
/**
 * RailWindowPane — the split pane's frame for a rail window (v4, slice 7b):
 * the shared pane head (the rail's icon, the window's v3 title, ✕) and the
 * v3 window inline below it. The window is a `BaseModal` (or `FolderPicker`
 * through `CreateIssueModal`) that sees "embedded" and draws inline, with no
 * dialog semantics; a dialog it opens itself is a real modal again.
 * The section is not focusable and has no key handler: Esc does nothing here.
 */
import { provide } from "vue";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { MODAL_SCOPE_KEY } from "../utils/modalScope";
import { tw } from "../utils/workspaceStrings";
import { RAIL_ICON, type RailAction } from "./toolRail";

defineProps<{
  /** The window on show: one of the six rail actions. */
  action: RailAction;
  /** Its title: v3's own label, as the rail's tooltip names it. */
  title: string;
}>();
const emit = defineEmits<{ close: [] }>();

provide(MODAL_SCOPE_KEY, "embedded");
</script>

<template>
  <section class="ws-rail-window" :data-window="action" :aria-label="title">
    <header class="ws-rail-window__head ws-pane-head">
      <span class="ws-pane-head__icon" aria-hidden="true"><ToolIcon :name="RAIL_ICON[action]" :size="14" /></span>
      <h2 class="ws-rail-window__title ws-pane-head__title">{{ title }}</h2>
      <button
        type="button"
        class="btn btn--icon ws-rail-window__close ws-pane-head__close"
        :aria-label="tw('railWindow.close', title)"
        :title="tw('railWindow.close', title)"
        @click="emit('close')"
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <div class="ws-rail-window__body"><slot /></div>
  </section>
</template>

<style scoped>
.ws-rail-window {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
}
.ws-rail-window__body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow-x: auto;
  overflow-y: hidden;
}
.ws-rail-window :deep(.base-modal-inline) {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
}
.ws-rail-window :deep(.base-modal) {
  flex: 1;
  width: auto;
  min-width: 0;
  min-height: 0;
  max-height: none;
  background: transparent;
  border: none;
  border-radius: 0;
  box-shadow: none;
  animation: none;
  color: var(--ws-text);
}
.ws-rail-window :deep(.base-modal__header) {
  flex-wrap: wrap;
  gap: 6px 8px;
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--ws-line);
}
.ws-rail-window :deep(.base-modal__subtitle) {
  color: var(--ws-text-muted);
}
.ws-rail-window :deep(.base-modal__toolbar) {
  padding: var(--space-3) var(--space-5);
  background: var(--ws-inset);
  border-bottom: 1px solid var(--ws-line);
}
.ws-rail-window :deep(.base-modal__body:not(.base-modal__body--flush)) {
  padding: var(--space-5);
}
.ws-rail-window :deep(.base-modal__footer) {
  flex-wrap: wrap;
  padding: var(--space-3) var(--space-5);
  background: var(--ws-panel);
  border-top: 1px solid var(--ws-line);
}
/* Measured at a 360 px pane (slice 7b, Task 12): four windows had rows
   built for their fixed v3 width. They wrap here rather than scroll sideways. */
.ws-rail-window[data-window="stash"] :deep(.sm-composer) {
  flex-wrap: wrap;
}
.ws-rail-window[data-window="stash"] :deep(.sm-composer-input) {
  flex: 1 1 14rem;
  min-width: 0;
}
.ws-rail-window[data-window="worktrees"] :deep(.wt-quick-form-inner) {
  flex-wrap: wrap;
}
.ws-rail-window[data-window="worktrees"] :deep(.wt-quick-input) {
  flex: 1 1 10rem;
  min-width: 0;
}
.ws-rail-window[data-window="worktrees"] :deep(.wt-item) {
  flex-wrap: wrap;
}
.ws-rail-window[data-window="worktrees"] :deep(.wt-item-info) {
  flex: 1 1 12rem;
}
.ws-rail-window[data-window="worktrees"] :deep(.wt-item-actions) {
  flex-wrap: wrap;
  flex-shrink: 1;
  min-width: 0;
}
.ws-rail-window[data-window="release-notes"] :deep(.rn-refs) {
  flex-wrap: wrap;
}
</style>
