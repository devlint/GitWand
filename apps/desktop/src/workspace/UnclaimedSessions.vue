<script setup lang="ts">
/**
 * The notice at the top of the task sidebar: terminal sessions from before
 * the reload that no tab took. Presentational: every action goes up as an
 * event (useUnclaimedSessions does the asking and closing).
 */
import { ref } from "vue";
import { tw, twCount } from "../utils/workspaceStrings";
import { kindLabel, type UnclaimedRow } from "./useUnclaimedSessions";

defineProps<{ rows: readonly UnclaimedRow[] }>();

const emit = defineEmits<{
  close: [id: number];
  "close-all": [];
  open: [id: number];
}>();

const expanded = ref(false);

/** The row's cwd element: each row's buttons are described by it, so two "Close" buttons tell apart. */
function cwdId(row: UnclaimedRow): string {
  return `ws-unclaimed-cwd-${row.info.id}`;
}

function statusText(row: UnclaimedRow): string {
  if (row.info.alive) return tw("unclaimed.alive");
  return row.info.exitCode === null ? tw("unclaimed.exitedUnknown") : tw("unclaimed.exited", row.info.exitCode);
}
</script>

<template>
  <section v-if="rows.length > 0" class="ws-unclaimed">
    <button
      type="button"
      class="btn btn--ghost btn--sm ws-unclaimed__toggle"
      aria-controls="ws-unclaimed-list"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <svg
        class="ws-unclaimed__chevron"
        :class="{ 'ws-unclaimed__chevron--open': expanded }"
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2"
        stroke-linecap="round"
        stroke-linejoin="round"
        aria-hidden="true"
      >
        <polyline points="9 18 15 12 9 6" />
      </svg>
      <span class="ws-unclaimed__notice">{{ twCount(rows.length, "unclaimed.noticeOne", "unclaimed.notice") }}</span>
    </button>
    <div v-show="expanded" id="ws-unclaimed-list" class="ws-unclaimed__body">
      <ul class="ws-unclaimed__list">
        <li v-for="row in rows" :key="row.info.id" class="ws-unclaimed__row">
          <span :id="cwdId(row)" class="ws-unclaimed__cwd" :title="row.info.cwd">{{ row.info.cwd }}</span>
          <span class="ws-unclaimed__meta">
            <span class="ws-unclaimed__kind">{{ kindLabel(row.info.kind) }}</span>
            <span class="ws-unclaimed__status">{{ statusText(row) }}</span>
          </span>
          <span class="ws-unclaimed__actions">
            <button
              v-if="row.openIn"
              type="button"
              class="btn ws-btn--secondary ws-btn--sm ws-unclaimed__btn ws-unclaimed__open"
              :aria-describedby="cwdId(row)"
              @click="emit('open', row.info.id)"
            >
              {{ tw("unclaimed.openInTask") }}
            </button>
            <button
              type="button"
              class="btn ws-btn--secondary ws-btn--sm ws-unclaimed__btn ws-unclaimed__close"
              :aria-describedby="cwdId(row)"
              @click="emit('close', row.info.id)"
            >
              {{ tw("unclaimed.close") }}
            </button>
          </span>
        </li>
      </ul>
      <button type="button" class="btn ws-btn--danger ws-btn--sm ws-unclaimed__btn ws-unclaimed__close-all" @click="emit('close-all')">
        {{ tw("unclaimed.closeAll") }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.ws-unclaimed {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  border: 1px solid var(--ws-line);
  border-radius: var(--ws-radius-row);
  background: var(--ws-panel);
}
.ws-unclaimed__toggle {
  width: 100%;
  justify-content: flex-start;
  color: var(--ws-text);
  border-radius: var(--radius-sm);
  text-align: left;
}
.ws-unclaimed__chevron {
  flex-shrink: 0;
  transition: transform 0.12s ease;
}
.ws-unclaimed__chevron--open {
  transform: rotate(90deg);
}
.ws-unclaimed__notice {
  flex: 1;
  min-width: 0;
}
.ws-unclaimed__body {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: 0 var(--space-2) var(--space-2);
}
.ws-unclaimed__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.ws-unclaimed__row {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  min-width: 0;
}
.ws-unclaimed__cwd {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  color: var(--ws-text);
}
.ws-unclaimed__meta {
  display: flex;
  gap: var(--space-2);
  font-size: var(--font-size-sm);
  color: var(--ws-text-muted);
}
.ws-unclaimed__actions {
  display: flex;
  gap: var(--space-1);
}
.ws-unclaimed__btn {
  border-radius: var(--radius-sm);
}
.ws-unclaimed__close-all {
  align-self: flex-start;
}
</style>
