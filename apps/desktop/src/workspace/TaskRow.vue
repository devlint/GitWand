<script setup lang="ts">
/**
 * One task (a worktree) in the sidebar: its name (or label) and, when it is
 * not what the name gives, its branch; a "…" menu button (also the row's
 * context menu) with Rename, Archive and, while an agent lives, Interrupt and
 * Stop. Presentational: what is chosen goes up as events.
 */
import { computed, nextTick, onBeforeUnmount, ref, useId, useTemplateRef } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import { useI18n } from "../composables/useI18n";
import { tw, twCount, twJoin } from "../utils/workspaceStrings";
import { forgeDisplayName } from "../utils/forgeNames";
import { waitingMinutes, type AgentType, type SessionSummary } from "./taskSummary";
import type { Task } from "./useTasks";
import { encountersText, meetingText, type TaskMeeting } from "./taskMeeting";
import { rowFilesToDecide, type TaskEncounters } from "./taskPairs";
import { rowPrText, type RowPr } from "./rowPr";
import { interruptLabel, stopLabel, type TaskControls } from "./sessionControl";
import { formatStatCount, showsStat, type TaskStat } from "./taskStats";
import { branchUnderName, taskTitle } from "./taskLabel";
import { taskNodeLook } from "./taskNode";
import { rowSubtitle, STATUS_LABEL_KEY } from "./taskSubtitle";

const props = defineProps<{
  task: Task;
  selected: boolean;
  summary: SessionSummary;
  /** The clock the waiting minutes are read against. */
  now: number;
  /** The task's pull request, as far as it is known. */
  pr?: RowPr | null;
  /** Unread activity feed entries of this task (the mark shows above 0, never on the selected row). */
  feedUnread?: number;
  /** The task's lines added / removed; nothing is shown while unknown, truncated or 0/0. */
  stat?: TaskStat | null;
  /** What merging its target would run into; a mark shows when a file needs a person. */
  meeting?: TaskMeeting | null;
  /** The other tasks it will conflict with, under the same mark. */
  encounters?: TaskEncounters | null;
  /** How many of its agents can be interrupted and stopped now. */
  controls?: TaskControls | null;
  /** Minutes its working agent has shown nothing, once that is unusual. */
  silent?: number | null;
}>();

const emit = defineEmits<{
  /** `true` when chosen with the keyboard (a click with no pointer). */
  select: [keyboard?: true];
  /** The new name; null clears it (an empty field). */
  rename: [name: string | null];
  archive: [];
  /** Opens the Actions picker for this task. */
  runAction: [];
  /** Ends the turn of its working agents. */
  interruptAgents: [];
  /** Stops its agents (asked first). */
  stopAgents: [];
  /** Shows the pull request: in the pane on GitHub, else in the browser. */
  showPr: [];
  /** Hides the merged-PR hint for this PR number. */
  dismissPr: [number: number];
}>();

const { t, locale } = useI18n();
const stat = computed(() => {
  const s = props.stat;
  if (!showsStat(s)) return null;
  const fmt = (n: number) => formatStatCount(n, locale.value);
  return {
    add: s.additions > 0 ? "+" + fmt(s.additions) : "",
    del: s.deletions > 0 ? "\u2212" + fmt(s.deletions) : "",
    spoken: twJoin([
      s.additions > 0 ? twCount(s.additions, "row.addedOne", "row.addedOther") : "",
      s.deletions > 0 ? twCount(s.deletions, "row.removedOne", "row.removedOther") : "",
    ]),
  };
});
const toDecide = computed(() => rowFilesToDecide(props.meeting, props.encounters));
const merged = computed(() => (props.pr?.state === "merged" ? props.pr : null));
const prText = computed(() => (props.pr ? rowPrText(props.pr) : ""));
/** The menu's entry: the pull request view reads GitHub only. */
const prEntry = computed(() => {
  const pr = props.pr;
  if (!pr) return "";
  return pr.forge === "github" ? tw("row.prShow", pr.number) : tw("row.prOpenOn", pr.number, forgeDisplayName(pr.forge) ?? "Web");
});
/** One sentence per source: the target, then each task. */
const meetingLines = computed(() => [meetingText(props.meeting), ...encountersText(props.encounters)].filter(Boolean));
/** An agent's name as the "+" menu says it: read with its icon by assistive tech. */
const AGENT_NAMES: Record<AgentType, () => string> = {
  claude: () => t("terminal.menuClaude"),
  codex: () => t("terminal.menuCodex"),
  opencode: () => t("terminal.menuOpenCode"),
  antigravity: () => t("terminal.menuAntigravity"),
  vibe: () => t("terminal.menuVibe"),
};

