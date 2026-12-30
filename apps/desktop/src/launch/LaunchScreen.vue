<script lang="ts">
export interface LaunchAnswer {
  mode: "classic" | "workspace";
  /** Put off: the interface stays as it was. */
  later: boolean;
  /** The toggle was used. */
  picked: boolean;
}
</script>

<script setup lang="ts">
/**
 * LaunchScreen — the first thing GitWand 4 shows, once. GitWand's own history
 * forks at the bottom of the window: one lane per interface, the chosen one
 * lit. The toggle is the one found later in the app, so using it here is
 * learning where it is.
 */
import { computed, onMounted, ref } from "vue";
import InterfaceToggle from "../components/InterfaceToggle.vue";
import { useI18n } from "../composables/useI18n";
import { useTheme } from "../composables/useTheme";
import type { LaunchProfile } from "../utils/launchChoice";
import { tw } from "../utils/workspaceStrings";
import LaunchPreview from "./LaunchPreview.vue";

const props = defineProps<{ profile: LaunchProfile }>();
const emit = defineEmits<{ done: [answer: LaunchAnswer] }>();
const { t } = useI18n();
useTheme();

const mode = ref<"classic" | "workspace">("workspace");
const leaving = ref(false);
const title = ref<HTMLElement | null>(null);
let picked = false;

const intro = computed(() => tw(({ new: "launch.introNew", update: "launch.introUpdate", already: "launch.introAlready" } as const)[props.profile]));
const points = computed(() =>
  mode.value === "workspace"
    ? ([tw("launch.workspace1"), tw("launch.workspace2"), tw("launch.workspace3")])
    : ([tw("launch.classic1"), tw("launch.classic2"), tw("launch.classic3")]),
);

function pick(m: "classic" | "workspace") {
  picked = true;
  mode.value = m;
}

const LEAVE_MS = 240;
function finish(later: boolean) {
  if (leaving.value) return;
  leaving.value = true;
  const answer = { mode: mode.value, later, picked };
  const still = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  setTimeout(() => emit("done", answer), still ? 0 : LEAVE_MS);
}

onMounted(() => title.value?.focus({ preventScroll: true }));
</script>

<template>
  <main class="launch" :class="[`launch--${mode}`, { 'launch--leaving': leaving }]" @keydown.esc="profile === 'update' && finish(true)">
    <section class="launch__text">
      <p class="launch__brand">
        <svg viewBox="66 90 380 332" width="30" height="26" aria-hidden="true">
          <path d="M76 256 166 100H346L436 256H346L301 186H211L166 256Z" fill="#8B5CF6" />
          <path d="M436 256 346 412 301 326 346 256Z" fill="#4C1D95" />
          <path d="M76 256H166L211 326 166 412Z" fill="#6D28D9" />
          <path d="M166 412H346L301 326H211Z" fill="#5B21B6" />
        </svg>
        GitWand 4
      </p>
      <h1 ref="title" class="launch__title" tabindex="-1">{{ tw("launch.title") }}</h1>
      <p class="launch__intro">{{ intro }}</p>
      <Transition name="launch-swap" mode="out-in">
        <ul :key="mode" class="launch__points">
          <li v-for="p in points" :key="p">{{ p }}</li>
        </ul>
      </Transition>
      <div class="launch__actions">
        <button type="button" class="btn btn--primary" @click="finish(false)">
          {{ tw(mode === "workspace" ? "launch.openWorkspace" : "launch.openClassic") }}
        </button>
        <button v-if="profile === 'update'" type="button" class="btn btn--ghost" @click="finish(true)">{{ tw("launch.later") }}</button>
      </div>
    </section>

    <section class="launch__stage">
      <div class="launch__pick">
        <InterfaceToggle :mode="mode" @pick="pick" />
        <span class="launch__hint">{{ tw("launch.switchHint") }}</span>
      </div>
      <Transition name="launch-stage" mode="out-in">
        <LaunchPreview :key="mode" :mode="mode" />
      </Transition>
    </section>

    <!-- GitWand's own graph: 3.x, then the two interfaces. -->
    <svg class="launch__graph" viewBox="0 0 1600 150" preserveAspectRatio="xMinYMid slice" aria-hidden="true">
      <path class="trunk" pathLength="1" d="M0 92H232" />
      <path class="lane lane--classic" pathLength="1" d="M232 92C276 92 276 126 320 126H1600" />
      <path class="lane lane--workspace" pathLength="1" d="M232 92C276 92 276 48 320 48H1600" />
      <path class="lane lane--workspace lane--task" pathLength="1" d="M560 48C592 48 592 20 624 20H900C932 20 932 48 964 48" />
      <path class="lane lane--workspace lane--task" pathLength="1" d="M680 48C712 48 712 76 744 76H1080C1112 76 1112 48 1144 48" />
      <g class="trunk-dots"><circle cx="64" cy="92" r="5" /><circle cx="148" cy="92" r="5" /><circle cx="232" cy="92" r="6" /></g>
      <g class="dots dots--classic"><circle cx="470" cy="126" r="5" /><circle cx="820" cy="126" r="5" /><circle cx="1240" cy="126" r="5" /></g>
      <g class="dots dots--workspace">
        <circle cx="470" cy="48" r="5" /><circle cx="700" cy="20" r="5" /><circle cx="820" cy="20" r="5" /><circle cx="860" cy="76" r="5" /><circle cx="1000" cy="76" r="5" /><circle cx="1144" cy="48" r="6" />
      </g>
      <text x="64" y="118">3.x</text>
      <text class="name name--workspace" x="334" y="38">{{ t("header.interfaceWorkspace") }}</text>
      <text class="name name--classic" x="334" y="116">{{ t("header.interfaceClassic") }}</text>
    </svg>
  </main>
