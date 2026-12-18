<script setup lang="ts">
/**
 * Root of the GitWand 4 workspace preview (`main.ts` mounts it when the
 * setting is on). An error boundary around the real shell, `WorkspaceBody`:
 * if the body fails while it starts (its chunk does not load, its setup or
 * first render throws), the window would stay blank with the setting stuck
 * on, so a short fallback offers the way back to the classic interface.
 * Errors after the body is up are left to the usual handling.
 *
 * The body is a chunk of its own, loaded here: a failed load of it is a start
 * failure like any other and shows the fallback too, which a static import
 * (failing with this very chunk, before the boundary exists) could not do.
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
</script>

<template>
  <div v-if="failure !== null" class="ws-crash" role="alert">
    <p class="ws-crash__title">{{ tw("crashed") }}</p>
    <pre class="ws-crash__error">{{ failure }}</pre>
    <button type="button" class="btn btn--primary" @click="switchInterface(false, 'crash')">{{ tw("backToClassic") }}</button>
  </div>
  <WorkspaceBody v-else @ready="onBodyReady" />
</template>

<style scoped>
.ws-crash {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-5);
  height: 100vh;
  padding: var(--space-8);
  background: var(--color-bg);
  color: var(--color-text);
}
.ws-crash__title {
  margin: 0;
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-semibold);
}
.ws-crash__error {
  margin: 0;
  max-width: min(720px, 100%);
  max-height: 40vh;
  overflow: auto;
  padding: var(--space-4) var(--space-5);
  border-radius: var(--radius-md);
  background: var(--color-bg-secondary);
  color: var(--color-text-muted);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  white-space: pre-wrap;
  word-break: break-word;
}
</style>
