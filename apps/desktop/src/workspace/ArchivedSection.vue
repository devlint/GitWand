<script setup lang="ts">
/**
 * A repository's archived tasks, at the end of its group in the sidebar:
 * collapsed under "Archived (N)"; each line has the task's name (or its
 * folder name, in full on hover when cut), when it was archived, Restore and
 * Forget. A removed task whose snapshot is gone, a hidden one whose worktree
 * is gone, or one whose restore failed, says so and offers Forget only.
 * Presentational: Restore and Forget go up as events.
 */
import { ref, useId } from "vue";
import { useI18n } from "../composables/useI18n";
import { formatRelativeAge } from "../utils/relativeTime";
import { tw } from "../utils/workspaceStrings";
import type { ArchivedTask } from "./useTasks";

const props = defineProps<{
  archived: ArchivedTask[];
  /** Ids whose restore failed. */
  failed: ReadonlySet<string>;
  /** Ids being restored or forgotten. */
  busy: ReadonlySet<string>;
}>();

const emit = defineEmits<{
  restore: [archived: ArchivedTask];
  forget: [archived: ArchivedTask];
}>();

const { t } = useI18n();
const open = ref(false);
const listId = useId();
/** The id of an item's name: its buttons are described by it. */
const nameId = (a: ArchivedTask) => `${listId}-${a.id}`;

function nameOf(a: ArchivedTask): string {
  if (a.name) return a.name;
  const trimmed = a.path.replace(/[\\/]+$/, "");
  return trimmed.split(/[\\/]/).pop() || a.path;
}

/** `archivedAt` is in seconds. */
function dateOf(a: ArchivedTask): string {
  return a.archivedAt === null ? "" : formatRelativeAge(new Date(a.archivedAt * 1000).toISOString(), t);
}

/** What the line says instead of Restore, or null when Restore is offered. */
function problemOf(a: ArchivedTask): string | null {
  if (props.failed.has(a.id)) return tw("archived.restoreFailed");
  if (a.removed && a.snapshotId === null) return tw("archived.noSnapshot");
  if (a.gone) return tw("archived.worktreeGone");
  return null;
}

/** The ellipsis cut the text: its tooltip gives it in full. */
const truncated = (el: HTMLElement) => el.scrollWidth > el.clientWidth;
</script>

<template>
  <div class="ws-archived">
    <button
      type="button"
      class="btn btn--ghost btn--sm ws-archived__head"
      :aria-expanded="open"
      :aria-controls="listId"
      @click="open = !open"
    >
      <svg
        class="ws-archived__chevron"
        :class="{ 'ws-archived__chevron--open': open }"
        width="10"
        height="10"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.4"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <polyline points="9 6 15 12 9 18" />
      </svg>
      {{ tw("archived.header", archived.length) }}
    </button>
    <ul v-if="open" :id="listId" class="ws-archived__list">
      <li v-for="a in archived" :key="a.id" class="ws-archived__item" :data-archived="a.id">
        <span class="ws-archived__text">
          <span :id="nameId(a)" v-tooltip="{ text: nameOf(a), when: truncated }" class="ws-archived__name">{{ nameOf(a) }}</span>
          <span class="ws-archived__date">{{ problemOf(a) ?? dateOf(a) }}</span>
        </span>
        <button
          v-if="problemOf(a) === null"
          type="button"
          class="btn btn--ghost btn--xs"
          :disabled="busy.has(a.id)"
          :aria-describedby="nameId(a)"
          @click="emit('restore', a)"
        >
          {{ tw("archived.restore") }}
        </button>
        <button
          type="button"
          class="btn btn--ghost btn--xs"
          :disabled="busy.has(a.id)"
          :aria-describedby="nameId(a)"
          @click="emit('forget', a)"
        >
          {{ tw("archived.forget") }}
        </button>
      </li>
    </ul>
  </div>
</template>

<style scoped>
.ws-archived {
  margin-top: var(--space-2);
}
.ws-archived__head {
  width: 100%;
  justify-content: flex-start;
  gap: var(--space-2);
  padding-inline: var(--space-4) var(--space-3);
  color: var(--color-text-subtle);
  font-size: var(--font-size-sm);
}
.ws-archived__chevron {
  flex-shrink: 0;
  transition: transform var(--transition-base);
}
.ws-archived__chevron--open {
  transform: rotate(90deg);
}
.ws-archived__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.ws-archived__item {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-1) var(--space-3) var(--space-1) var(--space-7);
}
.ws-archived__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.ws-archived__name,
.ws-archived__date {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-archived__name {
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}
.ws-archived__date {
  font-size: var(--font-size-xs);
  color: var(--color-text-subtle);
}
</style>
