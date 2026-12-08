<script setup lang="ts">
/**
 * The tool rail: a 44 px icon toolbar on the window's right edge. One tab
 * stop; the arrow keys move between buttons. Presentational: every action
 * goes up as an event.
 */
import { computed, ref } from "vue";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { tw } from "../utils/workspaceStrings";
import { IS_MAC } from "../utils/platform";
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
const root = ref<HTMLElement | null>(null);
const SEARCH = "search";
/** The key (action name or "search") the tab stop was last left on. */
const stopKey = ref<string>(SEARCH);
/** Keys of the buttons that can take focus, in order. */
const enabledKeys = computed<string[]>(() => [
  ...(props.state.disabledReason === null ? actions.value : []),
  SEARCH,
]);
/** The tab stop: the remembered key while it is still enabled, else the first enabled button. */
const stop = computed(() => (enabledKeys.value.includes(stopKey.value) ? stopKey.value : enabledKeys.value[0]));

function tip(a: RailAction): string {
  const name = props.labelOf(a);
  return props.state.disabledReason ? `${name}: ${props.state.disabledReason}` : name;
}

function enabledButtons(): HTMLButtonElement[] {
  return Array.from(root.value?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
}

function focusAt(list: HTMLButtonElement[], i: number) {
  if (!list.length) return;
  // The tab stop follows through the focus handler, once the focus has moved.
  list[(i + list.length) % list.length].focus();
}

function onKey(e: KeyboardEvent) {
  const list = enabledButtons();
  const at = list.indexOf(document.activeElement as HTMLButtonElement);
  const from = at < 0 ? Math.max(0, enabledKeys.value.indexOf(stop.value)) : at;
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
      v-tooltip="tip(a)"
      :aria-label="labelOf(a)"
      :disabled="state.disabledReason !== null"
      :tabindex="a === stop ? 0 : -1"
      @focus="stopKey = a"
      @click="emit('run', a)"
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
.ws-rail__search {
  margin-top: auto;
}
</style>
