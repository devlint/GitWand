<script lang="ts">
// Re-exported for the workspace shell, which loads them from this chunk
// (workspace/terminalChunk.ts): a second static importer would split them into
// a chunk of their own, and the main chunk would grow by its name.
export { default as TerminalSurface } from "./terminal/TerminalSurface.vue";
export { default as AgentIcon } from "./AgentIcon.vue";
</script>

<script setup lang="ts">
/**
 * The classic terminal overlay: floating / bottom / fullscreen chrome around
 * one `TerminalSurface` (tabs, terminals, search) listed under `repoPath`.
 */
import { ref, computed, onMounted } from "vue";
import type { TerminalTabType } from "../composables/useTerminalSessions";
import { useI18n } from "../composables/useI18n";
import { useSettings } from "../composables/useSettings";
import { useDraggableResizable } from "../composables/useDraggableResizable";
import TerminalSurface from "./terminal/TerminalSurface.vue";

defineProps<{ repoPath: string }>();
const emit = defineEmits<{
  (e: "close"): void;
  (e: "open-sessions"): void;
  (e: "new-ai-task"): void;
  (e: "launch-error", type: TerminalTabType, err: unknown): void;
}>();
const { t } = useI18n();
const { settings, saveSettings } = useSettings();

const tpRef = ref<HTMLElement | null>(null);

// Layout mode is driven by settings (set from the dock context menu).
//  - "fullscreen" fills the app-body area (project list / header stay visible).
//  - "bottom" is a full-width strip that pushes the content up.
//  - "floating" is the resizable/movable overlay (default).
const mode = computed(() => settings.value.terminalMode);
const fullscreen = computed(() => mode.value === "fullscreen");
const bottom = computed(() => mode.value === "bottom");
// The inline header button toggles fullscreen on/off, restoring the layout that
// was active before fullscreen (floating or bottom) on the way out.
function toggleFullscreen() {
  if (fullscreen.value) {
    settings.value.terminalMode = settings.value.terminalPrevMode;
  } else {
    settings.value.terminalPrevMode = mode.value as "floating" | "bottom";
    settings.value.terminalMode = "fullscreen";
  }
  saveSettings(settings.value);
}

const {
  height, left, width, top,
  isDragging, isResizingX, isResizingL, isResizingBottom, resizingCorner,
  onDragStart, onMoveStart, onResizeXStart, onResizeLeftStart, onResizeBottomStart, onResizeCornerStart,
} = useDraggableResizable({
  panelRef: tpRef,
  keyPrefix: "gitwand-terminal",
  initialHeight: Number(localStorage.getItem("gitwand-terminal-height")) || 260,
  initialLeft: Number(localStorage.getItem("gitwand-terminal-left")) || 16,
  initialWidth: Number(localStorage.getItem("gitwand-terminal-width")) || 0, // 0 = not yet set; initialised on mount
  initialTop: Number(localStorage.getItem("gitwand-terminal-top")) || 0, // 0 = not yet set; initialised on mount
  canMove: () => !bottom.value,
  moveIgnoreSelector: "button, .tp__tab, .tp__rename, .tp__menu",
});

onMounted(() => {
  const parent = tpRef.value?.parentElement;
  if (!width.value) {
    width.value = Math.round((parent?.offsetWidth ?? window.innerWidth) * 0.5);
  }
  if (!top.value) {
    // First open: sit near the bottom, like the old bottom-anchored default.
    const ph = parent?.offsetHeight ?? window.innerHeight;
    top.value = Math.max(8, ph - height.value - 16);
  }
});

const panelStyle = computed(() => {
  if (fullscreen.value) return { inset: "0", height: "auto", left: "0", width: "100%" };
  // Bottom mode: in-flow docked aside (position handled by .tp--bottom) so it
  // reserves layout space and pushes content up. Only the height is dynamic.
  if (bottom.value) return { height: height.value + "px" };
  // Floating: free-positioned overlay — top + left so it floats anywhere, not
  // pinned to the bottom edge. `bottom: auto` clears the base anchor.
  return {
    top:    top.value    + "px",
    bottom: "auto",
    height: height.value + "px",
    left:   left.value   + "px",
    width:  width.value  ? width.value + "px" : "50%",
  };
});
</script>