const label = computed(() => taskTitle(props.task));
const branch = computed(() => branchUnderName(props.task));
/**
 * The row's tooltip: the listing's error when there is one, else the label in
 * full while the ellipsis cuts it (checked on hover, against the row's label).
 * A silent agent is said there too, and in the row's name.
 */
const silentText = computed(() => (typeof props.silent === "number" ? tw("statusBar.silent", props.silent) : ""));
const rowTooltip = computed(() =>
  props.task.error
    ? props.task.error
    : silentText.value
      ? `${label.value}\n${silentText.value}`
      : {
        text: label.value,
        when: (el: HTMLElement) => {
          const text = el.querySelector<HTMLElement>(".ws-row__label");
          return !!text && text.scrollWidth > text.clientWidth;
        },
      },
);
const feedMark = computed(() => {
  const n = props.feedUnread ?? 0;
  if (n <= 0 || props.selected) return null;
  return { text: n > 99 ? "99+" : String(n), label: twCount(n, "feed.unreadOne", "feed.unreadOther") };
});
const liveText = computed(() =>
  props.summary.live === 1 ? tw("liveOne") : tw("liveOther", props.summary.live),
);
/** Blocked and your-turn rows say so and for how long. */
const waiting = computed(() => {
  const { status, since } = props.summary;
  if (status !== "blocked" && status !== "yourTurn") return null;
  return {
    status,
    text: status === "blocked" ? tw("row.needsAnswer") : tw("row.yourTurn"),
    minutes: since === null ? "" : tw("row.waitedMinutes", waitingMinutes(since, props.now)),
  };
});
/** The state node's colour and fill; a live status wins over the merged-PR hint. */
const nodeLook = computed(() => taskNodeLook(props.summary.status, merged.value !== null));
/** Line 2 after the branch: agents, status, minutes waited. */
const subtitle = computed(() =>
  rowSubtitle({
    summary: props.summary,
    agentName: (a) => AGENT_NAMES[a](),
    statusLabel: (s) => tw(STATUS_LABEL_KEY[s]),
    waited: waiting.value?.minutes ?? "",
    listSep: tw("status.sep"),
  }),
);
/**
 * What assistive tech reads after the label: the agents' names, then the live
 * count, as a list in the UI language ("Claude Code, Codex, 2 live sessions"),
 * so they are not run together. Empty when there is nothing to say.
 */
const spokenSessions = computed(() => {
  const items = props.summary.agents.map((a) => AGENT_NAMES[a]());
  if (stat.value) items.unshift(stat.value.spoken);
  // A merged one is said by its strip, below the row.
  if (!merged.value && prText.value) items.unshift(prText.value);
  items.push(...meetingLines.value);
  if (waiting.value) items.push(twJoin([waiting.value.text, waiting.value.minutes]));
  else if (props.summary.status) items.push(tw(STATUS_LABEL_KEY[props.summary.status]));
  if (silentText.value) items.push(silentText.value);
  if (props.summary.live > 0) items.push(liveText.value);
  if (items.length === 0) return "";
  return twJoin(items);
});

