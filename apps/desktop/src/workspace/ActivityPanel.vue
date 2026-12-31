<script setup lang="ts">
/**
 * The activity feed, newest first and grouped by day, over the main area:
 * opened from the sidebar's bell, closed by Esc, a click outside or a click on
 * an entry. Never takes the focus on its own; Esc and the close button give it
 * back to the bell. Presentational: the parent reads, clears and selects.
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { useI18n } from "../composables/useI18n";
import { tw, twCount } from "../utils/workspaceStrings";
import WorkspaceEmpty from "./WorkspaceEmpty.vue";
import { activityTone } from "./activityChrome";
import type { FeedEntry, FeedKind } from "./activityFeed";
import { activityFilter, FEED_FILTERS, inFilter, type FeedFilter } from "./activityFilter";
import { feedTitle } from "./feedNavigation";

/** The bell's path data, drawn in the head (14 px) and the empty state (20 px). */
const BELL_PATHS = ["M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9", "M13.7 21a2 2 0 0 1-3.4 0"];

const props = defineProps<{
  /** Newest first (the store's order). */
  entries: readonly FeedEntry[];
  labelOf(e: FeedEntry): { task: string; gone: boolean };
  /** The clock "Today" and "Yesterday" are read against. */
  now: number;
  /** A "Run <Action>…" call is running: its buttons wait for it. */
  launchBusy?: boolean;
}>();
const emit = defineEmits<{
  go: [entry: FeedEntry];
  /** A Bot's skip line: start the same Action by hand, through the form. */
  launch: [entry: FeedEntry];
  /** Both cover what the filter shows, not what it hides. */
  markAllRead: [filter: FeedFilter];
  clear: [filter: FeedFilter];
  close: [];
}>();

const { t, locale } = useI18n();

/** Local calendar day of `at`, as a comparable key. */
function dayKey(at: number): string {
  const d = new Date(at);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}
/**
 * What "Today" is read against: the clock, or the newest entry when it is
 * later (an entry recorded after midnight while the panel stays open).
 */
const today = computed(() => props.entries.reduce((max, e) => Math.max(max, e.at), props.now));
function dayLabel(at: number, anchor: number): string {
  if (dayKey(at) === dayKey(anchor)) return tw("feed.today");
  const y = new Date(anchor);
  y.setDate(y.getDate() - 1);
  if (dayKey(at) === dayKey(y.getTime())) return tw("feed.yesterday");
  const opts: Intl.DateTimeFormatOptions = { weekday: "long", day: "numeric", month: "long" };
  if (new Date(at).getFullYear() !== new Date(anchor).getFullYear()) opts.year = "numeric";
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

/** Each entry's task label, asked once: for its row and for the counts. */
const labels = computed(() => new Map(props.entries.map((e) => [e, props.labelOf(e)])));
const visible = computed(() => props.entries.filter(inFilter(activityFilter.value)));
/** Each filter with its unread count, counted as the bell does: not for a task no longer open. */
const filters = computed(() => {
  const unread = props.entries.filter((e) => !e.read && !labels.value.get(e)!.gone);
  return FEED_FILTERS.map((id) => ({ id, label: tw(`feed.filter.${id}`), unread: unread.filter(inFilter(id)).length }));
});

/** The rows by day, each with its task label. */
const days = computed(() => {
  const out: Array<{ key: string; label: string; rows: Array<{ e: FeedEntry; label: { task: string; gone: boolean } }> }> = [];
  const sorted = [...visible.value].sort((a, b) => b.at - a.at);
  const anchor = today.value;
  for (const e of sorted) {
    const key = dayKey(e.at);
    const row = { e, label: labels.value.get(e)! };
    const last = out[out.length - 1];
    if (last && last.key === key) last.rows.push(row);
    else out.push({ key, label: dayLabel(e.at, anchor), rows: [row] });
  }
  return out;
});
const anyUnread = computed(() => visible.value.some((e) => !e.read));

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
  "bot-started": "ended",
  "bot-skipped": "ended",
  "guard-refused": "ended",
  "guard-moved": "ended",
};

