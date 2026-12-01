<script setup lang="ts">
/** One task (a worktree) in the sidebar. Presentational: the parent selects. */
import { computed } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import { useI18n } from "../composables/useI18n";
import { tw } from "../utils/workspaceStrings";
import type { AgentType, SessionSummary } from "./taskSummary";
import type { Task } from "./useTasks";
import { taskLabel } from "./taskLabel";

const props = defineProps<{
  task: Task;
  selected: boolean;
  summary: SessionSummary;
}>();

const { t, locale } = useI18n();
/** An agent's name as the "+" menu says it: read with its icon by assistive tech. */
const AGENT_NAMES: Record<AgentType, () => string> = {
  claude: () => t("terminal.menuClaude"),
  codex: () => t("terminal.menuCodex"),
  opencode: () => t("terminal.menuOpenCode"),
  antigravity: () => t("terminal.menuAntigravity"),
};

const label = computed(() => taskLabel(props.task));
const liveText = computed(() =>
  props.summary.live === 1 ? tw("liveOne") : tw("liveOther", props.summary.live),
);
/**
 * What assistive tech reads after the label: the agents' names, then the live
 * count, as a list in the UI language ("Claude Code, Codex, 2 live sessions"),
 * so they are not run together. Empty when there is nothing to say.
 */
const spokenSessions = computed(() => {
  const items = props.summary.agents.map((a) => AGENT_NAMES[a]());
  if (props.summary.live > 0) items.push(liveText.value);
  if (items.length === 0) return "";
  // An old webview without Intl.ListFormat still gets distinct words.
  if (typeof Intl.ListFormat !== "function") return items.join(", ");
  return new Intl.ListFormat(locale.value, { style: "short", type: "unit" }).format(items);
});
</script>

<template>
  <button
    type="button"
    class="btn btn--ghost btn--sm ws-row"
    :class="{ 'ws-row--selected': selected }"
    :data-path="task.path"
    :aria-current="selected ? 'true' : undefined"
    v-tooltip="task.error ?? ''"
  >
    <span v-if="task.error" class="ws-row__warn" aria-hidden="true">
      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
        <path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /><line x1="12" y1="9" x2="12" y2="13" /><line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
    </span>
    <span class="ws-row__label">{{ label }}</span>
    <AgentIcon v-for="agent in summary.agents" :key="agent" class="ws-row__agent" :agent="agent" :size="12" />
    <span v-if="summary.live > 0" class="ws-row__live" aria-hidden="true" v-tooltip="liveText">{{ summary.live }}</span>
    <!-- The leading space keeps it a separate word from the label. -->
    <span v-if="spokenSessions" class="ws-row__sr">{{ " " + spokenSessions }}</span>
    <span v-if="summary.unread && !selected" class="ws-row__unread" role="img" :aria-label="tw('unread')" />
  </button>
</template>

<style scoped>
.ws-row {
  position: relative;
  width: 100%;
  justify-content: flex-start;
  gap: var(--space-3);
  padding-inline: var(--space-4) var(--space-3);
  color: var(--color-text-muted);
  min-width: 0;
}
.ws-row--selected,
.ws-row--selected:hover:not(:disabled) {
  background: var(--color-accent-soft);
  color: var(--color-text);
}
.ws-row__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  text-align: left;
}
.ws-row__warn {
  display: inline-flex;
  color: var(--color-warning);
  flex-shrink: 0;
}
.ws-row__agent {
  flex-shrink: 0;
}
.ws-row__live {
  flex-shrink: 0;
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
.ws-row__unread {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-accent);
}
</style>