// ─── Actions: a menu button (WAI-ARIA menu button pattern) ───────────
/** Without a registry id (the registry is unreadable) nothing can be renamed or archived. */
const hasActions = computed(() => props.task.id !== null);
/** Never on the main checkout. */
const canArchive = computed(() => hasActions.value && !props.task.isMain);

const menuId = useId();
const menuOpen = ref(false);
const more = useTemplateRef<HTMLButtonElement>("more");
const menu = useTemplateRef<HTMLUListElement>("menu");
const rowButton = useTemplateRef<HTMLButtonElement>("rowButton");

function menuItems(): HTMLElement[] {
  return [...(menu.value?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
}

function onOutside(e: MouseEvent) {
  const target = e.target as Node;
  if (more.value?.contains(target) || menu.value?.contains(target)) return;
  closeMenu(false);
}

async function openMenu(focus: "first" | "last" = "first") {
  if (!hasActions.value) return;
  if (!menuOpen.value) {
    menuOpen.value = true;
    document.addEventListener("mousedown", onOutside, true);
  }
  await nextTick();
  const items = menuItems();
  (focus === "first" ? items[0] : items[items.length - 1])?.focus();
}

function closeMenu(refocus: boolean) {
  if (!menuOpen.value) return;
  menuOpen.value = false;
  document.removeEventListener("mousedown", onOutside, true);
  if (refocus) more.value?.focus();
}

onBeforeUnmount(() => document.removeEventListener("mousedown", onOutside, true));

function toggleMenu() {
  if (menuOpen.value) closeMenu(true);
  else void openMenu("first");
}

function onMoreKey(e: KeyboardEvent) {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    void openMenu(e.key === "ArrowDown" ? "first" : "last");
  }
}

function onMenuKey(e: KeyboardEvent) {
  const items = menuItems();
  const at = items.indexOf(document.activeElement as HTMLElement);
  const move = (i: number) => items[(i + items.length) % items.length]?.focus();
  switch (e.key) {
    case "ArrowDown":
      e.preventDefault();
      move(at + 1);
      break;
    case "ArrowUp":
      e.preventDefault();
      move(at - 1);
      break;
    case "Home":
      e.preventDefault();
      move(0);
      break;
    case "End":
      e.preventDefault();
      move(items.length - 1);
      break;
    case "Escape":
      e.preventDefault();
      e.stopPropagation();
      closeMenu(true);
      break;
    case "Tab":
      closeMenu(false);
      break;
  }
}

/** The row's context menu is the same menu, anchored to its "…" button. */
function onContextMenu(e: MouseEvent) {
  if (!hasActions.value || renaming.value) return;
  e.preventDefault();
  void openMenu("first");
}

function chooseRunAction() {
  closeMenu(true);
  emit("runAction");
}

function chooseInterrupt() {
  closeMenu(true);
  emit("interruptAgents");
}

function chooseStop() {
  closeMenu(true);
  emit("stopAgents");
}

function chooseShowPr() {
  closeMenu(true);
  emit("showPr");
}

function chooseArchive() {
  closeMenu(true);
  emit("archive");
}

// ─── Rename: an inline field in place of the row ─────────────────────
// Enter or leaving the field saves what was typed (empty clears the name); Escape cancels.
const renaming = ref(false);
const draft = ref("");
const renameInput = useTemplateRef<HTMLInputElement>("renameInput");

async function startRename() {
  closeMenu(false);
  draft.value = props.task.name ?? "";
  renaming.value = true;
  await nextTick();
  renameInput.value?.focus();
  renameInput.value?.select();
}

async function endRename(save: boolean) {
  if (!renaming.value) return;
  renaming.value = false;
  if (save) {
    const name = draft.value.trim();
    // Saving the name it already has changes nothing.
    if ((name || null) !== (props.task.name ?? null)) emit("rename", name || null);
  }
  await nextTick();
  rowButton.value?.focus();
}

function onRenameKey(e: KeyboardEvent) {
  if (e.key === "Enter") {
    e.preventDefault();
    void endRename(true);
  } else if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    void endRename(false);
  }
}
</script>

