<script setup lang="ts">
/**
 * LaunchPreview — a drawing of each interface for the launch screen, in `em`
 * of a font sized on its own width. Decoration: hidden from screen readers,
 * the text beside it says the same. Names in it are examples, not data.
 */
import { tw } from "../utils/workspaceStrings";

defineProps<{ mode: "classic" | "workspace" }>();

const TASKS = [
  { name: "fix-login", agent: "Claude Code", state: "working", on: true },
  { name: "api-tests", agent: "Codex", state: "waiting", on: false },
  { name: "docs-search", agent: "OpenCode", state: "done", on: false },
];
const TERMINAL = [
  ["ask", "> the login form loses the session on refresh"],
  ["dim", "● Read src/auth/session.ts"],
  ["dim", "● Edit src/auth/session.ts  +12 −4"],
  ["run", "● pnpm test auth"],
  ["ok", "  ✓ 48 passed"],
];
const FILES = [["M", "session.ts", true], ["M", "login.vue", false], ["A", "session.test.ts", false], ["D", "legacy.ts", false]] as const;
const DIFF = [
  [" ", "export function restore(id: string) {"],
  ["-", "  return cache.get(id);"],
  ["+", "  const kept = cache.get(id) ?? read(id);"],
  ["+", "  if (kept) touch(kept);"],
  ["+", "  return kept;"],
  [" ", "}"],
  [" ", ""],
  [" ", "export function forget(id: string) {"],
  ["-", "  cache.clear();"],
  ["+", "  cache.delete(id);"],
  [" ", "}"],
];
</script>

<template>
  <div class="pv" aria-hidden="true">
    <div v-if="mode === 'workspace'" class="pv__win pv__win--ws">
      <div class="pv__side">
        <p class="pv__repo"><i>A</i>acme-app</p>
        <div v-for="x in TASKS" :key="x.name" class="pv__task" :class="[`is-${x.state}`, { 'is-on': x.on }]">
          <b>{{ x.name }}</b><span>{{ x.agent }}</span>
        </div>
      </div>
      <div class="pv__main">
        <div class="pv__head">
          <b>fix-login</b>
          <span class="pv__modes"><u>{{ tw("modeSession") }}</u><s>{{ tw("modeFiles") }}</s><s>{{ tw("modeIntegration") }}</s></span>
        </div>
        <div class="pv__term">
          <p v-for="([k, line], i) in TERMINAL" :key="i" :class="`is-${k}`" :style="{ animationDelay: `${0.5 + i * 0.45}s` }">{{ line }}</p>
          <em />
        </div>
      </div>
    </div>
    <div v-else class="pv__win pv__win--cl">
      <div class="pv__tabs"><b>acme-app</b><span>website</span><span>infra</span><i>main</i></div>
      <div class="pv__files">
        <p v-for="[k, name, on] in FILES" :key="name" :class="{ 'is-on': on }"><i :class="`is-${k}`">{{ k }}</i>{{ name }}</p>
        <div class="pv__commit"><span /><span /><b /></div>
      </div>
      <div class="pv__diff">
        <p v-for="([k, line], i) in DIFF" :key="i" :class="{ 'is-add': k === '+', 'is-del': k === '-' }"><i>{{ i + 14 }}</i>{{ line }}</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.pv {
  --p-ground: #111119;
  --p-panel: #1a1a25;
  --p-line: #ffffff14;
  --p-text: #ececf6;
  --p-muted: #9a9ab6;
  --p-soft: #7c3aed33;
  --p-add: #4ade80;
  --p-add-bg: #22c55e1f;
  --p-del: #f87171;
  --p-del-bg: #f871711f;
  --p-work: #60a5fa;
  --p-wait: #fbbf24;
  container-type: inline-size;
  /* Runs off the window's right edge: a window seen in passing. */
  width: 112%;
}
[data-theme="light"] .pv {
  --p-ground: #eceaf5;
  --p-panel: #ffffff;
  --p-line: #dcd8ea;
  --p-text: #1d1b2e;
  --p-muted: #6b6790;
  --p-soft: #7c3aed1f;
  --p-add: #166534;
  --p-add-bg: #22c55e24;
  --p-del: #b91c1c;
  --p-del-bg: #ef444418;
  --p-work: #3b82f6;
  --p-wait: #b45309;
}
.pv__win {
  display: grid;
  height: 56cqw;
  max-height: calc(100vh - 300px);
  min-height: 250px;
  overflow: hidden;
  border: 1px solid var(--p-line);
  border-radius: 14px;
  background: var(--p-ground);
  color: var(--p-text);
  font-size: clamp(9.5px, 1.75cqw, 15px);
  box-shadow: var(--shadow-xl);
}
.pv p { margin: 0; }
.pv i, .pv em { font-style: normal; }
.pv u, .pv s { text-decoration: none; }

