<script setup lang="ts">
import { Comment, computed, Fragment, inject, onMounted, onUnmounted, provide, ref, useSlots, type VNode } from "vue";
import { useI18n } from "../composables/useI18n";
import ModalCloseButton from "./ModalCloseButton.vue";
import { MODAL_SCOPE_KEY } from "../utils/modalScope";
import { focusableWithin, nextTrapTarget } from "../utils/focusTrap";

type ModalSize = "sm" | "md" | "lg" | "xl" | "full" | "2x" | "screen";
type ModalPosition = "center" | "top";

const props = withDefaults(
  defineProps<{
    /** Main title displayed in the header. Leave empty to hide the built-in title (use #header slot instead). */
    title?: string;
    /** Optional subtitle / secondary text shown next to or below the title (e.g. commit hash). */
    subtitle?: string;
    /** Panel max-width preset. sm=400, md=520, lg=640, xl=960, full=90vw. 2x=800. screen=whole window (HelpView-style). */
    size?: ModalSize;
    /** Vertical alignment. "top" keeps the panel pinned toward the top (command palette style). */
    position?: ModalPosition;
    /** If false, clicking the backdrop or pressing Escape will NOT emit close. */
    closable?: boolean;
    /** ARIA role — usually "dialog", use "alertdialog" for destructive confirmations. */
    role?: "dialog" | "alertdialog";
    /** Optional aria-label when no visible title is present. */
    ariaLabel?: string;
    /** Hide the built-in header (title + close). Use when the component supplies a fully custom header via #header. */
    hideHeader?: boolean;
    /** Hide the default close button (Esc / backdrop still close unless closable=false). */
    hideClose?: boolean;
    /** Stretch body area to fill panel (no padding). Useful for full-bleed content like diff tables. */
    bodyFlush?: boolean;
    /** If true, the body is not scrollable; child content owns its own scrolling. */
    scrollOwn?: boolean;
    /**
     * v3.7.0 review-round fix (finding #11): trap Tab/Shift+Tab focus
     * inside the panel, wrapping at the ends. Escape hatch for a modal that
     * embeds something that must own its own Tab handling in a way the
     * generic trap can't anticipate.
     */
    trapFocus?: boolean;
    /**
     * v3.7.0 review-round fix (finding #11): focus the panel itself on
     * mount. Set to `false` for a modal that already self-focuses one of
     * its own inputs from its own `onMounted` (that self-focus runs AFTER
     * this component's synchronous `onMounted`, Vue fires a child's
     * `mounted` before its parent's, so leaving `autoFocus` at its
     * default `true` would still be harmless, but the prop exists so a
     * modal can opt out explicitly and document its own focus target).
     */
    autoFocus?: boolean;
  }>(),
  {
    title: "",
    subtitle: "",
    size: "md",
    position: "center",
    closable: true,
    role: "dialog",
    ariaLabel: "",
    hideHeader: false,
    hideClose: false,
    bodyFlush: false,
    scrollOwn: false,
    trapFocus: true,
    autoFocus: true,
  }
);

const emit = defineEmits<{
  (e: "close"): void;
}>();

const { t } = useI18n();

/** The workspace's marker: null in the classic interface, which provides nothing. */
const scope = inject(MODAL_SCOPE_KEY, null);
/** A rail window shown in a workspace pane: inline, with no dialog semantics. */
const embedded = scope === "embedded";
// A dialog opened from inside an embedded window is a real modal again (with the workspace frame).
if (embedded) provide(MODAL_SCOPE_KEY, "modal");

const slots = useSlots();
/** Anything but comments (each `v-if` false leaves one), inside fragments too. */
const drawsSomething = (nodes: VNode[]): boolean =>
  nodes.some((n) => n.type !== Comment && (n.type !== Fragment || drawsSomething(n.children as VNode[])));
/** Embedded: the header actions draw something, so the strip is worth showing. */
const hasHeaderActions = () => drawsSomething(slots["header-actions"]?.() ?? []);

const sizeClass = computed(() => `base-modal--${props.size}`);
const positionClass = computed(() => `base-modal-overlay--${props.position}`);