<template>
  <div
    class="ws-row-wrap"
    :class="{ 'ws-row-wrap--open': menuOpen, 'ws-row-wrap--selected': selected, 'ws-row-wrap--actions': hasActions }"
    @contextmenu="onContextMenu"
  >
    <span
      class="ws-row__node"
      :class="{ 'ws-row__node--filled': nodeLook.filled, 'ws-row__node--halo': nodeLook.halo }"
      :data-tone="nodeLook.tone"
      aria-hidden="true"
    />
    <input
      v-if="renaming"
      ref="renameInput"
      v-model="draft"
      type="text"
      class="ws-row__rename"
      maxlength="64"
      autocomplete="off"
      spellcheck="false"
      :aria-label="tw('row.rename')"
      :placeholder="tw('row.renamePlaceholder')"
      @keydown="onRenameKey"
      @blur="endRename(true)"
    />
    <button
      v-else
      ref="rowButton"
      type="button"
      class="btn btn--ghost btn--sm ws-row"
      :class="{ 'ws-row--selected': selected }"
      :data-path="task.path"
      :aria-current="selected ? 'true' : undefined"
      v-tooltip="rowTooltip"
      @click="$event.detail === 0 ? emit('select', true) : emit('select')"
    >
      <span class="ws-row__l1">
        <span v-if="task.error" class="ws-row__warn" aria-hidden="true">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
          </svg>
        </span>
        <span class="ws-row__label">{{ label }}</span>
        <span v-if="pr" class="ws-row__chip" :data-state="pr.state" aria-hidden="true" v-tooltip="prText">{{ tw("row.prChip", pr.number) }}<svg v-if="pr.ci" class="ws-row__ci" :data-ci="pr.ci" width="9" height="9" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round">
            <path v-if="pr.ci === 'failing'" d="M5 5l14 14M19 5L5 19" />
            <circle v-else-if="pr.ci === 'running'" cx="12" cy="12" r="8" />
            <path v-else d="M4 13l5 5L20 6" />
          </svg>
        </span>
        <span v-if="toDecide > 0" class="ws-row__meeting" aria-hidden="true" v-tooltip="meetingLines.join('\n')">
          <!-- Two lines that cannot join. -->
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
            <path d="M5 3v5a4 4 0 0 0 3 4" /><path d="M19 3v5a4 4 0 0 1-3 4" /><path d="m9 16 6 6" /><path d="m15 16-6 6" />
          </svg>
          {{ toDecide }}
        </span>
        <AgentIcon v-for="agent in summary.agents" :key="agent" class="ws-row__agent" :agent="agent" :size="16" />
        <span v-if="stat" class="ws-row__stat" aria-hidden="true">
          <span v-if="stat.add" class="ws-row__add">{{ stat.add }}</span>
          <span v-if="stat.del" class="ws-row__del">{{ stat.del }}</span>
        </span>
        <span v-if="summary.live > 0" class="ws-row__live" aria-hidden="true" v-tooltip="liveText">{{ summary.live }}</span>
        <!-- The leading space keeps it a separate word from the label. -->
        <span v-if="spokenSessions" class="ws-row__sr">{{ " " + spokenSessions }}</span>
        <span v-if="feedMark" class="ws-row__feed" role="img" :aria-label="feedMark.label">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" /><path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
          </svg>
          <span aria-hidden="true">{{ feedMark.text }}</span>
        </span>
        <span v-if="summary.unread && !selected" class="ws-row__unread" role="img" :aria-label="tw('unread')" />
      </span>
      <span v-if="branch || subtitle" class="ws-row__l2"><span v-if="branch" class="ws-row__branch">{{ branch }}</span><!-- The subtitle's words are in the spoken text already. --><span v-if="subtitle" aria-hidden="true">{{ branch ? " · " : "" }}{{ subtitle }}</span></span>
    </button>
    <button
      v-if="hasActions && !renaming"
      ref="more"
      type="button"
      class="btn btn--icon ws-row__more"
      aria-haspopup="menu"
      :aria-expanded="menuOpen"
      :aria-controls="menuOpen ? menuId : undefined"
      :aria-label="tw('row.actions')"
      v-tooltip="tw('row.actions')"
      @click="toggleMenu"
      @keydown="onMoreKey"
    >
      <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <circle cx="5" cy="12" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="19" cy="12" r="1.8" />
      </svg>
    </button>
    <ul
      v-if="menuOpen"
      :id="menuId"
      ref="menu"
      class="ws-row__menu"
      role="menu"
      :aria-label="tw('row.actions')"
      @keydown="onMenuKey"
    >
      <li role="none">
        <button type="button" role="menuitem" tabindex="-1" class="btn btn--ghost btn--sm ws-row__item" data-action="rename" @click="startRename">
          {{ tw("row.rename") }}
        </button>
      </li>
      <li v-if="pr" role="none">
        <button type="button" role="menuitem" tabindex="-1" class="btn btn--ghost btn--sm ws-row__item" data-action="show-pr" @click="chooseShowPr">
          {{ prEntry }}
        </button>
      </li>
      <li v-if="controls && controls.interrupt > 0" role="none">
        <button type="button" role="menuitem" tabindex="-1" class="btn btn--ghost btn--sm ws-row__item" data-action="interrupt" @click="chooseInterrupt">
          {{ interruptLabel(controls.interrupt) }}
        </button>
      </li>
      <li v-if="controls && controls.stop > 0" role="none">
        <button type="button" role="menuitem" tabindex="-1" class="btn btn--ghost btn--sm ws-row__item" data-action="stop" @click="chooseStop">
          {{ stopLabel(controls.stop) }}
        </button>
      </li>
      <li v-if="canArchive" role="none">
        <button type="button" role="menuitem" tabindex="-1" class="btn btn--ghost btn--sm ws-row__item" data-action="run-action" @click="chooseRunAction">
          {{ tw("action.menuItem") }}
        </button>
      </li>
      <li v-if="canArchive" role="none">
        <button type="button" role="menuitem" tabindex="-1" class="btn btn--ghost btn--sm ws-row__item" data-action="archive" @click="chooseArchive">
          {{ tw("row.archive") }}
        </button>
      </li>
    </ul>
    <div v-if="merged && !renaming" class="ws-row__pr" role="group" :aria-label="prText">
      <span class="ws-row__pr-text">{{ prText }}</span>
      <button v-if="canArchive" type="button" class="btn ws-btn--secondary ws-btn--sm" data-action="pr-archive" @click="emit('archive')">
        {{ tw("row.archive") }}
      </button>
      <button type="button" class="btn ws-btn--link ws-btn--sm" data-action="pr-dismiss" @click="emit('dismissPr', merged.number)">
        {{ tw("row.prDismiss") }}
      </button>
    </div>
  </div>
