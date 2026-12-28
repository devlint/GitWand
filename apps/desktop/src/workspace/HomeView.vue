<script lang="ts">
import { ref } from "vue";

/** Quiet unfolded: kept while the app runs, folded again at each launch. */
export const quietOpen = ref(false);
</script>

<script setup lang="ts">
/**
 * The workspace's home: Resume, what waits for you, what runs, what happened
 * since, and the quiet tasks. Drawn from the model of homeItems.ts; the parent
 * selects, answers and reads. A section with nothing in it is not drawn, and
 * what could not be read says so. Nothing in "For you" can be dismissed: a line
 * leaves when its cause does.
 *
 * Keyboard: the For you items are one list (arrows, Home, End, one tab stop);
 * Enter opens the item. A permission's card keeps its own buttons, reached with Tab.
 *
 * Focus: `focusHeading` asks for the heading (answered by `focused`). When what
 * held the focus here is moved, it gets it back; when it goes (a request
 * answered), its item takes the focus, else the heading.
 */
import { computed, nextTick, onBeforeUpdate, onUpdated, reactive, watch } from "vue";
import { useI18n } from "../composables/useI18n";
import { isDisplayed, isField } from "../utils/focusVisible";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";
import PermissionCard from "./PermissionCard.vue";
import { activityTone, type ActivityTone } from "./activityChrome";
import type { FeedEntry } from "./activityFeed";
import { feedTitle } from "./feedNavigation";
import type { HomeModel, HomeNotice, QuietRow, RunningRow, TaskItem, UnownedItem } from "./homeItems";
import { waitingMinutes } from "./taskSummary";
import type { PendingRequest } from "./usePermissionRequests";

type AgentItem = Extract<TaskItem, { kind: "agent" }>;

const props = defineProps<{
  model: HomeModel;
  resume: { title: string; repoName: string } | null;
  /** An open repository has not been listed yet: said here, the rest stays. */
  listing?: boolean;
  /** The clock durations and "today" are read against. */
  now: number;
  agentNameOf(r: PendingRequest): string;
  tabLabelOf(r: PendingRequest): string | undefined;
  /** The name of the agent an item is about, and whether it is a background run. */
  agentOf(item: AgentItem): { name: string; run: boolean };
  /** An agent's display name, from its type. */
  agentTypeName(type: string): string;
  feedLabelOf(e: FeedEntry): { task: string; gone: boolean };
  /** Ids whose answer is being sent. */
  busy: { has(id: string): boolean };
  /** Ids answered elsewhere first. */
  stale: { has(id: string): boolean };
  /** The workspace asks for focus on the heading, on mount too. */
  focusHeading: boolean;
}>();
const emit = defineEmits<{
  resume: [];
  open: [item: TaskItem | UnownedItem];
  answer: [r: PendingRequest, decision: "allow" | "deny", reason?: string];
  entry: [e: FeedEntry];
  markAllRead: [];
  /** The Activity panel, for the entries not shown here. */
  activity: [];
  running: [taskPath: string, repoPath: string];
  quiet: [taskPath: string, repoPath: string];
  focused: [];
}>();

const { locale } = useI18n();

// ─── For you: the items in one list, each under its own id ───────────
/** Two items can carry one key (a branch checked out in two forced worktrees). */
const forYou = computed(() => {
  const seen = new Map<string, number>();
  const uid = (key: string) => {
    const n = (seen.get(key) ?? 0) + 1;
    seen.set(key, n);
    return n === 1 ? key : `${key}~${n}`;
  };
  const groups = props.model.forYou.map((group) => ({ group, rows: group.items.map((item) => ({ item, uid: uid(item.key) })) }));
  const unowned = props.model.unowned.map((item) => ({ item, uid: uid(item.key) }));
  /** Every item, in the order it is drawn. */
  const items: { item: TaskItem | UnownedItem; uid: string }[] = [...groups.flatMap((g) => g.rows), ...unowned];
  return { groups, unowned, items, uids: items.map((r) => r.uid) };
});
const hasForYou = computed(() => forYou.value.uids.length > 0 || props.model.notices.length > 0);

