<script setup lang="ts">
/**
 * The activity feed, newest first and grouped by day, over the main area:
 * opened from the sidebar's bell, closed by Esc, a click outside or a click on
 * an entry. Never takes the focus on its own; Esc and the close button give it
 * back to the bell. Presentational: the parent reads, clears and selects.
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "../composables/useI18n";
import { tw } from "../utils/workspaceStrings";
import type { FeedEntry, FeedKind } from "./activityFeed";

const props = defineProps<{
  /** Newest first (the store's order). */
  entries: readonly FeedEntry[];
  labelOf(e: FeedEntry): { task: string; gone: boolean };
  /** The clock "Today" and "Yesterday" are read against. */
  now: number;
}>();
const emit = defineEmits<{
  go: [entry: FeedEntry];
  markAllRead: [];
  clear: [];
  close: [];
}>();

const { t, locale } = useI18n();

/** Local calendar day of `at`, as a comparable key. */
function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
function dayLabel(at: number): string {
  if (dayKey(at) === dayKey(props.now)) return tw("feed.today");
  const y = new Date(props.now);
  y.setDate(y.getDate() - 1);
  if (dayKey(at) === dayKey(y.getTime())) return tw("feed.yesterday");
  const opts: Intl.DateTimeFormatOptions = { weekday: "long", day: "numeric", month: "long" };
  if (new Date(at).getFullYear() !== new Date(props.now).getFullYear()) opts.year = "numeric";
  try {
    return new Date(at).toLocaleDateString(locale.value, opts);
  } catch {
    return new Date(at).toLocaleDateString(undefined, opts);
  }
}
function timeOf(at: number): string {
  const opts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit" };
  try {
    return new Date(at).toLocaleTimeString(locale.value, opts);
  } catch {
    return new Date(at).toLocaleTimeString(undefined, opts);
  }
}

const days = computed(() => {
  const out: Array<{ key: string; label: string; entries: FeedEntry[] }> = [];
  const sorted = [...props.entries].sort((a, b) => b.at - a.at);
  for (const e of sorted) {
    const key = dayKey(e.at);
    const last = out[out.length - 1];
    if (last && last.key === key) last.entries.push(e);
    else out.push({ key, label: dayLabel(e.at), entries: [e] });
  }
  return out;
});
const anyUnread = computed(() => props.entries.some((e) => !e.read));

type IconFamily = "waiting" | "ended" | "pr" | "ci" | "review" | "comment";
const FAMILY: Record<FeedKind, IconFamily> = {
  blocked: "waiting",
  "your-turn": "waiting",
  "agent-finished": "ended",
  "agent-failed": "ended",
  "pr-new": "pr",
  "pr-closed": "pr",
  "ci-failed": "ci",
  "ci-passed": "ci",
  "review-requested": "review",
  "review-decided": "review",
  "pr-comment": "comment",
};
const ALERT: ReadonlySet<FeedKind> = new Set<FeedKind>(["blocked", "agent-failed", "ci-failed"]);

