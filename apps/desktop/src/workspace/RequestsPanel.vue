<script setup lang="ts">
/**
 * Every pending permission request of every task, oldest first, over the main
 * area: opened from the sidebar's Requests button, closed by Esc, a click
 * outside or Go to tab. Never takes the focus on its own. Presentational: the
 * parent answers and selects.
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "../composables/useI18n";
import { tw, twJoin } from "../utils/workspaceStrings";
import PermissionCard from "./PermissionCard.vue";
import { waitingMinutes } from "./taskSummary";
import type { PendingRequest } from "./usePermissionRequests";

const props = defineProps<{
  requests: PendingRequest[];
  labelOf(r: PendingRequest): { task: string; repo: string; agent: string };
  /** The clock the waiting minutes are read against. */
  now: number;
  /** Ids whose answer is being sent. */
  busy?: { has(id: string): boolean };
  /** Ids answered elsewhere first: they show the note. */
  stale?: { has(id: string): boolean };
}>();
const emit = defineEmits<{
  answer: [requestId: string, decision: "allow" | "deny", reason?: string];
  go: [scope: string, tabId: number];
  close: [];
}>();

const { t } = useI18n();
const ordered = computed(() => [...props.requests].sort((a, b) => a.receivedAt - b.receivedAt));

const root = ref<HTMLElement | null>(null);
/** A modal dialog (BaseModal, which teleports to body with aria-modal, or a native <dialog>) open on top. */
const MODAL_OPEN = '[aria-modal="true"], dialog[open]';
function onKeydown(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  // An Esc something already handled is not ours: a deny reason's field
  // (it cancels the deny there). An Esc typed in a terminal is not prevented,
  // so it closes the panel and still reaches the terminal, where Claude Code
  // cancels its own prompt; that is the terminal's Esc and stays so.
  if (e.defaultPrevented) return;
  // A modal dialog above the panel owns the Esc.
  if (document.querySelector(MODAL_OPEN)) return;
  emit("close");
}
function onPointerDown(e: Event) {
  const target = e.target as Element | null;
  if (!target || root.value?.contains(target)) return;
  // The button that toggles the panel handles its own click.
  if (target.closest?.("[data-requests-toggle]")) return;
  emit("close");
}
onMounted(() => {
  document.addEventListener("keydown", onKeydown);
  document.addEventListener("pointerdown", onPointerDown, true);
});
onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown);
  document.removeEventListener("pointerdown", onPointerDown, true);
});
</script>

<template>
  <section id="ws-requests-panel" ref="root" class="ws-requests" :aria-label="tw('perm.requests')">
    <header class="ws-requests__head">
      <h2 class="ws-requests__title">{{ tw("perm.requests") }}</h2>
      <button type="button" class="btn btn--icon ws-requests__close" :aria-label="t('common.close')" @click="emit('close')">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <ul class="ws-requests__list">
      <li v-for="(r, i) in ordered" :key="r.requestId" class="ws-requests__item">
        <PermissionCard
          :request="r"
          :position="i"
          :agent-name="labelOf(r).agent"
          :busy="busy?.has(r.requestId) ?? false"
          :stale="stale?.has(r.requestId) ?? false"
          @answer="(decision, reason) => emit('answer', r.requestId, decision, reason)"
        >
          <template #header>
            <div class="ws-requests__meta">
              <span class="ws-requests__where">
                {{ twJoin([labelOf(r).task, labelOf(r).repo, labelOf(r).agent, tw("row.waitedMinutes", waitingMinutes(r.receivedAt, now))]) }}
              </span>
              <button
                type="button"
                class="btn btn--ghost btn--sm ws-requests__go"
                :disabled="r.scope === null || r.tabId === null"
                @click="r.scope !== null && r.tabId !== null && emit('go', r.scope, r.tabId)"
              >
                {{ tw("perm.goToTab") }}
              </button>
            </div>
          </template>
        </PermissionCard>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.ws-requests {
  position: absolute;
  top: var(--space-3);
  right: var(--space-5);
  z-index: 5;
  display: flex;
  flex-direction: column;
  width: min(560px, calc(100% - 2 * var(--space-5)));
  max-height: calc(100% - 2 * var(--space-3));
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-popover);
  overflow: hidden;
}
.ws-requests__head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--color-border);
}
.ws-requests__title {
  flex: 1;
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
}
.ws-requests__close {
  width: 22px;
  height: 22px;
  border-radius: var(--radius-sm);
}
/* The cards are bordered, rounded boxes: apart from each other and from the panel's edges. */
.ws-requests__list {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
  list-style: none;
  margin: 0;
  padding: var(--space-4);
  overflow-y: auto;
}
.ws-requests__meta {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.ws-requests__where {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-muted);
  font-size: var(--font-size-sm);
}
</style>