</template>

<style scoped>
.launch {
  position: fixed;
  inset: 0;
  display: grid;
  grid-template-columns: minmax(300px, 5fr) 7fr;
  grid-template-rows: minmax(0, 1fr) clamp(96px, 17vh, 150px);
  column-gap: clamp(28px, 5vw, 84px);
  padding-left: clamp(28px, 5vw, 84px);
  overflow: hidden;
  background: var(--color-bg);
  color: var(--color-text);
  transition: opacity 0.24s ease;
}
.launch--leaving {
  opacity: 0;
}
.launch__text {
  align-self: center;
  min-width: 0;
  padding-top: 24px;
}
.launch__brand {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 clamp(16px, 4vh, 36px);
  font-size: 15px;
  font-weight: 600;
}
.launch__title {
  margin: 0;
  font-size: clamp(30px, 3.9vw, 58px);
  font-weight: 700;
  line-height: 1.04;
  letter-spacing: -0.03em;
  white-space: pre-line;
  outline: none;
}
.launch__intro {
  margin: 18px 0 0;
  max-width: 42ch;
  font-size: 15px;
  line-height: 1.5;
  color: var(--color-text-muted);
}
.launch__points {
  display: grid;
  align-content: start;
  gap: 9px;
  min-height: 132px;
  margin: 20px 0 0;
  padding: 0;
  list-style: none;
  max-width: 44ch;
  font-size: 14px;
  line-height: 1.4;
}
.launch__points li {
  position: relative;
  padding-left: 20px;
}
/* A commit on its lane. */
.launch__points li::before {
  content: "";
  position: absolute;
  left: 0;
  top: 0.4em;
  width: 8px;
  height: 8px;
  border: 2px solid var(--color-accent);
  border-radius: 50%;
}
.launch__points li:not(:last-child)::after {
  content: "";
  position: absolute;
  left: 5px;
  top: calc(0.4em + 12px);
  bottom: calc(-0.4em - 9px);
  width: 2px;
  background: var(--color-accent-soft);
}
.launch__actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin-top: 22px;
  font-size: 14px;
}
.launch__stage {
  align-self: center;
  min-width: 0;
  padding-top: 24px;
}
.launch__pick {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-bottom: 14px;
}
.launch__hint {
  font-size: 12px;
  color: var(--color-text-muted);
}
.launch__graph {
  grid-column: 1 / -1;
  width: calc(100% + clamp(28px, 5vw, 84px));
  height: 100%;
  margin-left: calc(-1 * clamp(28px, 5vw, 84px));
}
.launch__graph path {
  fill: none;
  stroke-width: 3;
  stroke-linecap: round;
  stroke-dasharray: 1;
  animation: launch-draw 1.1s 0.15s cubic-bezier(0.3, 0, 0.2, 1) backwards;
}
.launch__graph .trunk {
  stroke: var(--color-text-subtle);
  animation-duration: 0.4s;
  animation-delay: 0s;
}
.lane,
.dots circle,
.name {
  transition: stroke 0.35s, fill 0.35s, opacity 0.35s;
}
.launch__graph .lane {
  stroke: var(--color-border-strong);
}
.launch__graph .lane--task {
  animation-delay: 0.7s;
}
.launch__graph circle {
  fill: var(--color-bg);
  stroke: var(--color-border-strong);
  stroke-width: 3;
}
.launch__graph .trunk-dots circle {
  stroke: var(--color-text-subtle);
}
.launch__graph text {
  font: 600 13px var(--font-sans);
  fill: var(--color-text-muted);
  text-anchor: middle;
}
.launch__graph .name {
  text-anchor: start;
}
.launch--workspace .lane--workspace,
.launch--workspace .dots--workspace circle,
.launch--classic .lane--classic,
.launch--classic .dots--classic circle {
  stroke: var(--color-accent);
}
.launch--workspace .name--workspace,
.launch--classic .name--classic {
  fill: var(--color-text);
}
.launch--classic .lane--task {
  opacity: 0.45;
}
@keyframes launch-draw {
  from { stroke-dashoffset: 1; }
}
.launch-swap-enter-active,
.launch-swap-leave-active {
  transition: opacity 0.14s;
}
.launch-swap-enter-from,
.launch-swap-leave-to {
  opacity: 0;
}
.launch-stage-enter-active {
  transition: opacity 0.28s, transform 0.42s cubic-bezier(0.2, 0.8, 0.2, 1);
}
.launch-stage-leave-active {
  transition: opacity 0.14s;
}
.launch-stage-enter-from {
  opacity: 0;
  transform: translateX(28px);
}
.launch-stage-leave-to {
  opacity: 0;
}
@media (max-width: 900px), (max-height: 660px) {
  .launch__hint { display: none; }
  .launch__points { margin-top: 14px; gap: 6px; font-size: 13px; }
  .launch__intro { margin-top: 12px; font-size: 14px; }
}
@media (prefers-reduced-motion: reduce) {
  .launch,
  .launch *,
  .launch__graph path {
    animation: none;
    transition: none;
  }
}
</style>