const root = ref<HTMLElement | null>(null);
const heading = ref<HTMLElement | null>(null);
/** The list's one tab stop; the first item until another is focused. */
const current = ref<string | null>(null);
const tabStop = computed(() => (current.value !== null && forYou.value.uids.includes(current.value) ? current.value : forYou.value.uids[0]));
const tabindexOf = (uid: string) => (tabStop.value === uid ? 0 : -1);
// The current item gone: the one that takes its place, else the last.
watch(
  () => forYou.value.uids,
  (now, before) => {
    if (current.value === null || now.includes(current.value)) return;
    current.value = now[Math.min(Math.max(0, before.indexOf(current.value)), now.length - 1)] ?? null;
  },
);

function onListKeydown(e: KeyboardEvent) {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const el = e.target as HTMLElement;
  // From an item itself: a card's buttons, reason field and summary keep their keys.
  if (!el.classList.contains("ws-home__item")) return;
  const items = [...(root.value?.querySelectorAll<HTMLElement>(".ws-home__item") ?? [])];
  const i = items.indexOf(el);
  let next: number;
  if (e.key === "ArrowDown") next = Math.min(i + 1, items.length - 1);
  else if (e.key === "ArrowUp") next = Math.max(i - 1, 0);
  else if (e.key === "Home") next = 0;
  else if (e.key === "End") next = items.length - 1;
  else if (e.key === "Enter") {
    // Prevented: a button item would also click.
    e.preventDefault();
    const row = forYou.value.items[i];
    if (!e.repeat && row) emit("open", row.item);
    return;
  } else return;
  e.preventDefault();
  items[next]?.focus();
}

// ─── Focus ───────────────────────────────────────────────────────────
/** A modal dialog (BaseModal, the palette) or a native <dialog> open on top. */
const MODAL_OPEN = '[aria-modal="true"], dialog[open]';
/**
 * The exact element that has the focus in the home, and the item it is in. A
 * reorder moves the keyed nodes, which drops the focus to <body>; a card also
 * replaces its own buttons, or disables them while the answer is sent.
 */
let held: { el: HTMLElement; item: HTMLElement | null } | null = null;
/** From before this update to after it: a focus lost then was not given up. */
let updating = false;
let selection: [number, number, "forward" | "backward" | "none" | undefined] | null = null;

