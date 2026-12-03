<script setup lang="ts">
/**
 * ChangesList — the Files mode's list of what the task changed since it left
 * its target branch: one virtualized row per file (name, folder, status,
 * `+a −d`, a dot when it also has uncommitted changes). Presentational: the
 * rows come from `useTaskChanges`, a click previews and a double click pins
 * (the tree's convention), Retry goes up.
 *
 * It never says "no changes" when the target or merge-base could not be
 * resolved: the header then names the reason and the list is the uncommitted
 * changes alone.
 */
import { computed, ref } from "vue";
import { useVirtualRows } from "../composables/useVirtualRows";
import type { TaskChangedFile, TaskChanges } from "../utils/backend-task-changes";
import { tw, twCount } from "../utils/workspaceStrings";
import type { WorkspaceKey } from "../locales/workspace/en";

const props = defineProps<{
  changes: TaskChanges | null;
  /** The path highlighted (the active tab's). */
  selected: string | null;
  error: string | null;
}>();

const emit = defineEmits<{
  activate: [path: string, pinned: boolean];
  retry: [];
}>();

const ROW_HEIGHT = 24;
const files = computed(() => props.changes?.files ?? []);

const scrollEl = ref<HTMLElement | null>(null);
// Rows have a fixed height (CSS), so none is measured: a list refreshed while
// Files mode is hidden would otherwise record 0-pixel rows.
const { virtualizer, virtualItems, totalSize } = useVirtualRows({
  count: computed(() => files.value.length),
  getScrollElement: () => scrollEl.value,
  estimateSize: () => ROW_HEIGHT,
  overscan: 12,
});
const view = computed(() =>
  virtualItems.value
    .map((vr) => ({ vr, file: files.value[vr.index] }))
    .filter((x): x is { vr: (typeof virtualItems.value)[number]; file: TaskChangedFile } => x.file !== undefined),
);

const uid = `cl-${Math.random().toString(36).slice(2, 8)}`;
const rowId = (i: number) => `${uid}-row-${i}`;

const REASONS: Record<string, WorkspaceKey> = {
  "no-target": "filesModeReasonNoTarget",
  detached: "filesModeReasonDetached",
  "no-merge-base": "filesModeReasonNoMergeBase",
};
const SOURCES: Record<string, WorkspaceKey> = {
  "stack-parent": "filesModeSourceStackParent",
  "created-from": "filesModeSourceCreatedFrom",
  "default-branch": "filesModeSourceDefaultBranch",
  upstream: "filesModeSourceUpstream",
};
const STATUS_TITLES: Record<TaskChangedFile["status"], WorkspaceKey> = {
  A: "filesModeStatusA",
  M: "filesModeStatusM",
  D: "filesModeStatusD",
  R: "filesModeStatusR",
  T: "filesModeStatusT",
};

const header = computed(() => {
  const c = props.changes;
  if (!c) return null;
  if (c.uncommittedOnly) {
    const key = c.reason ? REASONS[c.reason] : undefined;
    return { text: tw("filesModeUncommittedOnly", key ? tw(key) : (c.reason ?? "")), title: undefined };
  }
  const targetRef = c.target?.ref ?? "";
  const source = c.target ? SOURCES[c.target.source] : undefined;
  return { text: tw("filesModeComparedWith", targetRef), title: source ? tw(source) : undefined };
});

const totals = computed(() => {
  let additions = 0;
  let deletions = 0;
  for (const f of files.value) {
    additions += f.additions;
    deletions += f.deletions;
  }
  return { additions, deletions };
});
const countText = computed(() => twCount(files.value.length, "filesModeCountOne", "filesModeCountOther"));

/** Resolved target, nothing changed: the only case that says "no changes". */
const noChanges = computed(() => {
  const c = props.changes;
  return c !== null && !c.uncommittedOnly && c.files.length === 0 && c.target !== null;
});

const nameOf = (p: string) => p.slice(p.lastIndexOf("/") + 1);
const dirOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

// Keyboard: one tab stop, the cursor is `aria-activedescendant`. It is kept
// as a path, so a refresh that adds or removes rows above it does not move it
// to another file; a path no longer listed falls back to the selected row.
const cursorPath = ref<string | null>(null);
const indexByPath = computed(() => new Map(files.value.map((f, i) => [f.path, i])));
const cursor = computed(() => {
  const at = (p: string | null) => (p === null ? undefined : indexByPath.value.get(p));
  return at(cursorPath.value) ?? at(props.selected) ?? -1;
});
function move(to: number) {
  if (files.value.length === 0) return;
  const i = Math.max(0, Math.min(files.value.length - 1, to));
  cursorPath.value = files.value[i].path;
  virtualizer.value?.scrollToIndex(i);
}
function onKeydown(e: KeyboardEvent) {
  if (e.key === "ArrowDown") move(cursor.value + 1);
  else if (e.key === "ArrowUp") move(cursor.value < 0 ? 0 : cursor.value - 1);
  else if (e.key === "Home") move(0);
  else if (e.key === "End") move(files.value.length - 1);
  else if (e.key === "Enter" || e.key === " ") {
    const f = files.value[cursor.value];
    if (!f) return;
    emit("activate", f.path, false);
  } else return;
  e.preventDefault();
}
function onClick(i: number) {
  const f = files.value[i];
  if (!f) return;
  cursorPath.value = f.path;
  emit("activate", f.path, false);
}
function onDblClick(i: number) {
  const f = files.value[i];
  if (f) emit("activate", f.path, true);
}
</script>