function requestClose() {
  if (!props.closable) return;
  emit("close");
}

function onBackdropClick() {
  if (!embedded) requestClose();
}

const overlayRef = ref<HTMLElement | null>(null);
/** Another modal opened over this one: Escape is its own. */
function isCovered(): boolean {
  const all = document.querySelectorAll(".base-modal-overlay");
  return all.length > 1 && all[all.length - 1] !== overlayRef.value;
}

function onKeyDown(e: KeyboardEvent) {
  if (e.key === "Escape" && !isCovered()) {
    e.stopPropagation();
    requestClose();
  }
}

// v3.7.0 review-round fix (finding #11): focus trap, initial focus, focus
// restore. See docs/superpowers/plans/2026-08-19-v3.7.0-commit-review-review-fixes.md,
// Task 11, for the full design rationale (nested modals, CodeMirror/terminal).
const panelRef = ref<HTMLElement | null>(null);
let previouslyFocused: HTMLElement | null = null;

/**
 * Bubble-phase `keydown` listener on the PANEL element (not `window`, unlike
 * the Escape handler above): nested modals (e.g. `askConfirm` layered over
 * another modal) each get their own trap, and only the one that actually
 * contains focus reacts. An inner component that owns Tab itself
 * (CodeMirror indent, the integrated terminal) runs first in the bubble phase, so
 * this bails on `e.defaultPrevented`.
 */
function onPanelKeyDown(e: KeyboardEvent) {
  if (e.key !== "Tab" || !props.trapFocus || embedded || e.defaultPrevented) return;
  const panel = panelRef.value;
  if (!panel) return;

  const focusables = focusableWithin(panel);
  if (focusables.length === 0) {
    // Nothing to wrap between. Keep focus pinned on the panel itself.
    e.preventDefault();
    panel.focus();
    return;
  }

  const target = nextTrapTarget(focusables, document.activeElement, e.shiftKey);
  if (target) {
    e.preventDefault();
    target.focus();
  }
  // target === null means `active` is a middle element: the browser's own
  // default Tab behavior already moves focus correctly, so this is a no-op.
}

onMounted(() => {
  // No window Esc, no focus steal or restore inside a pane.
  if (embedded) return;
  window.addEventListener("keydown", onKeyDown);

  // Synchronous, NOT wrapped in `nextTick`: Vue fires a child's `mounted`
  // before its parent's, and several modals self-focus an input from their
  // OWN `onMounted` + `nextTick` (AiTaskNameModal.vue, CloneModal.vue,
  // ForkModal.vue, FolderPicker.vue's own overlay opened from CloneModal).
  // A `nextTick` here would run in the same microtask flush and could win
  // the race against, or after, those, clobbering their explicit input
  // focus. Doing this synchronously means it always happens BEFORE the
  // parent component's own `onMounted` runs, so a parent's `nextTick`-deferred
  // input focus always wins over this panel focus, exactly like before this
  // fix existed.
  previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  if (props.autoFocus) panelRef.value?.focus();
});

onUnmounted(() => {
  if (embedded) return;
  window.removeEventListener("keydown", onKeyDown);
  if (previouslyFocused && document.contains(previouslyFocused)) {
    previouslyFocused.focus();
  }
});
</script>