const root = ref<HTMLElement | null>(null);
/** A modal dialog (BaseModal, which teleports to body with aria-modal, or a native <dialog>) open on top. */
const MODAL_OPEN = '[aria-modal="true"], dialog[open]';
function focusBell(): void {
  document.querySelector<HTMLElement>("[data-activity-toggle]")?.focus();
}
/**
 * Closes, and gives the focus back to the bell only when it was in the panel
 * or nowhere: an Esc typed in a terminal closes the panel and leaves the
 * terminal its focus.
 */
function closeToBell(): void {
  const active = document.activeElement;
  const ours = !active || active === document.body || (root.value?.contains(active) ?? false);
  emit("close");
  if (ours) focusBell();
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
  <section id="ws-activity-panel" ref="root" class="ws-activity ws-popover" :aria-label="tw('feed.title')">
    <header class="ws-activity__head ws-pane-head">
      <span class="ws-pane-head__icon" aria-hidden="true"><svg :width="14" :height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path v-for="d in BELL_PATHS" :key="d" :d="d" /></svg></span>
      <h2 class="ws-activity__heading ws-pane-head__title">{{ tw("feed.title") }}</h2>
      <button type="button" class="btn ws-btn--secondary ws-btn--sm" :disabled="!anyUnread" @click="emit('markAllRead', activityFilter)">
        {{ tw("feed.markAllRead") }}
      </button>
      <button type="button" class="btn ws-btn--secondary ws-btn--sm" :disabled="visible.length === 0" @click="emit('clear', activityFilter)">
        {{ tw("feed.clear") }}
      </button>
      <button type="button" class="btn btn--icon ws-activity__close ws-pane-head__close" :aria-label="t('common.close')" @click="closeToBell">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <div v-if="entries.length > 0" class="ws-activity__filters" role="group" :aria-label="tw('feed.filter')">
      <button
        v-for="f in filters"
        :key="f.id"
        type="button"
        class="btn ws-btn--sm"
        :class="f.id === activityFilter ? 'ws-btn--secondary' : 'ws-btn--plain'"
        :aria-pressed="f.id === activityFilter"
        :data-filter="f.id"
        @click="activityFilter = f.id"
      >
        {{ f.label }}
        <template v-if="f.unread > 0">
          <span class="ws-activity__count" aria-hidden="true">{{ f.unread }}</span>
          <span class="ws-activity__sr">{{ twCount(f.unread, "feed.unreadOne", "feed.unreadOther") }}</span>
        </template>
      </button>
    </div>
    <WorkspaceEmpty v-if="visible.length === 0" class="ws-activity__empty" :line="tw(entries.length === 0 ? 'feed.empty' : 'feed.filterEmpty')">
      <template #icon><svg :width="20" :height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path v-for="d in BELL_PATHS" :key="d" :d="d" /></svg></template>
    </WorkspaceEmpty>
    <div v-else class="ws-activity__list">
      <section v-for="day in days" :key="day.key" class="ws-activity__group">
        <h3 class="ws-activity__day">{{ day.label }}</h3>
        <ul class="ws-activity__entries">
          <li v-for="{ e, label } in day.rows" :key="e.id">
            <component
              :is="label.gone ? 'div' : 'button'"
              :type="label.gone ? undefined : 'button'"
              class="ws-activity__row"
              :class="{
                'ws-activity__row--unread': !e.read,
                'ws-activity__row--gone': label.gone,
              }"
              :data-tone="activityTone(e.kind)"
              :data-entry="e.id"
              @click="!label.gone && emit('go', e)"
            >
              <span v-if="!e.read" class="ws-activity__sr">{{ tw("feed.unreadRow") }}</span>
              <span class="ws-activity__icon" aria-hidden="true">
                <svg v-if="FAMILY[e.kind] === 'waiting'" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="12" r="9" /><polyline points="12 7 12 12 15 14" />
                </svg>
                <svg v-else-if="FAMILY[e.kind] === 'ended'" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
                </svg>
                <svg v-else-if="FAMILY[e.kind] === 'pr'" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="18" r="2.5" /><line x1="6" y1="8.5" x2="6" y2="15.5" /><path d="M18 15.5V9a3 3 0 0 0-3-3h-4" /><polyline points="13 3 10 6 13 9" />
                </svg>
                <svg v-else-if="FAMILY[e.kind] === 'ci'" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z" /><polyline points="9 12 11 14 15 10" />
                </svg>
                <svg v-else-if="FAMILY[e.kind] === 'review'" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z" /><circle cx="12" cy="12" r="3" />
                </svg>
                <svg v-else width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
                </svg>
              </span>
              <span class="ws-activity__text">
                <span class="ws-activity__meta">
                  <span class="ws-activity__time">{{ timeOf(e.at) }}</span>
                  <span class="ws-activity__task">{{ label.task }}</span>
                  <span v-if="label.gone" class="ws-activity__gone">{{ tw("feed.gone") }}</span>
                </span>
                <span class="ws-activity__title">{{ feedTitle(e) }}</span>
                <span v-if="e.body" class="ws-activity__body">{{ e.body }}</span>
              </span>
            </component>
            <button
              v-if="e.launch && !label.gone"
              type="button"
              class="btn ws-btn--secondary ws-btn--sm ws-activity__launch"
              :disabled="launchBusy"
              @click="emit('launch', e)"
            >
              {{ tw("feed.launchByHand", e.actionName || e.launch.key) }}
            </button>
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
  overflow: hidden;
}
.ws-activity__filters {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  padding: 8px 16px 4px;
}
.ws-activity__count {
  padding: 0 5px;
  border-radius: 5px;
  background: var(--ws-seg-count-bg);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
}
.ws-activity__list {
  overflow-y: auto;
  padding: 4px 0 8px;
}
.ws-activity__day {
  margin: 0;
  padding: 12px 16px 6px;
  font-size: var(--font-size-xs);
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--ws-text-muted);
}
/* The trunk: events hang off it, each with a node marker on the line. */
.ws-activity__entries {
  list-style: none;
  margin: 0 10px 0 26px;
  padding: 0 0 0 16px;
  border-left: 2px solid var(--ws-trunk);
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.ws-activity__row {
  position: relative;
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: 100%;
  padding: 7px 8px;
  border: none;
  border-radius: 8px;
  background: none;
  color: var(--ws-text-muted);
  font: inherit;
  text-align: left;
}
button.ws-activity__row {
  cursor: pointer;
}
button.ws-activity__row:hover {
  background: var(--ws-hover);
}
button.ws-activity__row:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: -2px;
}
.ws-activity__row--unread {
  color: var(--ws-text);
}
.ws-activity__row--unread .ws-activity__title {
  font-weight: var(--font-weight-semibold);
}
/* A gone task: its label muted by colour ("no longer open" readable). */
.ws-activity__row--gone .ws-activity__task {
  color: var(--ws-text-muted);
}
.ws-activity__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
/* left: -(16 padding + 1 half trunk + 10 half node) puts the node's centre on the trunk. */
.ws-activity__icon {
  position: absolute;
  left: -27px;
  top: 7px;
  width: 20px;
  height: 20px;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  border: 2px solid currentColor;
  background: var(--ws-panel);
  color: var(--ws-idle);
}
.ws-activity__row[data-tone="waiting"] .ws-activity__icon {
  color: var(--ws-waiting-ring);
}
.ws-activity__row[data-tone="you"] .ws-activity__icon {
  color: var(--ws-you);
}
.ws-activity__row[data-tone="pr"] .ws-activity__icon {
  color: var(--ws-pr-ring);
}
.ws-activity__row[data-tone="danger"] .ws-activity__icon {
  color: var(--ws-danger-text);
}
.ws-activity__row[data-tone="working"] .ws-activity__icon {
  color: var(--ws-working);
}
/* "Run <Action>…": under its row, aligned with the row's text. */
.ws-activity__launch {
  margin: 0 0 6px 8px;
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
  color: var(--ws-text-muted);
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
  color: var(--ws-text-muted);
}
</style>
