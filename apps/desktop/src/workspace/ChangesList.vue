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
import { isOutside } from "./guardrails";
import { badgeKind, dirOf, nameOf, splitAround } from "./filesChrome";

const props = defineProps<{
  changes: TaskChanges | null;
  /** The path highlighted (the active tab's). */
  selected: string | null;
  error: string | null;
  /** The task's guardrails: a file outside these is marked. Absent: none is. */
  allowedPaths?: readonly string[];
}>();

const emit = defineEmits<{
  activate: [path: string, pinned: boolean];
  retry: [];
}>();

const ROW_HEIGHT = 30;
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
    return {
      text: tw("filesModeUncommittedOnly", key ? tw(key) : (c.reason ?? "")),
      title: undefined,
      ref: null,
      before: "",
      after: "",
    };
  }
  const targetRef = c.target?.ref ?? "";
  const source = c.target ? SOURCES[c.target.source] : undefined;
  // The ref is drawn in mono inside the one translated sentence (word order is the translator's).
  const [before, after] = splitAround((r) => tw("filesModeComparedWith", r));
  return {
    text: tw("filesModeComparedWith", targetRef),
    title: source ? tw(source) : undefined,
    ref: c.target ? targetRef : null,
    before,
    after,
  };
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

const outsideCount = computed(() => files.value.filter((f) => isOutside(f.path, props.allowedPaths)).length);

/** Resolved target, nothing changed: the only case that says "no changes". */
const noChanges = computed(() => {
  const c = props.changes;
  return c !== null && !c.uncommittedOnly && c.files.length === 0 && c.target !== null;
});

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
      <span class="cl__target" :title="header.title">
        <template v-if="header.ref !== null">{{ header.before }}<b class="cl__ref">{{ header.ref }}</b>{{ header.after }}</template>
        <template v-else>{{ header.text }}</template>
      </span>
      <!-- The visible count is the Changes segment's; here it is for screen readers. -->
      <span v-if="files.length > 0" class="cl__counts">
        <span class="cl__sr">{{ countText }}</span>
        <span class="cl__add">+{{ totals.additions }}</span> <span class="cl__del">−{{ totals.deletions }}</span>
      </span>
    </div>
    <p v-else-if="!error" class="cl__note" aria-busy="true">{{ tw("filesModeLoading") }}</p>
    <div v-if="error" class="cl__error" role="alert">
      <span>{{ tw("filesModeError", error) }}</span>
      <button type="button" class="btn ws-btn--secondary ws-btn--sm" @click="emit('retry')">{{ tw("filesModeRetry") }}</button>
    </div>
    <p v-if="noChanges" class="cl__note">{{ tw("filesModeNoChanges", changes!.target!.ref) }}</p>
    <p v-if="outsideCount > 0" class="cl__note cl__outside-note" role="status">{{ twCount(outsideCount, "filesModeOutsideOne", "filesModeOutsideOther") }}</p>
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
            :class="`cl__status--${badgeKind(file.status)}`"
            :title="tw(STATUS_TITLES[file.status])"
            aria-hidden="true"
          >{{ file.status }}</span>
          <span class="cl__name" :class="{ 'cl__name--deleted': file.status === 'D' }">{{ nameOf(file.path) }}</span>
          <span v-if="dirOf(file.path)" class="cl__dir">{{ dirOf(file.path) }}</span>
          <span v-if="file.oldPath" class="cl__old">{{ tw("filesModeRenamedFrom", file.oldPath) }}</span>
          <span class="cl__spacer" />
          <span v-if="isOutside(file.path, allowedPaths)" class="cl__outside" :title="tw('filesModeOutsideMark')" aria-hidden="true">{{ tw("filesModeOutside") }}</span>
          <span v-if="file.conflicted" class="cl__conflict" :title="tw('filesModeConflictMark')">!</span>
          <span v-if="file.uncommitted" class="cl__dot" :title="tw('filesModeUncommittedMark')" aria-hidden="true" />
          <span v-if="file.binary" class="cl__bin">{{ tw("filesModeBinary") }}</span>
          <!-- A zero side is noise ("+64 −0"): only the sides that changed. -->
          <span v-else class="cl__stat">
            <span v-if="file.additions > 0" class="cl__add">+{{ file.additions }}</span>
            <span v-if="file.deletions > 0" class="cl__del">−{{ file.deletions }}</span>
          </span>
          <span class="cl__sr">
            {{ tw(STATUS_TITLES[file.status]) }}<template v-if="file.uncommitted">, {{ tw("filesModeUncommittedMark") }}</template><template v-if="file.conflicted">, {{ tw("filesModeConflictMark") }}</template><template v-if="isOutside(file.path, allowedPaths)">, {{ tw("filesModeOutsideMark") }}</template>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.cl { display: flex; flex-direction: column; min-height: 0; flex: 1; font-size: var(--font-size-sm); }