<template>
  <div
    ref="tpRef"
    class="tp"
    :class="{ 'tp--full': fullscreen, 'tp--bottom': bottom, 'tp--floating': !fullscreen && !bottom }"
    :style="panelStyle"
  >
    <!-- Drag handle — drag upward to grow the panel (height-resizable modes) -->
    <div v-if="!fullscreen" class="tp__drag" :class="{ 'tp__drag--active': isDragging }" @mousedown="onDragStart" />

    <!-- Tab bar + terminals — drag on the tab bar's empty space to move the panel -->
    <TerminalSurface
      :scope="repoPath"
      :cwd="repoPath"
      classic-menu
      @tabs-mousedown="onMoveStart"
      @open-sessions="emit('open-sessions')"
      @new-ai-task="emit('new-ai-task')"
      @launch-error="(type, err) => emit('launch-error', type, err)"
    >
      <template #tabs-end>
        <button
          class="tp__full"
          v-tooltip="fullscreen ? t('terminal.exitFullscreen') : t('terminal.fullscreen')"
          :aria-label="fullscreen ? t('terminal.exitFullscreen') : t('terminal.fullscreen')"
          @click="toggleFullscreen"
        >
          <svg v-if="!fullscreen" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/>
            <line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>
          </svg>
          <svg v-else width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/>
            <line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/>
          </svg>
        </button>
        <button class="tp__hide" v-tooltip="t('terminal.hide')" :aria-label="t('terminal.hide')" @click="emit('close')">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </template>
    </TerminalSurface>

    <!-- Width / corner resize handles — floating mode only (fullscreen and
         bottom modes are width-locked). -->
    <template v-if="!fullscreen && !bottom">
      <!-- Left-edge resize handle -->
      <div
        class="tp__resize-x tp__resize-x--left"
        :class="{ 'tp__resize-x--active': isResizingL }"
        @mousedown="onResizeLeftStart"
      />

      <!-- Right-edge resize handle -->
      <div
        class="tp__resize-x"
        :class="{ 'tp__resize-x--active': isResizingX }"
        @mousedown="onResizeXStart"
      />

      <!-- Bottom-edge resize handle -->
      <div
        class="tp__resize-y tp__resize-y--bottom"
        :class="{ 'tp__resize-y--active': isResizingBottom }"
        @mousedown="onResizeBottomStart"
      />

      <!-- Corner resize handles (width + height together) -->
      <div
        class="tp__corner tp__corner--tl"
        :class="{ 'tp__corner--active': resizingCorner === 'tl' }"
        @mousedown="onResizeCornerStart('tl', $event)"
      />
      <div
        class="tp__corner tp__corner--tr"
        :class="{ 'tp__corner--active': resizingCorner === 'tr' }"
        @mousedown="onResizeCornerStart('tr', $event)"
      />
      <div
        class="tp__corner tp__corner--bl"
        :class="{ 'tp__corner--active': resizingCorner === 'bl' }"
        @mousedown="onResizeCornerStart('bl', $event)"
      />
      <div
        class="tp__corner tp__corner--br"
        :class="{ 'tp__corner--active': resizingCorner === 'br' }"
        @mousedown="onResizeCornerStart('br', $event)"
      />
    </template>
  </div>
</template>

<style scoped>
.tp {
  position: absolute;
  bottom: 0;
  /* left + width are set via :style binding */
  min-width: 300px;
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-xl) var(--radius-xl) 0 0;
  background: color-mix(in srgb, var(--color-bg-tertiary) 88%, transparent);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  border: 1px solid var(--color-border-strong);
  border-bottom: none;
  box-shadow: var(--shadow-xl);
  z-index: 20;
}

.tp__drag {
  height: 5px;
  cursor: ns-resize;
  flex-shrink: 0;
  border-radius: var(--radius-xl) var(--radius-xl) 0 0;
  transition: background 0.15s;
}

