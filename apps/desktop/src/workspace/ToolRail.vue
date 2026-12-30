<script setup lang="ts">
/**
 * The tool rail: a toolbar on the window's right edge, each icon over its name.
 * In a low or narrow window the names go and their tooltips say them;
 * otherwise a tooltip shows only for what the name leaves out (why it cannot
 * run, a shortcut), and beside the rail, never over the next name. Its upper
 * group holds the views (the Git Tree, a toggle with `aria-pressed`), a rule
 * below them, then the actions, which toggle their window in the pane
 * (`aria-pressed` too); Search and Help sit at the bottom. One tab stop; the
 * arrow keys move across every button. Presentational: every action goes up
 * as an event.
 *
 * Actions that cannot run are `aria-disabled`, not `disabled`: they keep
 * their hover, their focus and their place in the arrow-key order (APG
 * toolbar), so the tooltip and the name read by assistive technology can
 * say why; a click on one does nothing. The views follow the same rule.
 */
import { computed, ref } from "vue";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { tw } from "../utils/workspaceStrings";
import type { WorkspaceKey } from "../locales/workspace/en";
import { IS_MAC } from "../utils/platform";
import { newIssueShortcutLabel } from "../composables/useCreateIssue";
import {
  RAIL_ICON, RAIL_TOP_VIEWS, RAIL_VIEW_ICON, viewDisabledReason, visibleRailActions, type RailAction, type RailState, type RailView,
} from "./toolRail";
import { paletteAriaShortcut, paletteShortcutLabel } from "./workspacePalette";

const props = withDefaults(
  defineProps<{
    state: RailState;
    /** The name of an action (v3's own labels). */
    labelOf: (a: RailAction) => string;
    /** The views and the windows shown beside the task (their toggle is pressed). */
    pressed?: Partial<Record<RailView | RailAction, boolean>>;
    /** A task is selected: Help needs nothing more (it reads no worktree). */
    hasTask?: boolean;
  }>(),
  { pressed: () => ({}), hasTask: false },
);

const emit = defineEmits<{
  run: [action: RailAction];
  view: [view: RailView];
  palette: [];
}>();

const VIEW_LABEL: Record<RailView, WorkspaceKey> = { tree: "rail.view.tree", pr: "rail.view.pr", restore: "rail.view.restore", guardrails: "rail.view.guardrails", help: "rail.view.help" };

const actions = computed(() => visibleRailActions(props.state));
const disabled = computed(() => props.state.disabledReason !== null);
const root = ref<HTMLElement | null>(null);
const SEARCH = "search";
/** A view's key: prefixed, so it never meets an action's name. */
const viewKey = (v: RailView) => `view:${v}`;
/** The key (view key, action name or "search") the tab stop was last left on. */
const stopKey = ref<string>(SEARCH);
/** The keys of the buttons, in order (as in the DOM). */
const keys = computed<string[]>(() => [...RAIL_TOP_VIEWS.map(viewKey), ...actions.value, SEARCH, viewKey("help")]);
/** The tab stop: the remembered key while its button is still there, else the first button. */
const stop = computed(() => (keys.value.includes(stopKey.value) ? stopKey.value : keys.value[0]));

/** The name, with the reason when the rail cannot run (tooltip and aria-label). */
function withReason(name: string, reason: string | null = props.state.disabledReason): string {
  return reason ? `${name}: ${reason}` : name;
}

function nameOf(a: RailAction): string {
  return withReason(props.labelOf(a));
}

/** Why this view's tile cannot act, or null (Help ignores an unreadable worktree). */
function viewReason(v: RailView): string | null {
  return viewDisabledReason(v, props.state, props.hasTask);
}

function viewName(v: RailView): string {
  return withReason(tw(VIEW_LABEL[v]), viewReason(v));
}

function onView(v: RailView) {
  if (viewReason(v) !== null) return;
  emit("view", v);
}

function tip(a: RailAction): string {
  // The new issue's chord, as v3's palette row shows it.
  if (a === "issue" && !disabled.value) return tw("rail.withShortcut", nameOf(a), newIssueShortcutLabel(IS_MAC));
  return nameOf(a);
}

/** Nothing to repeat while the name is under the icon. */
function tipBeside(text: string, name: string) {
  const nameHidden = (el: HTMLElement) => getComputedStyle(el.querySelector(".ws-rail__name")!).display === "none";
  return { text, position: "left" as const, when: (el: HTMLElement) => text !== name || nameHidden(el) };
}

function onAction(a: RailAction) {
  if (disabled.value) return;
  emit("run", a);
}

function buttons(): HTMLButtonElement[] {
  return Array.from(root.value?.querySelectorAll<HTMLButtonElement>("button") ?? []);
}

function focusAt(list: HTMLButtonElement[], i: number) {
  if (!list.length) return;
  // The tab stop follows through the focus handler, once the focus has moved.
  list[(i + list.length) % list.length].focus();
}

function onKey(e: KeyboardEvent) {
  const list = buttons();
  const at = list.indexOf(document.activeElement as HTMLButtonElement);
  const from = at < 0 ? Math.max(0, keys.value.indexOf(stop.value)) : at;
  if (e.key === "ArrowDown") focusAt(list, from + 1);
  else if (e.key === "ArrowUp") focusAt(list, from - 1);
  else if (e.key === "Home") focusAt(list, 0);
  else if (e.key === "End") focusAt(list, list.length - 1);
  else return;
  e.preventDefault();
}
</script>

