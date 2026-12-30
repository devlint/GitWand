<script setup lang="ts">
/**
 * IntegrationResidual — what an update left for the user (v4 Integration mode,
 * step 1 during a merge in progress): the conflicted files with the conflicts
 * left in each, the merge editor on the selected one, Finish and Abort.
 *
 * Props in, events out: the host (IntegrationMode) wires them to the residual
 * (`useResidual`). Finish is the host's call (`canFinish`, from git's conflicted
 * set). While `busy` every action is disabled and the editor's events are
 * dropped. While `locked` (an agent's run works on these conflicts, D15) the
 * editor's events are dropped too, Finish and Abort are disabled and a status
 * line says why. With `agentRun`, "Give the rest to the agent…" asks the host
 * to launch the built-in resolve-conflicts. MergeEditor is lazy: its chunk loads only when a residual is shown.
 */
import { computed, defineAsyncComponent, ref, useId, watch } from "vue";
import type { ConflictFile } from "../composables/useGitWand";
import type { ResolutionMemoryEntry } from "../composables/useResolutionMemory";
import { tw, twCount } from "../utils/workspaceStrings";

const MergeEditor = defineAsyncComponent(() => import("../components/MergeEditor.vue"));

type HunkChoice = "ours" | "theirs" | "both" | "both-theirs-first";

const props = defineProps<{
  files: readonly ConflictFile[];
  selected: string | null;
  cwd: string;
  canFinish: boolean;
  busy: boolean;
  error: string | null;
  /** Conflicted files git reports that could not be read (shown beside `error`). */
  unreadable?: string | null;
  /** An agent's run is resolving these conflicts (D15): nothing here may touch them. */
  locked?: boolean;
  /** "Give the rest to the agent…": shown when set; disabled while pending, busy, locked or with a reason. */
  agentRun?: { reason: string | null; pending: boolean } | null;
}>();

const emit = defineEmits<{
  select: [path: string];
  resolveHunk: [path: string, hunkIndex: number, choice: HunkChoice];
  resolveHunkCustom: [path: string, hunkIndex: number, content: string];
  resolve: [path: string];
  resolveFileBulk: [path: string, choice: "ours" | "theirs" | "both"];
  applyFileMemory: [path: string, entry: ResolutionMemoryEntry];
  resolveTreeConflict: [path: string, choice: "ours" | "theirs" | "delete"];
  keepWorkingTree: [path: string];
  reconstructConflict: [path: string];
  openExternally: [path: string];
  finish: [];
  abort: [];
  "give-to-agent": [];
}>();

/** The selected file, else the first. */
const current = computed(() => props.files.find((f) => f.path === props.selected) ?? props.files[0] ?? null);

// The session follows what is shown: the first file becomes the selected one.
watch(
  () => current.value?.path ?? null,
  (p) => {
    if (p !== null && p !== props.selected) emit("select", p);
  },
  { immediate: true },
);

/** The lazy merge editor, once there: text may be typed in one of its conflicts. */
const editorRef = ref<{ editing: boolean; typed: boolean } | null>(null);
defineExpose({
  editing: computed(() => (editorRef.value?.editing ? current.value?.path ?? null : null)),
  typed: computed(() => (editorRef.value?.typed ? current.value?.path ?? null : null)),
});

const finishHintId = useId();

const hunksLeft = (f: ConflictFile) => f.result?.stats?.totalConflicts ?? 0;

/** The editor's events, dropped while an action runs or an agent's run holds the files. */
function forward<A extends unknown[]>(fn: (...args: A) => void) {
  return (...args: A) => {
    if (!props.busy && !props.locked) fn(...args);
  };
}
const on = {
  resolve: forward((p: string) => emit("resolve", p)),
  resolveHunk: forward((p: string, i: number, c: HunkChoice) => emit("resolveHunk", p, i, c)),
  resolveHunkCustom: forward((p: string, i: number, content: string) => emit("resolveHunkCustom", p, i, content)),
  resolveFileBulk: forward((p: string, c: "ours" | "theirs" | "both") => emit("resolveFileBulk", p, c)),
  applyFileMemory: forward((p: string, e: ResolutionMemoryEntry) => emit("applyFileMemory", p, e)),
  resolveTreeConflict: forward((p: string, c: "ours" | "theirs" | "delete") => emit("resolveTreeConflict", p, c)),
  keepWorkingTree: forward((p: string) => emit("keepWorkingTree", p)),
  reconstructConflict: forward((p: string) => emit("reconstructConflict", p)),
  openExternally: forward((p: string) => emit("openExternally", p)),
};
</script>