.tp__drag:hover,
.tp__drag--active {
  background: transparent;
}

.tp__resize-x {
  position: absolute;
  top: 0;
  right: -4px;
  width: 8px;
  height: 100%;
  cursor: ew-resize;
  border-radius: 0 var(--radius-xl) 0 0;
  z-index: 1;
  transition: background 0.15s;
}

.tp__resize-x--left {
  right: auto;
  left: -4px;
  border-radius: var(--radius-xl) 0 0 0;
}

.tp__resize-x:hover,
.tp__resize-x--active {
  background: transparent;
}

/* Bottom-edge resize handle — grow the panel downward. */
.tp__resize-y {
  position: absolute;
  left: 0;
  width: 100%;
  height: 8px;
  cursor: ns-resize;
  z-index: 1;
  transition: background 0.15s;
}

.tp__resize-y--bottom {
  bottom: -4px;
}

.tp__resize-y:hover,
.tp__resize-y--active {
  background: transparent;
}

/* Corner resize grips — sit above the edge handles so the corner wins. */
.tp__corner {
  position: absolute;
  width: 14px;
  height: 14px;
  z-index: 2;
}

.tp__corner--tl {
  top: -4px;
  left: -4px;
  cursor: nwse-resize;
}

.tp__corner--tr {
  top: -4px;
  right: -4px;
  cursor: nesw-resize;
}

.tp__corner--bl {
  bottom: -4px;
  left: -4px;
  cursor: nesw-resize;
}

.tp__corner--br {
  bottom: -4px;
  right: -4px;
  cursor: nwse-resize;
}

/* The surface's tab bar is this panel's move handle (see onMoveStart). */
.tp :deep(.tp__tabs) {
  cursor: grab;
}

.tp :deep(.tp__tabs:active) {
  cursor: grabbing;
}

/* Fullscreen + hide: identical square buttons, centred in the tab bar and
   nudged up so they read as part of the bar rather than the tabs' baseline. */
.tp__full,
.tp__hide {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  align-self: center;
  position: relative;
  top: -3px;
  width: 30px;
  height: 30px;
  padding: 0;
  border: none;
  background: var(--bg-base, var(--color-bg));
  opacity: 0.7;
  cursor: pointer;
  border-radius: var(--radius-sm);
  color: inherit;
}

.tp__full {
  margin-left: auto;
}

.tp__full:hover,
.tp__hide:hover {
  background: var(--bg-base, var(--color-bg));
  opacity: 0.8;
}

/* Bottom — in-flow full-width docked aside. position:static drops it back into
   the flex flow (overriding the absolute base), so the sibling <main> shrinks
   and the content is pushed up — nothing hidden behind it. Flush chrome: solid
   surface, square corners, a single top border instead of the floating card. */
.tp--bottom {
  position: static;
  width: 100%;
  flex-shrink: 0;
  border: none;
  border-top: 1px solid var(--color-border-strong);
  border-radius: 0;
  background: var(--color-bg-tertiary);
  backdrop-filter: none;
  -webkit-backdrop-filter: none;
  box-shadow: none;
}

.tp--bottom .tp__drag {
  border-radius: 0;
}

/* Bottom mode is docked — the tab bar isn't a move handle. */
.tp--bottom :deep(.tp__tabs),
.tp--bottom :deep(.tp__tabs:active) {
  cursor: default;
}

/* Floating — detached overlay, round all four corners + close the bottom border. */
.tp--floating {
  border-radius: var(--radius-lg);
  border-bottom: 1px solid var(--color-border-strong);
}

/* Fullscreen — fill the app-body; square the top corners. The drag handle is
   hidden in this mode, so add its headroom back to the tab bar (the tab buttons
   sit at top:-2px and would otherwise clip at the panel's top edge). */
.tp--full {
  border-radius: 0;
}

.tp--full :deep(.tp__tabs) {
  padding-top: 6px;
}

.tp--full .tp__drag {
  border-radius: 0;
}
</style>
