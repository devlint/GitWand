<script setup lang="ts">
/** The bars between a task's terminal panes: dragged, moved by the arrow keys, halved by a double click. */
import { onBeforeUnmount, ref } from "vue";
import type { SeparatorFrame } from "../../composables/terminalLayout";

defineProps<{ separators: readonly SeparatorFrame[]; label: string }>();
const emit = defineEmits<{ ratio: [id: number, ratio: number] }>();

/** Each new size resizes the terminals and makes their programs redraw: a few times a second is enough. */
const STEP_MS = 120;
const KEY_STEP_PX = 16;

/** The bar being dragged follows the pointer; the panes follow the bar at `STEP_MS`. */
const drag = ref<{ id: number; from: number; offset: number } | null>(null);
let stop: (() => void) | null = null;

const clamp = (s: SeparatorFrame, r: number) => Math.min(s.max, Math.max(s.min, r));

function start(e: PointerEvent, s: SeparatorFrame) {
  if (e.button !== 0) return;
  stop?.();
  const row = s.dir === "row";
  const at = (ev: PointerEvent) => (row ? ev.clientX : ev.clientY);
  const origin = at(e);
  let wanted = s.ratio;
  let sent = s.ratio;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const send = () => {
    timer = null;
    if (wanted === sent) return;
    sent = wanted;
    emit("ratio", s.id, wanted);
  };
  const move = (ev: PointerEvent) => {
    wanted = clamp(s, s.ratio + (at(ev) - origin) / s.length);
    drag.value = { id: s.id, from: s.ratio, offset: (wanted - s.ratio) * s.length };
    timer ??= setTimeout(send, STEP_MS);
  };
  const end = () => stop?.();
  const cancel = (ev: KeyboardEvent) => {
    if (ev.key !== "Escape") return;
    ev.preventDefault();
    ev.stopPropagation();
    wanted = s.ratio;
    stop?.();
  };
  try {
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  } catch {
    // Best effort: the window listeners below follow the pointer anyway.
  }
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", end);
  window.addEventListener("pointercancel", end);
  window.addEventListener("keydown", cancel, true);
  stop = () => {
    stop = null;
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", end);
    window.removeEventListener("pointercancel", end);
    window.removeEventListener("keydown", cancel, true);
    if (timer) clearTimeout(timer);
    drag.value = null;
    send();
  };
}
onBeforeUnmount(() => stop?.());

function onKey(e: KeyboardEvent, s: SeparatorFrame) {
  const less = s.dir === "row" ? "ArrowLeft" : "ArrowUp";
  const more = s.dir === "row" ? "ArrowRight" : "ArrowDown";
  if (e.key !== less && e.key !== more) return;
  e.preventDefault();
  emit("ratio", s.id, clamp(s, s.ratio + ((e.key === more ? 1 : -1) * KEY_STEP_PX) / s.length));
}

function place(s: SeparatorFrame) {
  // While dragged, from where it was: the panes may already have caught up.
  const d = drag.value?.id === s.id ? drag.value : null;
  const shift = d ? d.offset - (s.ratio - d.from) * s.length : 0;
  const [x, y] = s.dir === "row" ? [s.x + shift, s.y] : [s.x, s.y + shift];
  return { left: `${x}px`, top: `${y}px`, width: `${s.w}px`, height: `${s.h}px` };
}
</script>

<template>
  <div
    v-for="s in separators"
    :key="s.id"
    class="tp-sep"
    :class="[`tp-sep--${s.dir}`, { 'tp-sep--drag': drag?.id === s.id }]"
    :style="place(s)"
    role="separator"
    tabindex="0"
    :aria-orientation="s.dir === 'row' ? 'vertical' : 'horizontal'"
    :aria-label="label"
    :aria-valuenow="Math.round(s.ratio * 100)"
    :aria-valuemin="Math.round(s.min * 100)"
    :aria-valuemax="Math.round(s.max * 100)"
    @mousedown.prevent
    @pointerdown="start($event, s)"
    @dblclick="emit('ratio', s.id, 0.5)"
    @keydown="onKey($event, s)"
  />
</template>

<style scoped>
.tp-sep {
  position: absolute;
  z-index: 2;
  touch-action: none;
  outline: none;
}
.tp-sep--row {
  cursor: col-resize;
}
.tp-sep--col {
  cursor: row-resize;
}
.tp-sep::after {
  content: "";
  position: absolute;
  border-radius: 1px;
  background: transparent;
}
.tp-sep--row::after {
  inset: 0 3px;
}
.tp-sep--col::after {
  inset: 3px 0;
}
.tp-sep:hover::after,
.tp-sep:focus-visible::after,
.tp-sep--drag::after {
  background: var(--ws-accent, var(--color-accent));
}
</style>