<template>
  <div class="cl">
    <div v-if="header" class="cl__head">
      <span class="cl__target" :title="header.title">{{ header.text }}</span>
      <span class="cl__counts">
        {{ countText }}
        <span class="cl__add">+{{ totals.additions }}</span>
        <span class="cl__del">−{{ totals.deletions }}</span>
      </span>
    </div>
    <p v-else-if="!error" class="cl__note" aria-busy="true">{{ tw("filesModeLoading") }}</p>
    <div v-if="error" class="cl__error" role="alert">
      <span>{{ tw("filesModeError", error) }}</span>
      <button type="button" class="btn btn--ghost btn--sm" @click="emit('retry')">{{ tw("filesModeRetry") }}</button>
    </div>
    <p v-if="noChanges" class="cl__note">{{ tw("filesModeNoChanges", changes!.target!.ref) }}</p>
    <p v-if="changes?.truncated" class="cl__note" role="status">{{ tw("filesModeTruncated") }}</p>
    <div
      v-show="files.length > 0"
      ref="scrollEl"
      class="cl__scroll"
      role="listbox"
      tabindex="0"
      :aria-label="tw('filesModeChanges')"
      :aria-activedescendant="cursor >= 0 ? rowId(cursor) : undefined"
      @keydown="onKeydown"
    >
      <div class="cl__sizer" :style="{ height: `${totalSize}px` }">
        <div
          v-for="{ vr, file } in view"
          :id="rowId(vr.index)"
          :key="file.path"
          :data-index="vr.index"
          :data-path="file.path"
          role="option"
          class="cl__row"
          :class="{ 'cl__row--active': file.path === selected, 'cl__row--cursor': vr.index === cursor }"
          :aria-selected="file.path === selected"
          :style="{ transform: `translateY(${vr.start}px)` }"
          @click="onClick(vr.index)"
          @dblclick="onDblClick(vr.index)"
        >
          <span
            class="cl__status"
            :class="`cl__status--${file.status}`"
            :title="tw(STATUS_TITLES[file.status])"
            aria-hidden="true"
          >{{ file.status }}</span>
          <span class="cl__name" :class="{ 'cl__name--deleted': file.status === 'D' }">{{ nameOf(file.path) }}</span>
          <span v-if="dirOf(file.path)" class="cl__dir">{{ dirOf(file.path) }}</span>
          <span v-if="file.oldPath" class="cl__old">{{ tw("filesModeRenamedFrom", file.oldPath) }}</span>
          <span class="cl__spacer" />
          <span v-if="file.conflicted" class="cl__conflict" :title="tw('filesModeConflictMark')">!</span>
          <span v-if="file.uncommitted" class="cl__dot" :title="tw('filesModeUncommittedMark')" aria-hidden="true" />
          <span v-if="file.binary" class="cl__bin">{{ tw("filesModeBinary") }}</span>
          <template v-else>
            <span class="cl__add">+{{ file.additions }}</span>
            <span class="cl__del">−{{ file.deletions }}</span>
          </template>
          <span class="cl__sr">
            {{ tw(STATUS_TITLES[file.status]) }}<template v-if="file.uncommitted">, {{ tw("filesModeUncommittedMark") }}</template><template v-if="file.conflicted">, {{ tw("filesModeConflictMark") }}</template>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cl { display: flex; flex-direction: column; min-height: 0; flex: 1; font-size: 12px; }
.cl__head { display: flex; flex-direction: column; gap: 2px; padding: 6px 10px; border-bottom: 1px solid var(--color-border); color: var(--color-text-muted); }
.cl__target { color: var(--color-text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cl__note { margin: 0; padding: 8px 10px; color: var(--color-text-muted); font-style: italic; }
.cl__error { display: flex; align-items: center; gap: 8px; padding: 6px 10px; color: var(--color-danger); }
.cl__scroll { flex: 1; min-height: 0; overflow: auto; outline: none; }
.cl__scroll:focus-visible { box-shadow: inset 0 0 0 2px var(--color-accent); }
.cl__sizer { position: relative; width: 100%; }
.cl__row { position: absolute; top: 0; left: 0; width: 100%; height: 24px; box-sizing: border-box; display: flex; align-items: center; gap: 6px; padding: 0 8px; white-space: nowrap; cursor: default; }
.cl__row:hover { background: var(--color-bg-hover, rgba(127, 127, 127, 0.08)); }
.cl__row--active { background: var(--color-bg-selected, rgba(127, 127, 127, 0.16)); }
.cl__scroll:focus-visible .cl__row--cursor { box-shadow: inset 2px 0 0 var(--color-accent); }
.cl__status { width: 12px; font-size: 10px; font-weight: 600; text-align: center; flex-shrink: 0; }
.cl__status--A, .cl__status--R { color: var(--color-status-added); }
.cl__status--M, .cl__status--T { color: var(--color-status-modified, var(--color-accent)); }
.cl__status--D { color: var(--color-danger); }
.cl__name { font-family: var(--font-mono); overflow: hidden; text-overflow: ellipsis; flex-shrink: 0; max-width: 60%; }
.cl__name--deleted { text-decoration: line-through; }
.cl__dir, .cl__old { color: var(--color-text-muted); overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.cl__spacer { flex: 1; }
.cl__add { color: var(--color-status-added); font-family: var(--font-mono); }
.cl__del { color: var(--color-danger); font-family: var(--font-mono); }
.cl__bin { color: var(--color-text-muted); }
.cl__conflict { color: var(--color-danger); font-weight: 700; }
.cl__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--color-status-modified, var(--color-accent)); flex-shrink: 0; }
.cl__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
