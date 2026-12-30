<script setup lang="ts">
/** The advent card of the home page (24 November to 25 December, browser side only). */
import { onMounted, ref } from 'vue'
import { ADVENT_INDEX_PATH, adventHomeCard, resolveNow, type AdventHomeCard } from './advent-state'
import AdventSnow from './AdventSnow.vue'

const adventCard = ref<AdventHomeCard | null>(null)
onMounted(() => { adventCard.value = adventHomeCard(resolveNow(location.search, new Date())) })

const ADVENT_CMD = 'gitwand advent'
const adventCopied = ref(false)
async function copyAdvent() {
  try {
    await navigator.clipboard.writeText(ADVENT_CMD)
    adventCopied.value = true
    setTimeout(() => { adventCopied.value = false }, 1800)
  } catch {
    /* clipboard unavailable: the text can still be selected */
  }
}
</script>

<template>
  <div v-if="adventCard" class="advent-home">
    <section class="nc-advent" aria-labelledby="nc-advent-title">
      <AdventSnow />
      <div class="nc-advent__text">
        <span class="nc-eyebrow nc-eyebrow--sm">Git Advent Calendar 🎄</span>
        <h2 id="nc-advent-title" class="nc-advent__title">24 little-known git commands, one a day until Christmas.</h2>
        <p class="nc-advent__body">Each door solves a real problem, with a GitWand tip. Open it on the site, or right in your terminal.</p>
      </div>
      <div v-if="adventCard.kind === 'teaser'" class="nc-advent__teaser">
        <span class="nc-advent__teaser-label">The first door opens in</span>
        <span class="nc-advent__count">
          <span class="nc-advent__count-n">{{ adventCard.daysLeft }}</span>
          {{ adventCard.daysLeft === 1 ? 'day' : 'days' }}
        </span>
        <span class="nc-advent__note">December 1, Paris time</span>
        <a class="nc-btn nc-btn--ghost" :href="ADVENT_INDEX_PATH">Peek at the calendar →</a>
      </div>
      <div v-else class="nc-advent__actions">
        <a class="nc-btn nc-btn--primary" :href="ADVENT_INDEX_PATH">{{ adventCard.cta }}</a>
        <button class="nc-cmd" type="button" @click="copyAdvent" :aria-label="`Copy ${ADVENT_CMD}`">
          <span class="nc-cmd__prompt">$</span>
          <code>{{ ADVENT_CMD }}</code>
          <span class="nc-cmd__hint">{{ adventCopied ? 'Copied' : 'Copy' }}</span>
        </button>
        <p class="nc-advent__note">No CLI yet? <code>npx @gitwand/cli advent</code></p>
      </div>
    </section>
  </div>
</template>

<style scoped>
.advent-home { padding: 0 0 40px; }
.nc-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  border-radius: var(--nc-radius-md);
  font-weight: 500;
  text-decoration: none;
  transition: transform 0.18s var(--nc-ease), border-color 0.18s var(--nc-ease),
    background 0.18s var(--nc-ease), box-shadow 0.18s var(--nc-ease);
}
.nc-btn--primary {
  padding: 14px 24px;
  font-size: 16px;
  color: var(--nc-accent-100);
  border: 1px solid var(--nc-accent-300);
  background: color-mix(in srgb, var(--nc-accent-800) 72%, transparent);
  box-shadow: var(--nc-glow);
}
.nc-btn--primary:hover {
  background: color-mix(in srgb, var(--nc-accent-700) 88%, transparent);
  transform: translateY(-1px);
}
.nc-btn--ghost {
  align-self: flex-start;
  padding: 9px 14px;
  font-size: 14.5px;
  color: var(--nc-neutral-300);
  border: 1px solid var(--nc-neutral-700);
  background: transparent;
}
.nc-btn--ghost:hover { border-color: var(--nc-accent-500); color: var(--nc-accent-200); }

.nc-advent {
  position: relative;
  overflow: hidden;
  display: grid;
  grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr);
  gap: 32px;
  align-items: center;
  padding: 28px;
  /* Rotating border: an opaque fill on the padding box over a turning conic gradient. */
  border: 2px solid transparent;
  border-radius: var(--nc-radius-lg);
  background:
    linear-gradient(var(--nc-surface), var(--nc-surface)) padding-box,
    conic-gradient(
      from var(--nc-advent-angle),
      var(--nc-neutral-800) 0deg,
      var(--nc-neutral-800) 180deg,
      var(--nc-accent) 260deg,
      var(--nc-accent-300) 320deg,
      #fff 335deg,
      var(--nc-accent) 350deg,
      var(--nc-neutral-800) 360deg
    ) border-box;
  box-shadow: var(--nc-glow-soft);
  animation: nc-advent-spin 6s linear infinite;
}
@property --nc-advent-angle {
  syntax: '<angle>';
  inherits: false;
  initial-value: 0deg;
}
@keyframes nc-advent-spin {
  to { --nc-advent-angle: 360deg; }
}
@media (prefers-reduced-motion: reduce) {
  .nc-advent { animation: none; }
}
.nc-advent__text,
.nc-advent__actions { position: relative; }
.nc-advent__text { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.nc-advent__title {
  margin: 0;
  font-size: clamp(22px, 2.4vw, 28px);
  line-height: 1.15;
  font-weight: var(--nc-weight-title);
  letter-spacing: -0.02em;
  color: var(--nc-accent-100);
}
.nc-advent__body { margin: 0; font-size: 15.5px; line-height: 1.55; color: var(--nc-neutral-300); max-width: 48ch; }
.nc-advent__actions { display: flex; flex-direction: column; align-items: flex-start; gap: 12px; min-width: 0; }
.nc-advent__teaser { position: relative; display: flex; flex-direction: column; align-items: flex-start; gap: 8px; min-width: 0; }
.nc-advent__teaser-label {
  font-family: var(--nc-font-mono);
  font-size: 11px;
  letter-spacing: 0.12em;
  text-transform: uppercase;
  color: var(--nc-neutral-400);
}
.nc-advent__count {
  display: flex;
  align-items: baseline;
  gap: 10px;
  font-size: 20px;
  color: var(--nc-neutral-300);
}
.nc-advent__count-n {
  font-size: clamp(48px, 5vw, 64px);
  line-height: 1;
  font-weight: var(--nc-weight-title);
  letter-spacing: -0.03em;
  color: var(--nc-accent-100);
  font-variant-numeric: tabular-nums;
}
.nc-advent__teaser .nc-btn--ghost { margin-top: 6px; }
.nc-advent__note { margin: 0; font-size: 13px; color: var(--nc-neutral-400); }
.nc-advent__note code { font-family: var(--nc-font-mono); color: var(--nc-neutral-300); background: none; padding: 0; }
@media (max-width: 760px) {
  .nc-advent { grid-template-columns: 1fr; gap: 20px; padding: 22px; }
}
.nc-cmd {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 13px 10px 13px 14px;
  font-family: var(--nc-font-mono);
  font-size: 13px;
  color: var(--nc-neutral-300);
  background: var(--nc-surface);
  border: 1px solid var(--nc-neutral-700);
  border-radius: 9px;
  cursor: pointer;
  transition: border-color 0.18s var(--nc-ease);
}
.nc-cmd:hover { border-color: var(--nc-accent-500); }
.nc-cmd code { font: inherit; background: none; color: inherit; padding: 0; }
.nc-cmd__prompt { color: var(--nc-accent-300); }
.nc-cmd__hint {
  color: var(--nc-neutral-400);
  border-left: 1px solid var(--nc-neutral-800);
  padding-left: 10px;
  min-width: 5ch;
  text-align: left;
}
</style>