</template>

<style scoped>
.ws-row-wrap {
  position: relative;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  min-width: 0;
}
/* The task's node on its repository's trunk (the list's left border). */
.ws-row__node {
  --node-fill: transparent;
  --node-ring: var(--ws-idle);
  position: absolute;
  left: -25px;
  /* Centre on the name, not on line 1's box: row margin 2 + padding 8 = 10 to
     line 1; the 15 px label is centred in the 16 px line (top 10.5, centre
     18); a 12 px node centres at top + 6, so top = 12. */
  top: 12px;
  width: 12px;
  height: 12px;
  box-sizing: border-box;
  border-radius: 50%;
  border: 2px solid var(--node-ring);
  background: var(--ws-ground);
}
.ws-row__node[data-tone="waiting"] {
  --node-fill: var(--ws-waiting);
  --node-ring: var(--ws-waiting-ring);
}
.ws-row__node[data-tone="you"] {
  --node-fill: var(--ws-you);
  --node-ring: var(--ws-you);
}
.ws-row__node[data-tone="working"] {
  --node-fill: var(--ws-working);
  --node-ring: var(--ws-working);
}
.ws-row__node[data-tone="idle"] {
  --node-fill: transparent;
  --node-ring: var(--ws-idle);
}
.ws-row__node[data-tone="merged"] {
  --node-fill: transparent;
  --node-ring: var(--ws-pr-ring);
}
.ws-row__node--filled {
  background: var(--node-fill);
}
.ws-row__node--halo {
  box-shadow: 0 0 0 5px color-mix(in srgb, var(--node-fill) 20%, transparent);
}
/* The pulse is a ring that grows and fades: transform and opacity only, so it
   never repaints. The static halo above stays for reduced motion. */
