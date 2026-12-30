<script setup lang="ts">
/**
 * The hero of the home page: the sketch of the Workspace on one side of a hem,
 * the app itself on the other. The pointer, or the slider, pulls the hem.
 */
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { HEM, SHOT, SKETCH, VIEW, hemLine, side } from './sketch'
import type { HomeStrings } from './strings'

defineProps<{ s: HomeStrings }>()

const wanted = ref(HEM.start)
const shown = ref(HEM.start)
let frame = 0
let still = false
const percent = computed(() => Math.round((wanted.value / HEM.max) * 100))

function settle() {
  const gap = wanted.value - shown.value
  if (still || Math.abs(gap) < 0.5) {
    shown.value = wanted.value
    frame = 0
    return
  }
  shown.value += gap * 0.14
  frame = requestAnimationFrame(settle)
}
function pull(x: number) {
  wanted.value = Math.min(HEM.max, Math.max(HEM.min, x))
  if (!frame) frame = requestAnimationFrame(settle)
}
function onRange(e: Event) {
  pull((Number((e.target as HTMLInputElement).value) / 100) * HEM.max)
}
function onPointer(e: PointerEvent) {
  if (e.pointerType !== 'mouse') return
  const box = (e.currentTarget as SVGSVGElement).getBoundingClientRect()
  pull(VIEW.x + ((e.clientX - box.left) / box.width) * VIEW.w)
}
onMounted(() => {
  still = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (still) return
  shown.value = 260
  pull(HEM.start)
})
onBeforeUnmount(() => cancelAnimationFrame(frame))
</script>

<template>
  <figure class="hc">
    <svg class="hc-svg" :viewBox="`${VIEW.x} ${VIEW.y} ${VIEW.w} ${VIEW.h}`" role="img" :aria-label="s.figAlt" @pointermove="onPointer">
      <defs>
        <clipPath id="hc-app"><path :d="side(shown, 'app')" /></clipPath>
        <clipPath id="hc-sketch"><path :d="side(shown, 'sketch')" /></clipPath>
        <clipPath id="hc-frame"><rect x="0" y="0" :width="SHOT.w" :height="SHOT.h" rx="12" /></clipPath>
      </defs>
      <g clip-path="url(#hc-sketch)">
        <template v-for="(k, i) in SKETCH" :key="i">
          <line v-if="k.kind === 'line'" :class="`hc-${k.tone}`" :style="k.w ? { strokeWidth: k.w } : undefined" :x1="k.a[0]" :y1="k.a[1]" :x2="k.a[2]" :y2="k.a[3]" />
          <rect v-else-if="k.kind === 'rect'" :class="`hc-${k.tone}`" :x="k.a[0]" :y="k.a[1]" :width="k.a[2]" :height="k.a[3]" :rx="k.a[4]" />
          <circle v-else :class="`hc-${k.tone}`" :cx="k.a[0]" :cy="k.a[1]" :r="k.a[2]" />
        </template>
      </g>
      <g clip-path="url(#hc-app)">
        <g clip-path="url(#hc-frame)"><image href="/screenshots/workspace-files.webp" :width="SHOT.w" :height="SHOT.h" /></g>
        <rect class="hc-edge" x="0" y="0" :width="SHOT.w" :height="SHOT.h" rx="12" />
      </g>
      <path class="hc-hem" :d="hemLine(shown)" />
      <g class="hc-notes">
        <path d="M154 -32V214" /><text x="100" y="-40">{{ s.noteCollide }}</text>
        <path d="M600 -32V104" /><text x="546" y="-40">{{ s.noteFiles }}</text>
        <path d="M1253 -32V22" /><text x="1300" y="-40" text-anchor="end">{{ s.noteTools }}</text>
      </g>
    </svg>
    <figcaption class="hc-cap">
      <label>
        <span>{{ s.figSketch }}</span>
        <input type="range" min="0" max="100" :value="percent" :aria-label="s.figRange" @input="onRange" />
        <span>{{ s.figApp }}</span>
      </label>
    </figcaption>
  </figure>
</template>

<style scoped>
.hc { margin: 0; }
.hc-svg { display: block; width: 100%; height: auto; cursor: ew-resize; touch-action: pan-y; }
.hc-svg line, .hc-svg rect:not(.hc-edge), .hc-svg circle { fill: none; stroke-width: 1.15; stroke-linecap: round; }
.hc-ink { stroke: var(--nc-neutral-300); }
.hc-faint { stroke: var(--nc-neutral-700); }
.hc-accent { stroke: var(--nc-accent-400); }
.hc-amber { stroke: #fbbf24; }
.hc-green { stroke: #10b981; }
.hc-red { stroke: #f87171; }
.hc-edge { fill: none; stroke: var(--nc-neutral-700); }
.hc-hem { fill: none; stroke: var(--nc-accent-300); stroke-width: 2; stroke-linecap: round; }
.hc-notes text { font: 15px var(--nc-font-sans); fill: var(--nc-neutral-300); }
.hc-notes path { stroke: var(--nc-neutral-500); stroke-width: 0.9; }
.hc-cap label { display: flex; align-items: center; gap: 14px; width: fit-content; max-width: 100%; margin: 4px auto 0; font-size: 0.95rem; color: var(--nc-neutral-300); }
.hc-cap input { width: min(280px, 40vw); height: 44px; accent-color: var(--nc-accent-400); }
.hc-cap input:focus-visible { outline: 2px solid var(--nc-accent-400); outline-offset: 4px; border-radius: 4px; }
/* Unreadable once the drawing is this small; the sections below say the same. */
@media (max-width: 760px) { .hc-notes { display: none; } }
</style>
