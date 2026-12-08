<script setup lang="ts">
/**
 * The tool rail: a 44 px icon toolbar on the window's right edge. One tab
 * stop; the arrow keys move between buttons. Presentational: every action
 * goes up as an event.
 */
import { computed, ref } from "vue";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { tw } from "../utils/workspaceStrings";
import { RAIL_ICON, visibleRailActions, type RailAction, type RailState } from "./toolRail";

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
/** The button that takes the tab stop (roving tabindex): an index into the buttons. */
const current = ref(0);

function tip(a: RailAction): string {
  const name = props.labelOf(a);
  return props.state.disabledReason ? `${name}: ${props.state.disabledReason}` : name;
}

function buttons(): HTMLButtonElement[] {
  return Array.from(root.value?.querySelectorAll<HTMLButtonElement>("button") ?? []);
}

function focusAt(i: number) {
  const list = buttons();
  if (!list.length) return;
  const n = (i + list.length) % list.length;
  current.value = n;
  list[n].focus();
}

function onKey(e: KeyboardEvent) {
  const list = buttons();
  const at = list.indexOf(document.activeElement as HTMLButtonElement);
  const from = at < 0 ? current.value : at;
  if (e.key === "ArrowDown") focusAt(from + 1);
  else if (e.key === "ArrowUp") focusAt(from - 1);
  else if (e.key === "Home") focusAt(0);
  else if (e.key === "End") focusAt(list.length - 1);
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
      v-for="(a, i) in actions"
      :key="a"
      type="button"
      class="btn btn--icon"
      v-tooltip="tip(a)"
      :aria-label="labelOf(a)"
      :disabled="state.disabledReason !== null"
      :tabindex="i === current ? 0 : -1"
      @focus="current = i"
      @click="emit('run', a)"
    >
      <ToolIcon :name="RAIL_ICON[a]" />
    </button>
    <button
      type="button"
      class="btn btn--icon ws-rail__search"
      v-tooltip="tw('rail.palette')"
      :aria-label="tw('rail.palette')"
      :tabindex="actions.length === current ? 0 : -1"
      @focus="current = actions.length"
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