<template>
  <div
    ref="root"
    class="ws-rail"
    role="toolbar"
    aria-orientation="vertical"
    :aria-label="tw('rail.label')"
    @keydown="onKey"
  >
    <button
      v-for="v in RAIL_TOP_VIEWS"
      :key="viewKey(v)"
      type="button"
      class="btn btn--icon ws-rail__tile"
      :class="{ 'btn--disabled': viewReason(v) !== null }"
      v-tooltip="tipBeside(viewName(v), tw(VIEW_LABEL[v]))"
      :aria-label="viewName(v)"
      :aria-pressed="pressed[v] === true ? 'true' : 'false'"
      :data-rail="v"
      :aria-disabled="viewReason(v) !== null ? 'true' : undefined"
      :tabindex="viewKey(v) === stop ? 0 : -1"
      @focus="stopKey = viewKey(v)"
      @click="onView(v)"
    >
      <ToolIcon :name="RAIL_VIEW_ICON[v]" :size="17" />
      <span class="ws-rail__name">{{ tw(VIEW_LABEL[v]) }}</span>
    </button>
    <div class="ws-rail__sep" role="separator" />
    <button
      v-for="a in actions"
      :key="a"
      type="button"
      class="btn btn--icon ws-rail__tile"
      :class="{ 'btn--disabled': disabled }"
      v-tooltip="tipBeside(tip(a), labelOf(a))"
      :aria-label="nameOf(a)"
      :aria-pressed="pressed[a] === true ? 'true' : 'false'"
      :data-rail="a"
      :aria-disabled="disabled ? 'true' : undefined"
      :tabindex="a === stop ? 0 : -1"
      @focus="stopKey = a"
      @click="onAction(a)"
    >
      <ToolIcon :name="RAIL_ICON[a]" :size="17" />
      <span class="ws-rail__name">{{ labelOf(a) }}</span>
    </button>
    <button
      type="button"
      class="btn btn--icon ws-rail__tile ws-rail__search"
      v-tooltip="tipBeside(tw('rail.paletteTip', paletteShortcutLabel(IS_MAC)), tw('rail.palette'))"
      :aria-label="tw('rail.palette')"
      :aria-keyshortcuts="paletteAriaShortcut(IS_MAC)"
      :tabindex="stop === SEARCH ? 0 : -1"
      @focus="stopKey = SEARCH"
      @click="emit('palette')"
    >
      <ToolIcon name="search" :size="17" />
      <span class="ws-rail__name">{{ tw("rail.palette") }}</span>
    </button>
    <button
      type="button"
      class="btn btn--icon ws-rail__tile"
      :class="{ 'btn--disabled': viewReason('help') !== null }"
      v-tooltip="tipBeside(viewName('help'), tw(VIEW_LABEL.help))"
      :aria-label="viewName('help')"
      :aria-pressed="pressed.help === true ? 'true' : 'false'"
      data-rail="help"
      :aria-disabled="viewReason('help') !== null ? 'true' : undefined"
      :tabindex="viewKey('help') === stop ? 0 : -1"
      @focus="stopKey = viewKey('help')"
      @click="onView('help')"
    >
      <ToolIcon :name="RAIL_VIEW_ICON.help" :size="17" />
      <span class="ws-rail__name">{{ tw(VIEW_LABEL.help) }}</span>
    </button>
  </div>
</template>

<style scoped>
/* Straight on the ground: neither the rail nor its buttons at rest have a panel. */
.ws-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;
  width: 84px;
  flex: none;
  box-sizing: border-box;
  padding: 8px 0;
  background: transparent;
  border: none;
}
.ws-rail__tile {
  flex: none;
  flex-direction: column;
  gap: 5px;
  width: 76px;
  height: auto;
  padding: 7px 2px;
  border: none;
  border-radius: var(--ws-radius-btn);
  background: transparent;
  color: var(--ws-rail-icon);
}
.ws-rail__name {
  max-width: 100%;
  font-size: 10.5px;
  font-weight: 500;
  line-height: 1.2;
  text-align: center;
  white-space: normal;
  overflow-wrap: anywhere;
}
.ws-rail__tile:hover:not(.btn--disabled) {
  background: var(--ws-rail-tile-hover);
  color: var(--ws-rail-icon-hover);
}
/* The view shown beside the task: filled, hovered or not. */
.ws-rail__tile[aria-pressed="true"]:not(.btn--disabled),
.ws-rail__tile[aria-pressed="true"]:not(.btn--disabled):hover {
  background: var(--ws-accent);
  color: var(--ws-on-accent);
}
/* Disabled: muted by colour, no hover feedback, never by opacity. */
.ws-rail__tile.btn--disabled,
.ws-rail__tile.btn--disabled:hover {
  opacity: 1;
  cursor: not-allowed;
  background: transparent;
  color: var(--ws-text-muted);
}
/* The line is drawn by CSS; its role="separator" groups the views and the actions. */
.ws-rail__sep {
  width: 28px;
  height: 1px;
  flex: none;
  margin: 4px 0;
  background: var(--ws-trunk);
}
.ws-rail__search {
  margin-top: auto;
}
/* No room for the names: icons only, their tooltips say them. */
@media (max-height: 719px), (max-width: 1079px) {
  .ws-rail {
    gap: 6px;
    width: 46px;
  }
  .ws-rail__tile {
    width: 34px;
    height: 34px;
    padding: 0;
  }
  .ws-rail__name {
    display: none;
  }
}
</style>