@media (prefers-reduced-motion: no-preference) {
  .ws-row__node--halo {
    box-shadow: none;
  }
  .ws-row__node--halo::after {
    content: "";
    position: absolute;
    inset: -2px;
    border-radius: 50%;
    background: radial-gradient(
      circle,
      transparent 0 50%,
      color-mix(in srgb, var(--node-fill) 45%, transparent) 50%
    );
    pointer-events: none;
    animation: ws-node-pulse 2.4s ease-out infinite;
  }
  @keyframes ws-node-pulse {
    0% {
      transform: scale(1);
      opacity: 1;
    }
    100% {
      transform: scale(2.2);
      opacity: 0;
    }
  }
}
.ws-row__pr {
  flex-basis: 100%;
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-3) var(--space-2) 10px;
  font-size: var(--font-size-xs);
  color: var(--ws-text-muted);
}
.ws-row__pr-text {
  flex: 1;
  min-width: 0;
}
/* Two lines: the label and its marks, then the branch and the agents' state. */
.ws-row {
  position: relative;
  width: 100%;
  flex-direction: column;
  align-items: stretch;
  justify-content: flex-start;
  gap: 0;
  padding: 8px 10px;
  margin: 2px 0;
  border-radius: var(--ws-radius-row);
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-regular, 400);
  color: var(--ws-text-secondary);
  text-align: left;
  min-width: 0;
}
.ws-row:hover:not(:disabled) {
  background: var(--ws-hover);
  color: var(--ws-text-secondary);
}
.ws-row--selected,
.ws-row--selected:hover:not(:disabled) {
  background: var(--ws-sel-bg);
  color: var(--ws-text);
  box-shadow: var(--ws-sel-shadow);
}
.ws-row--selected .ws-row__label {
  font-weight: var(--font-weight-semibold);
}
.ws-row__l1 {
  display: flex;
  flex-wrap: nowrap;
  align-items: center;
  gap: 7px;
  min-width: 0;
}
.ws-row__l2 {
  margin-top: 3px;
  font-size: 11.5px;
  color: var(--ws-text-muted);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ws-row__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono);
}
.ws-row__branch {
  font-family: var(--font-mono);
}
/* The pull request's number and, by a shape and a colour, the state of its checks. */
.ws-row__chip {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--ws-seg-count-bg);
  color: var(--ws-text-secondary);
}
.ws-row__chip[data-state="draft"] {
  background: none;
  box-shadow: inset 0 0 0 1px var(--ws-seg-count-bg);
  color: var(--ws-text-muted);
}
.ws-row__chip[data-state="merged"] {
  background: var(--ws-pr-chip-bg);
  color: var(--ws-pr-text);
}
.ws-row__ci {
  flex: none;
}
.ws-row__ci[data-ci="failing"] {
  color: var(--ws-danger-text);
}
.ws-row__ci[data-ci="running"] {
  color: var(--ws-waiting-text);
}
.ws-row__ci[data-ci="passing"] {
  color: var(--ws-pr-text);
}
/* The files that will need a decision, against the target or another task. */
.ws-row__meeting {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: 3px;
  padding: 2px 6px;
  border-radius: 6px;
  font-size: 10.5px;
  font-weight: 600;
  background: var(--ws-waiting-counter-bg);
  color: var(--ws-waiting-counter-text);
}
/* Lines changed (shown from the stats slice): never shrinks, the label does. */
.ws-row__stat {
  flex: none;
  display: inline-flex;
  gap: 4px;
}
/* Except beside one of the marks above, where both would leave nothing of the
   name: the removed lines, then the added ones, wrap out of sight first, whole,
   so no number is ever cut; only then does the name give way. */