<template>
  <Teleport to="body" :disabled="embedded">
    <div
      ref="overlayRef"
      :class="embedded ? 'base-modal-inline' : ['base-modal-overlay', positionClass, { 'ws-modal': scope === 'modal' }]"
      @click.self="onBackdropClick"
    >
      <div
        ref="panelRef"
        class="base-modal"
        :class="[sizeClass, { 'ws-modal': scope === 'modal' }]"
        :role="embedded ? undefined : role"
        :aria-modal="embedded ? undefined : 'true'"
        :aria-label="embedded ? undefined : ariaLabel || title || undefined"
        tabindex="-1"
        @keydown="onPanelKeyDown"
      >
        <!-- Embedded: the pane draws the title, the icon and ✕; a subtitle or header actions stay. A caller's #header slot is not supported here (the pane draws the head). -->
        <header v-if="!hideHeader && (!embedded || subtitle || hasHeaderActions())" class="base-modal__header">
          <slot name="header">
            <div class="base-modal__titleblock">
              <slot v-if="!embedded" name="title-icon" />
              <div class="base-modal__titles">
                <h2 v-if="title && !embedded" class="base-modal__title">{{ title }}</h2>
                <p v-if="subtitle" class="base-modal__subtitle">{{ subtitle }}</p>
              </div>
            </div>
          </slot>
          <slot name="header-actions" />
          <ModalCloseButton v-if="!hideClose && !embedded" @click="requestClose" />
        </header>

        <!-- Optional toolbar slot between header and body -->
        <div v-if="$slots.toolbar" class="base-modal__toolbar">
          <slot name="toolbar" />
        </div>

        <!-- Body -->
        <div
          class="base-modal__body"
          :class="{
            'base-modal__body--flush': bodyFlush,
            'base-modal__body--scroll-own': scrollOwn,
          }"
        >
          <slot />
        </div>

        <!-- Footer -->
        <footer v-if="$slots.footer" class="base-modal__footer">
          <slot name="footer" />
        </footer>
      </div>
    </div>
  </Teleport>
</template>

<style scoped>
/* ─── Overlay ───────────────────────────────────────── */
.base-modal-overlay {
  position: fixed;
  inset: 0;
  z-index: 100;
  background: var(--color-overlay);
  backdrop-filter: blur(4px);
  display: flex;
  justify-content: center;
  animation: bm-fade-in var(--transition-base) ease;
}

.base-modal-overlay--center { align-items: center; }
.base-modal-overlay--top {
  align-items: flex-start;
  padding-top: 12vh;
}

@keyframes bm-fade-in {
  from { opacity: 0; }
  to   { opacity: 1; }
}

/* ─── Panel ────────────────────────────────────────── */
.base-modal {
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-2xl);
  box-shadow: var(--shadow-xl);
  max-height: 85vh;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  animation: bm-slide-in var(--transition-slow) ease;
}

/* v3.7.0 review-round fix (finding #11): the panel is `tabindex="-1"` so it
   is programmatically focusable (initial focus, empty-focusable-set fallback);
   suppress the focus ring that would otherwise draw on the whole panel.
   A single class + pseudo-class, does not touch `.bm-btn` (AGENTS.md). */
.base-modal:focus { outline: none; }

.base-modal--sm   { width: min(400px, 92vw); }
.base-modal--md   { width: min(520px, 92vw); }
.base-modal--lg   { width: min(640px, 92vw); }
.base-modal--2x   { width: min(800px, 92vw); }
.base-modal--xl   { width: min(960px, 94vw); max-height: 92vh; }
.base-modal--full { width: min(1200px, 94vw); max-height: 92vh; }

/* screen: covers the whole window, like HelpView. No card chrome; the
   header adopts HelpView's compact app-bar look. */
.base-modal--screen {
  width: 100vw;
  height: 100vh;
  max-height: none;
  border: none;
  border-radius: 0;
  box-shadow: none;
  background: var(--color-bg);
}
.base-modal--screen .base-modal__header {
  min-height: var(--header-height, 48px);
  padding: 0 var(--space-6, 20px);
  background: var(--color-bg-secondary);
  flex-shrink: 0;
}
.base-modal--screen .base-modal__title {
  font-size: var(--font-size-2xl);
  font-weight: var(--font-weight-bold);
}

@keyframes bm-slide-in {
  from { opacity: 0; transform: translateY(-10px) scale(0.98); }
  to   { opacity: 1; transform: translateY(0) scale(1); }
}

/* ─── Header ───────────────────────────────────────── */
.base-modal__header {
  display: flex;
  align-items: center;
  gap: var(--space-4);
  padding: var(--space-5) var(--space-7);
  border-bottom: 1px solid var(--color-border);
}

.base-modal__titleblock {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: var(--space-4);
}

