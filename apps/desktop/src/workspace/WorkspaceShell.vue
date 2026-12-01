<script setup lang="ts">
/**
 * Root of the GitWand 4 workspace preview (`main.ts` mounts it when the
 * setting is on). An error boundary around the real shell, `WorkspaceBody`:
 * if the body fails while it starts (its chunk does not load, its setup or
 * first render throws), the window would stay blank with the setting stuck
 * on, so a short fallback offers the way back to the classic interface.
 * Errors after the body is up are left to the usual handling.
 *
 * Kept free of styles and of the body's imports on purpose: `main.ts` lists
 * this chunk's static dependencies in the main chunk, so each file it pulls
 * in (a stylesheet, a shared chunk) would grow the main chunk.
 */
import { defineAsyncComponent, onErrorCaptured, shallowRef } from "vue";
import { useTheme } from "../composables/useTheme";
import { switchInterface } from "../utils/interfaceSwitchAction";
import { tw } from "../utils/workspaceStrings";

const WorkspaceBody = defineAsyncComponent(() => import("./WorkspaceBody.vue").then((m) => m.default));

useTheme();

const failure = shallowRef<string | null>(null);
/** Set by the body once mounted: its loading, setup, first render and mount hooks are behind. */
let started = false;
function onBodyReady() {
  started = true;
}

onErrorCaptured((err) => {
  if (started) return; // propagates as usual
  console.error("[workspace] the shell failed to start:", err);
  failure.value = err instanceof Error ? err.message : String(err);
  return false;
});

// No stylesheet in this chunk (see above): the fallback is laid out inline
// with the design tokens.
const crashStyle = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  justifyContent: "center",
  gap: "var(--space-5)",
  height: "100vh",
  padding: "var(--space-8)",
  background: "var(--color-bg)",
  color: "var(--color-text)",
} as const;
const titleStyle = { margin: "0", fontSize: "var(--font-size-lg)", fontWeight: "var(--font-weight-semibold)" } as const;
const errorStyle = {
  margin: "0",
  maxWidth: "min(720px, 100%)",
  maxHeight: "40vh",
  overflow: "auto",
  padding: "var(--space-4) var(--space-5)",
  borderRadius: "var(--radius-md)",
  background: "var(--color-bg-secondary)",
  color: "var(--color-text-muted)",
  fontFamily: "var(--font-mono)",
  fontSize: "var(--font-size-sm)",
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
} as const;
</script>

<template>
  <div v-if="failure !== null" class="ws-crash" role="alert" :style="crashStyle">
    <p :style="titleStyle">{{ tw("crashed") }}</p>
    <pre :style="errorStyle">{{ failure }}</pre>
    <button type="button" class="btn btn--primary" @click="switchInterface(false)">{{ tw("backToClassic") }}</button>
  </div>
  <WorkspaceBody v-else @ready="onBodyReady" />
</template>