.cl__head {
  display: flex; align-items: baseline; gap: 6px; flex-wrap: wrap;
  padding: 0 12px 10px; border-bottom: none;
  color: var(--ws-text-muted); font-size: var(--font-size-sm);
}
.cl__target { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.cl__ref { font-family: var(--font-mono); font-weight: 600; color: var(--ws-text); }
.cl__counts { white-space: nowrap; }
.cl__counts::before { content: "·" / ""; margin-right: 6px; }
.cl__note { margin: 0; padding: 8px 12px; color: var(--ws-text-muted); font-style: italic; }
.cl__error { display: flex; align-items: center; gap: 8px; padding: 8px 12px; color: var(--ws-danger-text); }
.cl__scroll { flex: 1; min-height: 0; overflow: auto; outline: none; }
.cl__scroll:focus-visible { box-shadow: inset 0 0 0 2px var(--ws-accent); }
.cl__sizer { position: relative; width: 100%; }
.cl__row {
  position: absolute; top: 0; left: 6px; width: calc(100% - 12px); height: 30px; box-sizing: border-box;
  display: flex; align-items: center; gap: 8px; padding: 0 8px; border-radius: 8px;
  white-space: nowrap; cursor: default; color: var(--ws-text-secondary);
}
.cl__row:hover { background: var(--ws-hover); }
.cl__row--active, .cl__row--active:hover {
  background: var(--ws-sel-bg); color: var(--ws-text);
  box-shadow: inset 0 0 0 1px var(--ws-sel-ring), var(--ws-sel-shadow);
}
/* The keyboard cursor: wins over the selected ring on the same row. */
.cl__scroll:focus-visible .cl__row--cursor { box-shadow: inset 0 0 0 2px var(--ws-accent); }
.cl__status {
  width: 18px; height: 18px; border-radius: 5px; flex: none;
  display: inline-flex; align-items: center; justify-content: center;
  font-size: 10px; font-weight: 800;
}
.cl__status--m { background: var(--ws-badge-m-bg); color: var(--ws-badge-m-text); }
.cl__status--a { background: var(--ws-badge-a-bg); color: var(--ws-badge-a-text); }
.cl__status--d { background: var(--ws-badge-d-bg); color: var(--ws-badge-d-text); }
.cl__status--r { background: var(--ws-badge-r-bg); color: var(--ws-badge-r-text); }
.cl__name { font-family: var(--font-mono); color: inherit; overflow: hidden; text-overflow: ellipsis; flex: 0 1 auto; min-width: 3ch; }
.cl__name--deleted { text-decoration: line-through; }
/* The folder gives way first: the name keeps its room until the folder is gone. */
.cl__dir, .cl__old { flex: 0 1000 auto; color: var(--ws-text-muted); font-size: var(--font-size-xs); overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.cl__stat { display: inline-flex; gap: 6px; flex: none; font-size: var(--font-size-xs); font-variant-numeric: tabular-nums; }
.cl__spacer { flex: 1; }
.cl__add { color: var(--ws-add); font-family: var(--font-mono); }
.cl__del { color: var(--ws-del); font-family: var(--font-mono); }
.cl__bin { color: var(--ws-text-muted); }
.cl__conflict { color: var(--ws-danger-text); font-weight: 700; }
.cl__outside { flex: none; color: var(--ws-danger-text); font-size: var(--font-size-xs); }
.cl__dot { width: 6px; height: 6px; border-radius: 50%; background: var(--ws-badge-m-text); flex-shrink: 0; }
.cl__sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
</style>