.base-modal__titles {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.base-modal__title {
  margin: 0;
  font-size: var(--font-size-xl);
  font-weight: var(--font-weight-semibold);
  letter-spacing: -0.01em;
  color: var(--color-text);
  line-height: 1.25;
}

.base-modal__subtitle {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
  line-height: 1.35;
}

/* ─── Toolbar (optional strip between header and body) ─ */
.base-modal__toolbar {
  padding: var(--space-4) var(--space-7);
  border-bottom: 1px solid var(--color-border);
  background: var(--color-bg);
}

/* ─── Body ─────────────────────────────────────────── */
.base-modal__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-6) var(--space-7);
}

.base-modal__body--flush { padding: 0; }

/* scroll-own: body relinquishes its own scroll and becomes a
   vertical flex container so children can claim the remaining space
   with `flex: 1` and stick to edges with `flex-shrink: 0`. Typical use
   is a scrollable region + a sticky legend/footer strip. */
.base-modal__body--scroll-own {
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

/* ─── Footer ───────────────────────────────────────── */
.base-modal__footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-3);
  padding: var(--space-5) var(--space-7);
  border-top: 1px solid var(--color-border);
  background: var(--color-bg);
}
</style>

<!-- Non-scoped helpers: canonical button styles usable from modal footer slots
     and title-icon slots (slot content can't reliably receive scoped attributes).
     Kept at (0,1,0) specificity so modifier classes can win without !important. -->
<style>
/* ── Title icon pill ── */
.bm-title-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  border-radius: var(--radius-pill);
  background: var(--color-accent-soft, rgba(124, 58, 237, 0.14));
  color: var(--color-accent);
  flex-shrink: 0;
}

.bm-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-6);
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-medium);
  line-height: 1;
  cursor: pointer;
  background: transparent;
  color: var(--color-text);
  transition:
    background var(--transition-fast),
    color var(--transition-fast),
    border-color var(--transition-fast),
    box-shadow var(--transition-fast),
    transform var(--transition-fast);
}

.bm-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.bm-btn--ghost {
  color: var(--color-text-muted);
  border-color: var(--color-border);
}
.bm-btn--ghost:hover:not(:disabled) {
  color: var(--color-text);
  background: var(--color-bg-tertiary);
}

.bm-btn--primary {
  background: var(--color-accent);
  color: var(--color-accent-text);
  border-color: var(--color-accent);
  box-shadow: 0 1px 0 rgba(0, 0, 0, 0.08), 0 4px 10px rgba(124, 58, 237, 0.22);
}
.bm-btn--primary:hover:not(:disabled) {
  background: var(--color-accent-hover);
  border-color: var(--color-accent-hover);
  transform: translateY(-1px);
  box-shadow: 0 2px 0 rgba(0, 0, 0, 0.08), 0 8px 16px rgba(124, 58, 237, 0.28);
}
.bm-btn--primary:active:not(:disabled) {
  transform: translateY(0);
}

.bm-btn--danger {
  background: var(--color-danger);
  color: #ffffff;
  border-color: var(--color-danger);
  box-shadow: 0 1px 0 rgba(0, 0, 0, 0.08), 0 4px 10px rgba(220, 38, 38, 0.22);
}
.bm-btn--danger:hover:not(:disabled) {
  filter: brightness(1.05);
  transform: translateY(-1px);
  box-shadow: 0 2px 0 rgba(0, 0, 0, 0.08), 0 8px 16px rgba(220, 38, 38, 0.28);
}
.bm-btn--danger:active:not(:disabled) {
  transform: translateY(0);
}

/* Disabled override for primary/danger — opacity: 0.5 alone reads weakly
   on saturated backgrounds (especially in light mode the violet stays
   very legible). Replace with a fully neutral state: muted bg + muted
   text + no shadow. opacity: 1 to override the parent .bm-btn:disabled.
   Specificity is (0,2,0) — matches .bm-btn:disabled, so order in source
   is what wins; declared after to take effect.
   Keep at the same (0,2,0) flat layer as other modifiers — never prefix
   with .base-modal__footer or the override silently loses. */
.bm-btn--primary:disabled,
.bm-btn--danger:disabled,
.bm-btn--ghost:disabled {
  background: var(--color-bg-tertiary);
  color: var(--color-text-muted);
  border-color: var(--color-border);
  box-shadow: none;
  opacity: 1;
}
</style>