.ws-row__label:has(~ :is(.ws-row__chip, .ws-row__meeting)) {
  flex-basis: 8ch;
  min-width: 3ch;
}
.ws-row__l1 > :is(.ws-row__chip, .ws-row__meeting) ~ .ws-row__stat {
  flex: 0 1000 auto;
  min-width: 0;
  flex-wrap: wrap;
  justify-content: flex-end;
  height: 1lh;
  overflow: hidden;
}
/* Around the default width the live count goes, for the name; narrower, the
   agents' icons too: line 2 names them already. */
@container ws-rows (max-width: 300px) {
  .ws-row__chip ~ .ws-row__live {
    display: none;
  }
}
@container ws-rows (max-width: 235px) {
  .ws-row__chip ~ .ws-row__agent {
    display: none;
  }
}
.ws-row__add,
.ws-row__del {
  font-variant-numeric: tabular-nums;
  font-size: var(--font-size-sm);
}
.ws-row__add {
  color: var(--ws-add);
}
.ws-row__del {
  color: var(--ws-del);
}
/* The "…" button's room at the row's end, so it never covers the live count or the unread dot. */
.ws-row-wrap--actions .ws-row {
  padding-inline-end: calc(22px + var(--space-2));
}
/* In the room above: shown on hover, on focus, while its menu is open. */
.ws-row__more {
  position: absolute;
  right: var(--space-1);
  top: 9px;
  width: 22px;
  height: 22px;
  border-radius: var(--ws-radius-sm);
  /* The row's own background under it: hovered, or selected. */
  background: var(--ws-hover);
  opacity: 0;
}
.ws-row-wrap--selected .ws-row__more {
  background: var(--ws-sel-bg);
}
.ws-row-wrap:hover .ws-row__more,
.ws-row-wrap--open .ws-row__more,
.ws-row__more:focus-visible {
  opacity: 1;
}
.ws-row__menu {
  position: absolute;
  z-index: 20;
  top: 100%;
  right: 0;
  min-width: 140px;
  margin: var(--space-1) 0 0;
  padding: var(--space-1);
  list-style: none;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-popover);
}
.ws-row__item {
  width: 100%;
  justify-content: flex-start;
}
.ws-row__rename {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  margin: 2px 0;
  padding: var(--space-2) var(--space-3);
  font-size: var(--font-size-base);
  color: var(--color-text);
  background: var(--color-bg-tertiary);
  border: 1px solid var(--color-accent);
  border-radius: var(--ws-radius-sm);
  outline: none;
}
.ws-row__warn {
  display: inline-flex;
  color: var(--color-warning);
  flex: none;
}
.ws-row__agent {
  flex: none;
}
.ws-row__live {
  flex: none;
  min-width: 16px;
  padding: 0 var(--space-2);
  border-radius: var(--radius-xs);
  background: var(--color-bg-tertiary);
  color: var(--color-text-muted);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  text-align: center;
  line-height: 16px;
}
/* Read by assistive tech as part of the row's name, not shown. */
.ws-row__sr {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
/* Unread feed events: a bell with the count, apart from the output dot. */
.ws-row__feed {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--ws-link);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
}
.ws-row__unread {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-accent);
}
</style>
