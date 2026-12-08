<script setup lang="ts">
/**
 * The tool rail: a 44 px icon toolbar on the window's right edge. One tab
 * stop; the arrow keys move between buttons. Presentational: every action
 * goes up as an event.
 *
 * Actions that cannot run are `aria-disabled`, not `disabled`: they keep
 * their hover, their focus and their place in the arrow-key order (APG
 * toolbar), so the tooltip and the name read by assistive technology can
 * say why; a click on one does nothing.
 */
import { computed, ref } from "vue";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { tw } from "../utils/workspaceStrings";
import { IS_MAC } from "../utils/platform";
import { newIssueShortcutLabel } from "../composables/useCreateIssue";
import { RAIL_ICON, visibleRailActions, type RailAction, type RailState } from "./toolRail";
import { paletteAriaShortcut, paletteShortcutLabel } from "./workspacePalette";

const props = defineProps<{
  state: RailState;
  /** The name of an action (v3's own labels). */
  labelOf: (a: RailAction) => string;
}>();

const emit = defineEmits<{
  run: [action: RailAction];
  palette: [];
}>();

const actions = computed(() => visibleRailActions(props.state));
const disabled = computed(() => props.state.disabledReason !== null);
const root = ref<HTMLElement | null>(null);
const SEARCH = "search";
/** The key (action name or "search") the tab stop was last left on. */
const stopKey = ref<string>(SEARCH);
/** The keys of the buttons, in order. */
const keys = computed<string[]>(() => [...actions.value, SEARCH]);
/** The tab stop: the remembered key while its button is still there, else the first button. */
const stop = computed(() => (keys.value.includes(stopKey.value) ? stopKey.value : keys.value[0]));

/** The name, with the reason when the action cannot run (tooltip and aria-label). */
function nameOf(a: RailAction): string {
  const name = props.labelOf(a);
  return props.state.disabledReason ? `${name}: ${props.state.disabledReason}` : name;
}

function tip(a: RailAction): string {
  // The new issue's chord, as v3's palette row shows it.
  if (a === "issue" && !disabled.value) return tw("rail.withShortcut", nameOf(a), newIssueShortcutLabel(IS_MAC));
  return nameOf(a);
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
      v-for="a in actions"
      :key="a"
      type="button"
      class="btn btn--icon"
      :class="{ 'btn--disabled': disabled }"
      v-tooltip="tip(a)"
      :aria-label="nameOf(a)"
      :aria-disabled="disabled ? 'true' : undefined"
      :tabindex="a === stop ? 0 : -1"
      @focus="stopKey = a"
      @click="onAction(a)"
    >
      <ToolIcon :name="RAIL_ICON[a]" />
    </button>
    <button
      type="button"
      class="btn btn--icon ws-rail__search"
      v-tooltip="tw('rail.paletteTip', paletteShortcutLabel(IS_MAC))"
      :aria-label="tw('rail.palette')"
      :aria-keyshortcuts="paletteAriaShortcut(IS_MAC)"
      :tabindex="stop === SEARCH ? 0 : -1"
      @focus="stopKey = SEARCH"
      @click="emit('palette')"
    >
      <ToolIcon name="search" />
    </button>
  </div>
</template>

<style scoped>
.ws-rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-1);
  width: 44px;
  flex: none;
  box-sizing: border-box;
  padding: var(--space-3) 0;
  background: var(--color-bg-secondary);
  border-left: 1px solid var(--color-border);
}
/* `.btn--disabled` dims it as `:disabled` would; no hover feedback either. */
.ws-rail .btn--disabled:hover {
  background: none;
  color: var(--color-text-muted);
}
.ws-rail__search {
  margin-top: auto;
}
</style>