function hold(el: HTMLElement) {
  held = { el, item: el.closest<HTMLElement>(".ws-home__item") };
}
function onFocusin(e: FocusEvent) {
  hold(e.target as HTMLElement);
}
function onFocusout(e: FocusEvent) {
  const el = e.target as HTMLElement;
  // The user left it. Not so when it was moved, removed or disabled under them.
  if (!updating && el.isConnected && (e.relatedTarget !== null || !el.matches(":disabled"))) held = null;
}
onBeforeUpdate(() => {
  updating = true;
  selection = null;
  const el = document.activeElement;
  if (!(el instanceof HTMLElement) || !root.value?.contains(el)) return;
  // Also when the window is in the background, where a focusout came first.
  hold(el);
  if ((el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.selectionStart !== null) {
    selection = [el.selectionStart, el.selectionEnd ?? el.selectionStart, el.selectionDirection ?? undefined];
  }
});
onUpdated(() => {
  updating = false;
  if (held === null) return;
  const active = document.activeElement;
  // Held elsewhere, or about to be: a dialog and the palette keep it.
  if ((active && active !== document.body) || document.querySelector(MODAL_OPEN)) return;
  const { el, item } = held;
  // In place, every time: what is being read must not scroll away.
  if (el.isConnected) {
    // Without effect while it is disabled: tried again at the next update.
    el.focus({ preventScroll: true });
    if (selection && document.activeElement === el) (el as HTMLInputElement).setSelectionRange(...selection);
    return;
  }
  held = null;
  (item?.isConnected ? item : heading.value)?.focus({ preventScroll: true });
});
/**
 * What the user is busy with outside the home: a dialog, or a field on screen
 * (a rename, whose text is saved when the focus goes). Not a task's field: its
 * view is hidden by the home.
 */
function busyElsewhere(): boolean {
  const el = document.activeElement;
  if (!el || root.value?.contains(el)) return false;
  return !!el.closest(MODAL_OPEN) || (isField(el) && isDisplayed(el));
}
/** Goes up when the page is scrolled back to the top: the cards move. */
const toTop = ref(0);
watch(
  () => props.focusHeading,
  async (ask) => {
    if (!ask) return;
    await nextTick();
    // Withdrawn meanwhile (a dialog opened, the home left).
    if (!props.focusHeading || !heading.value) return;
    // The home's chunk lands late: the focus may be in use by then.
    if (busyElsewhere()) return void emit("focused");
    if (root.value && root.value.scrollTop !== 0) {
      root.value.scrollTop = 0;
      toTop.value++;
    }
    heading.value.focus();
    emit("focused");
  },
  { immediate: true },
);

// ─── Permission cards ────────────────────────────────────────────────
const shapes = reactive(new Map<string, string>());
function onShape(uid: string, s: { expanded: boolean; denying: boolean; stale: boolean }) {
  shapes.set(uid, `${s.expanded ? "e" : ""}${s.denying ? "d" : ""}${s.stale ? "s" : ""}`);
}
watch(
  () => forYou.value.uids,
  (uids) => {
    for (const id of [...shapes.keys()]) if (!uids.includes(id)) shapes.delete(id);
  },
);
/** Anything that moves a card on the page: its Allow waits a moment again. */
const layout = computed(() =>
  JSON.stringify([toTop.value, props.listing ?? false, props.resume?.title ?? null, forYou.value.uids.map((id) => [id, shapes.get(id) ?? ""])]),
);

// ─── Lines ───────────────────────────────────────────────────────────
type Tone = ActivityTone;

/** An item's line and its marker's colour. */
function lineOf(item: TaskItem | UnownedItem): { text: string; tone: Tone } {
  switch (item.kind) {
    case "permission":
      return { text: tw("perm.asks", props.agentNameOf(item.request), item.request.toolName), tone: "waiting" };
    case "agent": {
      const { name, run } = props.agentOf(item);
      if (item.status === "blocked") return { text: tw(run ? "feed.runBlocked" : "feed.blocked", name), tone: "waiting" };
      return { text: tw(run ? "feed.runYourTurnBare" : "feed.yourTurn", name), tone: "you" };
    }
    case "conflicts":
      return { text: twCount(item.count, "home.item.conflictsOne", "home.item.conflictsOther"), tone: "danger" };
    case "meeting":
      return { text: twCount(item.count, "home.item.meetingOne", "home.item.meetingOther", item.ref), tone: "waiting" };
    case "pr":
      return prLine(item);
    case "review":
      return { text: tw("home.item.review", item.pr.number, item.pr.title), tone: "you" };
    case "assigned":
      return { text: tw("home.item.assigned", item.pr.number, item.pr.title), tone: "you" };
    default: {
      const unknown: never = item;
      return unknown;
    }
  }
}
function prLine(item: Extract<TaskItem, { kind: "pr" }>): { text: string; tone: Tone } {
  const n = item.pr.number;
  switch (item.case) {
    case "review":
      return { text: tw("home.item.review", n, item.pr.title), tone: "you" };
    case "ci":
      return { text: tw("home.item.ci", n), tone: "danger" };
    case "changes":
      return { text: tw("home.item.changes", n), tone: "waiting" };
    case "conflicts":
      return { text: tw("home.item.prConflicts", n), tone: "danger" };
    case "merge":
      return { text: tw("home.item.merge", n), tone: "pr" };
    default: {
      const unknown: never = item.case;
      return unknown;
    }
  }
}
/** An item's spoken name: its line, then the task or not, then the repository. */
const nameOf = (item: TaskItem | UnownedItem) => twJoin([lineOf(item).text, "title" in item ? item.title : "", item.repoName]);

function noticeText(n: HomeNotice): string {
  switch (n.kind) {
    case "reading":
      return tw("home.reading");
    case "offline":
      return tw("home.offline");
    case "blocked":
      return tw("home.blocked");
    case "failed":
      return tw("home.prsFailed", n.repoName);
    default: {
      const unknown: never = n;
      return unknown;
    }
  }
}

/** Empty when the start is not known. */
function durationOf(r: RunningRow): string {
  if (r.since <= 0) return "";
  const m = waitingMinutes(r.since, props.now);
  if (m < 1) return tw("home.running.justStarted");
  return m < 60 ? tw("home.running.minutes", m) : tw("home.running.hours", Math.floor(m / 60), m % 60);
}
const runningText = (r: RunningRow) => twJoin([...r.agents.map((a) => props.agentTypeName(a)), durationOf(r)]);

/** The time, with the day when it is not today's. */
function timeOf(at: number): string {
  const today = new Date(Math.max(props.now, at)).toDateString() === new Date(at).toDateString();
  const opts: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", ...(today ? {} : { weekday: "short" }) };
  try {
    return new Date(at).toLocaleString(locale.value, opts);
  } catch {
    return new Date(at).toLocaleString(undefined, opts);
  }
}

function quietText(r: QuietRow): string {
  if (r.unreadable) return tw("home.quiet.unreadable");
  const files =
    r.files === null ? "" : r.files === 0 ? tw("home.quiet.noChanges") : twCount(r.files, "home.quiet.filesOne", "home.quiet.filesOther");
  const pr = r.pr && tw(r.pr.draft ? "home.quiet.prDraft" : r.pr.waiting ? "home.quiet.prWaiting" : "home.quiet.prOpen", r.pr.number);
  return twJoin([files, pr ?? "", r.idle ? tw("home.quiet.idle") : ""]);
}
</script>

<template>
  <div ref="root" class="ws-home" @focusin="onFocusin" @focusout="onFocusout">
    <header class="ws-home__head">
      <h2 ref="heading" class="ws-home__title" tabindex="-1">{{ tw("home.title") }}</h2>
      <button v-if="resume" type="button" class="btn ws-btn--primary ws-home__resume" @click="emit('resume')">
        <span>{{ tw("home.resume", resume.title) }}</span>
        <span class="ws-home__resume-repo">{{ resume.repoName }}</span>
      </button>
    </header>
    <!-- Always there: a live region inserted with its text is not announced. -->
    <div class="ws-home__listing" role="status">{{ listing ? tw("loadingTasks") : "" }}</div>

    <section v-if="hasForYou" class="ws-home__section" data-section="for-you">
      <h3 class="ws-home__section-title">{{ tw("home.section.forYou") }}</h3>
      <div v-if="forYou.uids.length > 0" class="ws-home__groups" @keydown="onListKeydown">
        <div v-for="{ group, rows } in forYou.groups" :key="group.taskPath" class="ws-home__group" :data-task="group.taskPath">
          <h4 class="ws-home__where">
            <span class="ws-home__task">{{ group.title }}</span>
            <span class="ws-home__repo" :title="group.repoPath">{{ group.repoName }}</span>
          </h4>
          <ul class="ws-home__list">
            <li v-for="({ item, uid }, i) in rows" :key="uid">
              <!-- Not a button: the card has its own, and its text can be selected. -->
              <div
                v-if="item.kind === 'permission'"
                class="ws-home__item ws-home__item--card"
                role="group"
                :aria-label="nameOf(item)"
                :data-kind="item.kind"
                :data-key="item.key"
                :tabindex="tabindexOf(uid)"
                @focusin="current = uid"
              >
                <PermissionCard
                  :request="item.request"
                  :position="i"
                  :layout="layout"
                  :agent-name="agentNameOf(item.request)"
                  :tab-label="tabLabelOf(item.request)"
                  :busy="busy.has(item.request.requestId)"
                  :stale="stale.has(item.request.requestId)"
                  @answer="(decision, reason) => emit('answer', item.request, decision, reason)"
                  @shape="(shape) => onShape(uid, shape)"
                >
                  <template v-if="item.request.tabId !== null" #title-end>
                    <button
                      type="button"
                      class="btn ws-btn--secondary ws-btn--sm ws-home__go"
                      :aria-label="twJoin([tw('perm.goToTab'), item.title, item.repoName])"
                      @click="emit('open', item)"
                    >
                      {{ tw("perm.goToTab") }}
                    </button>
                  </template>
                </PermissionCard>
              </div>
              <button
                v-else
                type="button"
                class="ws-home__item ws-home__row"
                :aria-label="nameOf(item)"
                :data-kind="item.kind"
                :data-key="item.key"
                :data-tone="lineOf(item).tone"
                :tabindex="tabindexOf(uid)"
                @focusin="current = uid"
                @click="emit('open', item)"
              >
                <span class="ws-home__dot" aria-hidden="true" />
                <span class="ws-home__line">{{ lineOf(item).text }}</span>
              </button>
            </li>
          </ul>
        </div>

        <div v-if="forYou.unowned.length > 0" class="ws-home__group ws-home__unowned">
          <h4 class="ws-home__where">{{ tw("home.unowned") }}</h4>
          <ul class="ws-home__list">
            <li v-for="{ item, uid } in forYou.unowned" :key="uid">
              <div
                class="ws-home__item ws-home__row"
                role="group"
                :aria-label="nameOf(item)"
                :data-kind="item.kind"
                :data-key="item.key"
                :data-tone="lineOf(item).tone"
                :tabindex="tabindexOf(uid)"
                @focusin="current = uid"
                @click="emit('open', item)"
              >
                <span class="ws-home__dot" aria-hidden="true" />
                <span class="ws-home__line">{{ lineOf(item).text }}</span>
                <span class="ws-home__repo" :title="item.pr.repoPath">{{ item.repoName }}</span>
                <button
                  type="button"
                  class="btn ws-btn--secondary ws-btn--sm ws-home__make-task"
                  :aria-label="twJoin([tw('home.makeTask'), `#${item.pr.number} ${item.pr.title}`, item.repoName])"
                  :tabindex="tabindexOf(uid)"
                  @click.stop="emit('open', item)"
                >
                  {{ tw("home.makeTask") }}
                </button>
              </div>
            </li>
          </ul>
        </div>
      </div>
      <p
        v-for="(n, i) in model.notices"
        :key="i"
        class="ws-home__notice"
        :data-notice="n.kind"
        :title="n.kind === 'failed' ? n.repoPath : undefined"
      >{{ noticeText(n) }}</p>
    </section>

    <section v-if="model.running.length > 0" class="ws-home__section" data-section="running">
      <h3 class="ws-home__section-title">{{ tw("home.section.running") }}</h3>
      <ul class="ws-home__list">
        <li v-for="r in model.running" :key="r.taskPath">
          <button type="button" class="ws-home__row ws-home__running-row" data-tone="working" @click="emit('running', r.taskPath, r.repoPath)">
            <span class="ws-home__dot" aria-hidden="true" />
            <span class="ws-home__task">{{ r.title }}</span>
            <span class="ws-home__repo" :title="r.repoPath">{{ r.repoName }}</span>
            <span class="ws-home__state">{{ runningText(r) }}</span>
          </button>
        </li>
      </ul>
    </section>

    <section v-if="model.since.length > 0" class="ws-home__section" data-section="since">
      <div class="ws-home__section-head">
        <h3 class="ws-home__section-title">{{ tw("home.section.since") }}</h3>
        <button type="button" class="btn ws-btn--secondary ws-btn--sm ws-home__mark-read" @click="emit('markAllRead')">{{ tw("feed.markAllRead") }}</button>
      </div>
      <ul class="ws-home__list">
        <li v-for="e in model.since" :key="e.id">
          <button type="button" class="ws-home__row ws-home__entry" :data-entry="e.id" :data-tone="activityTone(e.kind)" @click="emit('entry', e)">
            <span class="ws-home__dot" aria-hidden="true" />
            <span class="ws-home__line">{{ feedTitle(e) }}</span>
            <span class="ws-home__repo">{{ feedLabelOf(e).task }}</span>
            <span class="ws-home__state">{{ timeOf(e.at) }}</span>
          </button>
        </li>
      </ul>
      <button v-if="model.sinceMore > 0" type="button" class="btn ws-btn--link ws-btn--sm ws-home__more" @click="emit('activity')">
        {{ tw("home.sinceMore", model.sinceMore) }}
      </button>
    </section>

    <section v-if="model.quiet.length > 0" class="ws-home__section" data-section="quiet">
      <h3 class="ws-home__section-title">
        <button type="button" class="ws-home__quiet-toggle" :aria-expanded="quietOpen" @click="quietOpen = !quietOpen">
          <svg class="ws-home__chevron" width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="6 9 12 15 18 9" />
          </svg>
          <span>{{ tw("home.section.quiet") }}</span>
          <span class="ws-home__quiet-count">{{ twCount(model.quiet.length, "home.quietCountOne", "home.quietCountOther") }}</span>
        </button>
      </h3>
      <ul v-if="quietOpen" class="ws-home__list">
        <li v-for="r in model.quiet" :key="r.taskPath">
          <button type="button" class="ws-home__row ws-home__quiet-row" data-tone="idle" @click="emit('quiet', r.taskPath, r.repoPath)">
            <span class="ws-home__dot" aria-hidden="true" />
            <span class="ws-home__task">{{ r.title }}</span>
            <span class="ws-home__repo" :title="r.repoPath">{{ r.repoName }}</span>
            <span class="ws-home__state">{{ quietText(r) }}</span>
          </button>
        </li>
      </ul>
    </section>
  </div>
</template>

<style scoped>
.ws-home {
  container-type: inline-size;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 24px;
  padding: 20px 24px 24px;
  background: radial-gradient(600px 120px at 10% 0%, var(--ws-halo-header), transparent) no-repeat;
  color: var(--ws-text);
  font-size: var(--font-size-base);
}
.ws-home > * {
  flex: none;
  width: 100%;
  max-width: 860px;
  min-width: 0;
}
.ws-home__head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
}
.ws-home__title {
  margin: 0;
  font-size: 19px;
  font-weight: 700;
  letter-spacing: -0.01em;
  color: var(--ws-text);
}
/* Focused by program only, and nothing to operate: no ring. */
.ws-home__title:focus {
  outline: none;
}
/* A long task name wraps: the button never leaves the centre. */
.ws-home__resume {
  flex-wrap: wrap;
  max-width: 100%;
  white-space: normal;
  overflow-wrap: anywhere;
}
.ws-home__resume > span {
  min-width: 0;
}
.ws-home__resume-repo {
  font-weight: var(--font-weight-regular, 400);
}
.ws-home__listing {
  color: var(--ws-text-muted);
}
/* Kept in the page for its announcements, out of the layout while silent. */
.ws-home__listing:empty {
  margin-bottom: -24px;
}
.ws-home__section {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ws-home__section-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.ws-home__section-title {
  margin: 0;
  font-size: var(--font-size-xs);
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--ws-text-muted);
}
.ws-home__groups {
  display: flex;
  flex-direction: column;
  gap: 16px;
}
.ws-home__group {
  display: flex;
  flex-direction: column;
  gap: 6px;
  min-width: 0;
}
.ws-home__where {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 2px 8px;
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  color: var(--ws-text);
}
/* Names wrap, never cut: which task and repository a line is about must read in full. */
.ws-home__task,
.ws-home__repo,
.ws-home__line,
.ws-home__state,
.ws-home__notice {
  min-width: 0;
  overflow-wrap: anywhere;
}
.ws-home__task {
  font-family: var(--font-mono);
  color: var(--ws-text);
}
.ws-home__repo,
.ws-home__state {
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-regular, 400);
  color: var(--ws-text-muted);
}
.ws-home__state {
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}
.ws-home__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.ws-home__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 10px;
  width: 100%;
  box-sizing: border-box;
  padding: 9px 12px;
  border: 1px solid var(--ws-inset-border);
  border-radius: var(--ws-radius-row);
  background: var(--ws-inset);
  color: var(--ws-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.ws-home__row:hover {
  background: var(--ws-raised);
}
/* The muted text needs a step more contrast on the hovered row. */
.ws-home__row:hover :is(.ws-home__repo, .ws-home__state) {
  color: var(--ws-text-secondary);
}
.ws-home__item:focus-visible,
.ws-home__row:focus-visible,
.ws-home__quiet-toggle:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: 2px;
}
.ws-home__item--card {
  border-radius: var(--ws-radius-frame);
}
/* Inside: the lines next to a card are 4px away. */
.ws-home__item--card:focus-visible {
  outline-offset: -2px;
}
.ws-home__line {
  flex: 1 1 14em;
}
/* A narrow centre: a pull request's title on the whole row, the rest under its text (the dot and its gap: 18px). */
@container (max-width: 560px) {
  .ws-home__unowned .ws-home__line {
    flex-basis: calc(100% - 18px);
  }
  .ws-home__unowned .ws-home__row .ws-home__repo {
    flex: 1 0 calc(100% - 18px);
    margin-left: 18px;
  }
  .ws-home__unowned .ws-home__make-task {
    margin-left: 18px;
  }
}
.ws-home__dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--ws-idle);
}
.ws-home__row[data-tone="waiting"] .ws-home__dot {
  background: var(--ws-waiting-ring);
}
.ws-home__row[data-tone="you"] .ws-home__dot {
  background: var(--ws-you);
}
.ws-home__row[data-tone="pr"] .ws-home__dot {
  background: var(--ws-pr-ring);
}
.ws-home__row[data-tone="danger"] .ws-home__dot {
  background: var(--ws-danger-text);
}
.ws-home__row[data-tone="working"] .ws-home__dot {
  background: var(--ws-working);
}
.ws-home__more {
  align-self: flex-start;
}
.ws-home__go {
  flex: none;
  margin-left: auto;
}
.ws-home__notice {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--ws-text-muted);
}
.ws-home__notice[data-notice="failed"] {
  color: var(--ws-danger-text);
}
/* The heading's own type, on a button that folds the list. */
.ws-home__quiet-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  margin-left: -4px;
  padding: 4px;
  border: 0;
  border-radius: var(--ws-radius-sm);
  background: transparent;
  color: inherit;
  font: inherit;
  letter-spacing: inherit;
  text-transform: inherit;
  cursor: pointer;
}
.ws-home__quiet-toggle:hover {
  background: var(--ws-hover);
}
.ws-home__quiet-toggle[aria-expanded="false"] .ws-home__chevron {
  transform: rotate(-90deg);
}
.ws-home__quiet-count {
  font-weight: var(--font-weight-regular, 400);
  letter-spacing: normal;
  text-transform: none;
}
</style>