const root = ref<HTMLElement | null>(null);
/** A modal dialog (BaseModal, which teleports to body with aria-modal, or a native <dialog>) open on top. */
const MODAL_OPEN = '[aria-modal="true"], dialog[open]';
function focusBell(): void {
  document.querySelector<HTMLElement>("[data-activity-toggle]")?.focus();
}
function closeToBell(): void {
  emit("close");
  focusBell();
}
function onKeydown(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  // An Esc something already handled is not ours.
  if (e.defaultPrevented) return;
  // A modal dialog above the panel owns the Esc.
  if (document.querySelector(MODAL_OPEN)) return;
  closeToBell();
}
function onPointerDown(e: Event) {
  const target = e.target as Element | null;
  if (!target || root.value?.contains(target)) return;
  // A click in a modal dialog above the panel (Clear's question) is not outside it.
  if (target.closest?.(MODAL_OPEN)) return;
  // The bell toggles the panel on its own click.
  if (target.closest?.("[data-activity-toggle]")) return;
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
  <section id="ws-activity-panel" ref="root" class="ws-activity" :aria-label="tw('feed.title')">
    <header class="ws-activity__head">
      <h2 class="ws-activity__heading">{{ tw("feed.title") }}</h2>
      <button type="button" class="btn btn--ghost btn--sm" :disabled="!anyUnread" @click="emit('markAllRead')">
        {{ tw("feed.markAllRead") }}
      </button>
      <button type="button" class="btn btn--ghost btn--sm" :disabled="entries.length === 0" @click="emit('clear')">
        {{ tw("feed.clear") }}
      </button>
      <button type="button" class="btn btn--icon ws-activity__close" :aria-label="t('common.close')" @click="closeToBell">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <p v-if="entries.length === 0" class="ws-activity__empty">{{ tw("feed.empty") }}</p>
    <div v-else class="ws-activity__list">
      <section v-for="day in days" :key="day.key" class="ws-activity__group">
        <h3 class="ws-activity__day">{{ day.label }}</h3>
        <ul class="ws-activity__entries">
          <li v-for="e in day.entries" :key="e.id">
            <component
              :is="labelOf(e).gone ? 'div' : 'button'"
              :type="labelOf(e).gone ? undefined : 'button'"
              class="ws-activity__row"
              :class="{
                'ws-activity__row--unread': !e.read,
                'ws-activity__row--gone': labelOf(e).gone,
                'ws-activity__row--alert': ALERT.has(e.kind),
              }"
              :data-entry="e.id"
              @click="!labelOf(e).gone && emit('go', e)"
            >
              <span class="ws-activity__icon" aria-hidden="true">
                <svg v-if="FAMILY[e.kind] === 'waiting'" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="12" r="9" /><polyline points="12 7 12 12 15 14" />
                </svg>
                <svg v-else-if="FAMILY[e.kind] === 'ended'" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
                </svg>
                <svg v-else-if="FAMILY[e.kind] === 'pr'" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="18" r="2.5" /><line x1="6" y1="8.5" x2="6" y2="15.5" /><path d="M18 15.5V9a3 3 0 0 0-3-3h-4" /><polyline points="13 3 10 6 13 9" />
                </svg>
                <svg v-else-if="FAMILY[e.kind] === 'ci'" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z" /><polyline points="9 12 11 14 15 10" />
                </svg>
                <svg v-else-if="FAMILY[e.kind] === 'review'" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" /><circle cx="12" cy="12" r="3" />
                </svg>
                <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </span>
              <span class="ws-activity__text">
                <span class="ws-activity__meta">
                  <span class="ws-activity__time">{{ timeOf(e.at) }}</span>
                  <span class="ws-activity__task">{{ labelOf(e).task }}</span>
                  <span v-if="labelOf(e).gone" class="ws-activity__gone">{{ tw("feed.gone") }}</span>
                </span>
                <span class="ws-activity__title">{{ e.title }}</span>
                <span v-if="e.body" class="ws-activity__body">{{ e.body }}</span>
              </span>
            </component>
          </li>
        </ul>
      </section>
    </div>
  </section>
</template>

<style scoped>
.ws-activity {
  position: absolute;
  top: var(--space-3);
  right: var(--space-5);
  z-index: 5;
  display: flex;
  flex-direction: column;
  width: min(480px, calc(100% - 2 * var(--space-5)));
  max-height: calc(100% - 2 * var(--space-3));
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-popover);
  overflow: hidden;
}
.ws-activity__head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--color-border);
}
.ws-activity__heading {
  flex: 1;
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
}
.ws-activity__close {
  width: 22px;
  height: 22px;
  border-radius: var(--radius-sm);
}
.ws-activity__empty {
  margin: 0;
  padding: var(--space-6) var(--space-5);
  text-align: center;
  color: var(--color-text-muted);
  font-size: var(--font-size-sm);
}
.ws-activity__list {
  overflow-y: auto;
  padding-bottom: var(--space-2);
}
.ws-activity__day {
  margin: 0;
  padding: var(--space-3) var(--space-5) var(--space-1);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
  color: var(--color-text-muted);
}
.ws-activity__entries {
  list-style: none;
  margin: 0;
  padding: 0 var(--space-2);
}
.ws-activity__row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-3);
  width: 100%;
  padding: var(--space-2) var(--space-3);
  border: none;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--color-text-muted);
  font: inherit;
  text-align: left;
}
button.ws-activity__row {
  cursor: pointer;
}
button.ws-activity__row:hover {
  background: var(--color-bg-hover);
}
button.ws-activity__row:focus-visible {
  outline: 2px solid var(--color-accent);
  outline-offset: -2px;
}
.ws-activity__row--unread {
  color: var(--color-text);
}
.ws-activity__row--unread .ws-activity__title {
  font-weight: var(--font-weight-semibold);
}
.ws-activity__row--gone {
  opacity: 0.6;
}
.ws-activity__row--alert .ws-activity__icon {
  color: var(--color-warning);
}
.ws-activity__icon {
  display: flex;
  padding-top: 2px;
}
.ws-activity__text {
  display: flex;
  flex-direction: column;
  min-width: 0;
  flex: 1;
}
.ws-activity__meta {
  display: flex;
  gap: var(--space-2);
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}
.ws-activity__time {
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}
.ws-activity__task {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-activity__gone {
  flex-shrink: 0;
  font-style: italic;
}
.ws-activity__title,
.ws-activity__body {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-activity__body {
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}
</style>