.pv__win--ws { grid-template-columns: 17em 1fr; }
.pv__side { padding: 1.6em 1em; }
.pv__repo { display: flex; align-items: center; gap: 0.6em; margin-bottom: 1em !important; font-weight: 600; }
.pv__repo i {
  display: grid;
  place-items: center;
  width: 1.7em;
  height: 1.7em;
  border-radius: 0.45em;
  background: #0f766e;
  color: #fff;
  font-size: 0.85em;
}
.pv__task {
  position: relative;
  display: grid;
  gap: 0.15em;
  margin-left: 0.7em;
  padding: 0.75em 0.9em 0.75em 2em;
  border-left: 2px solid var(--p-line);
}
.pv__task b { font-family: var(--font-mono); font-weight: 600; }
.pv__task span { font-size: 0.88em; color: var(--p-muted); }
.pv__task.is-on { isolation: isolate; }
.pv__task.is-on b::after {
  content: "";
  position: absolute;
  inset: 0 0 0 0.8em;
  z-index: -1;
  border-radius: 0.7em;
  background: var(--p-soft);
}
.pv__task::before {
  content: "";
  position: absolute;
  left: calc(-0.4em - 1px);
  top: 1.05em;
  width: 0.8em;
  height: 0.8em;
  border-radius: 50%;
  background: var(--p-add);
}
.pv__task.is-working::before { background: var(--p-work); animation: pv-beat 1.8s ease-in-out infinite; }
.pv__task.is-waiting::before { background: var(--p-wait); }
.pv__main {
  display: grid;
  grid-template-rows: auto 1fr;
  margin: 0.8em 0 0.8em 0;
  border: 1px solid var(--p-line);
  border-right: 0;
  border-radius: 0.9em 0 0 0.9em;
  background: var(--p-panel);
}
.pv__head { display: flex; align-items: center; gap: 2em; padding: 1.2em 1.4em; border-bottom: 1px solid var(--p-line); }
.pv__head > b { font: 600 1.25em var(--font-mono); }
.pv__modes { display: flex; gap: 0.3em; }
.pv__modes > * { padding: 0.45em 0.9em; border-radius: 0.5em; color: var(--p-muted); }
.pv__modes u { background: var(--p-soft); color: var(--p-text); font-weight: 600; }
.pv__term { padding: 1.4em; font: 1em/1.95 var(--font-mono); white-space: pre; }
.pv__term p { animation: pv-line 0.25s backwards; }
.pv__term .is-dim { color: var(--p-muted); }
.pv__term .is-run { color: var(--p-work); }
.pv__term .is-ok { color: var(--p-add); }
.pv__term em { display: inline-block; width: 0.6em; height: 1.2em; margin-top: 0.4em; background: var(--p-text); animation: pv-beat 1.1s steps(2) infinite; }

.pv__win--cl { grid-template: 3.4em 1fr / 19em 1fr; background: var(--p-panel); }
.pv__tabs { grid-column: 1 / -1; display: flex; align-items: stretch; padding-left: 0.8em; border-bottom: 1px solid var(--p-line); background: var(--p-ground); }
.pv__tabs > * { display: flex; align-items: center; padding: 0 1.3em; color: var(--p-muted); }
.pv__tabs b { background: var(--p-panel); color: var(--p-text); font-weight: 600; }
.pv__tabs i { margin-left: 2em; font-family: var(--font-mono); }
.pv__files { display: flex; flex-direction: column; padding: 1em 0.7em; border-right: 1px solid var(--p-line); }
.pv__files p { display: flex; gap: 0.8em; padding: 0.55em 0.7em; border-radius: 0.5em; font-family: var(--font-mono); }
.pv__files p.is-on { background: var(--p-soft); }
.pv__files i { font-weight: 700; }
.pv__files .is-M { color: var(--p-wait); }
.pv__files .is-A { color: var(--p-add); }
.pv__files .is-D { color: var(--p-del); }
.pv__commit { display: grid; gap: 0.7em; margin-top: auto; padding: 1em; border: 1px solid var(--p-line); border-radius: 0.6em; }
.pv__commit span { height: 0.55em; border-radius: 0.3em; background: var(--p-line); }
.pv__commit span + span { width: 60%; }
.pv__commit b { height: 2.2em; border-radius: 0.5em; background: #7c3aed; }
.pv__diff { padding: 1em 0; font: 1em/1.95 var(--font-mono); white-space: pre; }
.pv__diff p { min-height: 1.95em; padding-right: 1em; }
.pv__diff i { display: inline-block; width: 3.4em; padding-right: 1.2em; text-align: right; color: var(--p-muted); }
.pv__diff .is-add { background: var(--p-add-bg); color: var(--p-add); }
.pv__diff .is-del { background: var(--p-del-bg); color: var(--p-del); }

@keyframes pv-line { from { opacity: 0; } }
@keyframes pv-beat { 50% { opacity: 0.35; } }
@media (prefers-reduced-motion: reduce) {
  .pv * , .pv *::before { animation: none !important; }
}
</style>