<template>
  <div class="ir">
    <div class="ir__body">
      <div class="ir__list">
        <h3 class="ir__heading">{{ tw("integration.conflictedFiles") }}</h3>
        <p v-if="files.length === 0 && canFinish" class="ir__empty">{{ tw("integration.allDecided") }}</p>
        <p v-else-if="files.length === 0 && !unreadable" class="ir__empty" role="status">{{ tw("integration.loadingConflicts") }}</p>
        <ul v-else class="ir__files">
          <li v-for="f in files" :key="f.path">
            <button
              type="button"
              class="ir__file"
              :aria-current="current?.path === f.path ? 'true' : undefined"
              :disabled="busy"
              :title="f.path"
              @click="emit('select', f.path)"
            >
              <span class="ir__path">{{ f.path }}</span>
              <span v-if="hunksLeft(f) > 0" class="ir__left">{{ twCount(hunksLeft(f), "integration.hunksLeftOne", "integration.hunksLeftOther") }}</span>
            </button>
          </li>
        </ul>
      </div>
      <fieldset v-if="current" class="ir__editor" :disabled="busy || locked">
        <legend class="ir__sr">{{ tw("integration.conflictedFiles") }}</legend>
        <MergeEditor
          ref="editorRef"
          :file="current"
          :cwd="cwd"
          :memory-offer="false"
          @resolve="on.resolve"
          @resolve-hunk="on.resolveHunk"
          @resolve-hunk-custom="on.resolveHunkCustom"
          @resolve-file-bulk="on.resolveFileBulk"
          @apply-file-memory="on.applyFileMemory"
          @resolve-tree-conflict="on.resolveTreeConflict"
          @keep-working-tree="on.keepWorkingTree"
          @reconstruct-conflict="on.reconstructConflict"
          @open-externally="on.openExternally"
        />
      </fieldset>
    </div>
    <p v-if="locked" class="ir__locked" role="status">{{ tw("integration.residualLocked") }}</p>
    <p v-if="error" class="ir__alert" role="alert">{{ error }}</p>
    <p v-if="unreadable" class="ir__alert" role="alert">{{ unreadable }}</p>
    <div class="ir__actions">
      <button
        type="button"
        class="btn ws-btn--primary ws-btn--sm"
        :disabled="!canFinish || busy || locked"
        :aria-describedby="canFinish ? undefined : finishHintId"
        @click="emit('finish')"
      >{{ tw("integration.finish") }}</button>
      <button
        v-if="agentRun && (files.length > 0 || unreadable)"
        type="button"
        class="btn ws-btn--secondary ws-btn--sm"
        :disabled="agentRun.pending || busy || locked || agentRun.reason !== null"
        :title="agentRun.reason ?? tw('action.builtin.resolveConflictsDescription')"
        @click="emit('give-to-agent')"
      >{{ tw("integration.giveToAgent") }}</button>
      <button type="button" class="btn ws-btn--danger ws-btn--sm" :disabled="busy || locked" @click="emit('abort')">{{ tw("integration.abort") }}</button>
      <span v-if="!canFinish" :id="finishHintId" class="ir__hint">{{ tw("integration.finishBlocked") }}</span>
    </div>
  </div>
</template>

<style scoped>
.ir { display: flex; flex-direction: column; gap: var(--space-2); min-height: 0; flex: 1; }
/* Bounded: step 1 keeps its own height so steps 2 and 3 follow it; the list and the editor scroll inside. */
.ir__body { display: flex; flex: none; height: clamp(320px, 60vh, 720px); min-height: 0; background: var(--ws-panel); border: 1px solid var(--ws-line); border-radius: var(--ws-radius-frame); overflow: hidden; }
.ir__list { display: flex; flex-direction: column; width: 240px; flex-shrink: 0; min-height: 0; background: var(--ws-inset); border-right: 1px solid var(--ws-line); overflow-y: auto; }
.ir__heading { margin: 0; padding: 10px 12px 6px; font-size: var(--font-size-xs); font-weight: 700; text-transform: uppercase; letter-spacing: .06em; color: var(--ws-text-muted); }
.ir__empty { margin: 0; padding: var(--space-2) var(--space-3); font-size: 12px; color: var(--ws-text-muted); }
.ir__files { list-style: none; margin: 0; padding: 0 6px 6px; display: flex; flex-direction: column; gap: 2px; }
.ir__file { display: flex; flex-direction: column; align-items: flex-start; width: 100%; padding: 6px 10px; text-align: left; background: transparent; color: var(--ws-text-secondary); font-size: 12px; border-radius: 8px; }
.ir__file:hover:not(:disabled) { background: var(--ws-hover); }
.ir__file[aria-current="true"],
.ir__file[aria-current="true"]:hover:not(:disabled) { background: var(--ws-sel-bg); color: var(--ws-text); box-shadow: inset 0 0 0 1px var(--ws-sel-ring), var(--ws-sel-shadow); }
.ir__file:focus-visible { outline: 2px solid var(--ws-accent); outline-offset: -2px; }
.ir__path { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono); }
.ir__left { color: var(--ws-text-muted); font-size: var(--font-size-xs); }
.ir__editor { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; margin: 0; padding: 0; border: 0; }
.ir__alert { margin: 0; font-size: 12px; color: var(--ws-danger-text); }
.ir__locked { margin: 0; font-size: 12px; color: var(--ws-text-secondary); }
.ir__actions { display: flex; align-items: center; gap: var(--space-2); }
.ir__hint { font-size: 12px; color: var(--ws-text-muted); }
.ir__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
