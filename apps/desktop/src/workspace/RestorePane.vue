<script setup lang="ts">
/**
 * RestorePane — the task's restore points in the workspace's split pane (v4,
 * slice 17), beside the Git Tree and the pull request. One row per point
 * ("Before turn N", "Before the session" for turn 0), grouped by agent
 * session, newest first; each says what going back would undo, and its Go
 * back (refused, with the reason as its tooltip, while an agent of the task
 * is working or waiting) asks the workspace's confirmation first. Go back is
 * `aria-disabled`, not `disabled`, so its tooltip still shows; a click on it
 * then only says why (the composable refuses).
 *
 * Reads the list when shown, after a capture in its worktree (`onCaptured`),
 * after a restore or an undo, on window focus, and when the task's agents
 * stop being busy (their turn's changes make the cached compares stale). With Time Machine off it
 * shows only that, and the way to the setting. State in `useRestorePoints`.
 */
import { onBeforeUnmount, onMounted, watch } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import { tw } from "../utils/workspaceStrings";
import type { SnapshotMeta } from "../utils/backend";
import { AGENT_KINDS } from "../utils/terminalTabRecord";
import type { AgentType } from "../composables/useTerminalSessions";
import { samePath } from "./paths";
import { doneLine, pointName, undoesSummary } from "./restorePoints";
import { useRestorePoints } from "./useRestorePoints";

const props = defineProps<{
  /** The task's worktree. */
  cwd: string;
  /** Time Machine is on (`snapshotsEnabled`). */
  enabled: boolean;
  /** Why going back is refused now (an agent of the task is busy), or null. */
  busyReason: string | null;
  /** An agent's display name, as the task sidebar shows it. */
  agentName: (agent: string) => string;
  /** Subscribes to the workspace's turn captures (path of the worktree); returns the unsubscribe. */
  onCaptured?: (cb: (worktreePath: string) => void) => () => void;
}>();

const emit = defineEmits<{
  close: [];
  "open-settings": [];
}>();

const rp = useRestorePoints({ cwd: () => props.cwd, busyReason: () => props.busyReason });
const { sessions, loading, error, loadFailed, running, undoTarget, restored } = rp;

/** The session's agent, when it is one AgentIcon draws. */
const iconAgent = (a: string): AgentType | null => (AGENT_KINDS.includes(a) ? (a as AgentType) : null);

/** "14:02", with the date when not today. */
function when(ms: number): string {
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function summary(p: SnapshotMeta): string {
  const c = rp.compareOf(p.id).value;
  if (c) return undoesSummary(c);
  return rp.compareFailed(p.id) ? tw("restore.compareFailed") : tw("restore.comparing");
}

function refreshIfOn(): void {
  if (props.enabled) void rp.refresh();
}

onMounted(refreshIfOn);
watch(() => props.enabled, refreshIfOn);
// The agents done: what their turn changed is read again.
watch(
  () => props.busyReason,
  (now, was) => {
    if (now === null && was !== null) refreshIfOn();
  },
);
const offCaptured = props.onCaptured?.((path) => {
  if (samePath(path, props.cwd)) refreshIfOn();
});
window.addEventListener("focus", refreshIfOn);
onBeforeUnmount(() => {
  offCaptured?.();
  window.removeEventListener("focus", refreshIfOn);
});
</script>

<template>
  <section class="ws-restore" :aria-label="tw('restore.title')">
    <header class="ws-restore__head">
      <h2 class="ws-restore__title">{{ tw("restore.title") }}</h2>
      <button type="button" class="btn btn--icon ws-restore__close" :aria-label="tw('restore.close')" :title="tw('restore.close')" @click="emit('close')">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <div v-if="!enabled" class="ws-restore__state">
      <p class="ws-restore__line">{{ tw("restore.disabled") }}</p>
      <button type="button" class="btn btn--ghost btn--sm ws-restore__settings" @click="emit('open-settings')">{{ tw("restore.openSettings") }}</button>
    </div>
    <div v-else class="ws-restore__body">
      <div v-if="error" class="ws-restore__error" role="alert">
        <div class="ws-restore__error-row">
          <p class="ws-restore__line ws-restore__line--error">{{ error }}</p>
          <button type="button" class="btn btn--icon ws-restore__dismiss ws-restore__error-dismiss" :aria-label="tw('restore.dismiss')" :title="tw('restore.dismiss')" @click="rp.dismissError()">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
        <button v-if="loadFailed" type="button" class="btn btn--ghost btn--sm ws-restore__retry" @click="rp.refresh()">{{ tw("restore.retry") }}</button>
      </div>
      <p v-if="restored && undoTarget" class="ws-restore__done" role="status">
        <span>{{ doneLine(restored) }}</span>
        <button type="button" class="btn btn--ghost btn--sm ws-restore__undo" :disabled="running" @click="rp.undo()">{{ tw("restore.undo") }}</button>
        <button type="button" class="btn btn--icon ws-restore__dismiss" :aria-label="tw('restore.dismiss')" :title="tw('restore.dismiss')" @click="rp.dismissDone()">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </p>
      <p v-if="loading && sessions.length === 0" class="ws-restore__line">{{ tw("restore.loading") }}</p>
      <p v-else-if="sessions.length === 0 && !error" class="ws-restore__line">{{ tw("restore.empty") }}</p>
      <section v-for="s in sessions" :key="s.key" class="ws-restore__session">
        <h3 class="ws-restore__session-head">
          <AgentIcon v-if="iconAgent(s.agent)" :agent="iconAgent(s.agent)!" :size="12" />
          <span>{{ tw("restore.session", agentName(s.agent), when(s.startedAtMs)) }}</span>
        </h3>
        <ul class="ws-restore__points">
          <li v-for="p in s.points" :key="p.id" class="ws-restore__point">
            <div class="ws-restore__text">
              <span class="ws-restore__name">{{ pointName(p) }} · {{ when(p.timestampMs) }}</span>
              <span class="ws-restore__summary">{{ summary(p) }}</span>
            </div>
            <button
              type="button"
              class="btn btn--ghost btn--sm ws-restore__go"
              :aria-disabled="busyReason !== null || running"
              :title="busyReason ?? undefined"
              @click="rp.goBack(p.id)"
            >{{ tw("restore.goBack") }}</button>
          </li>
        </ul>
      </section>
      <button
        v-if="undoTarget"
        type="button"
        class="btn btn--ghost btn--sm ws-restore__undo-last"
        :disabled="running"
        @click="rp.undo()"
      >↶ {{ tw("restore.undoLast") }}</button>
    </div>
  </section>
</template>

<style scoped>
.ws-restore {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--color-bg);
}
.ws-restore__head {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  padding: var(--space-3) var(--space-3) var(--space-3) var(--space-5);
  border-bottom: 1px solid var(--color-border);
}
.ws-restore__title {
  flex: 1;
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
}
.ws-restore__close {
  width: 22px;
  height: 22px;
  border-radius: var(--radius-sm);
}
.ws-restore__state {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-3);
  padding: var(--space-5);
}
.ws-restore__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-5);
}
.ws-restore__line {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
}
.ws-restore__line--error {
  color: var(--color-danger);
}
.ws-restore__error {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
}
.ws-restore__error-row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  align-self: stretch;
}
.ws-restore__error-row > .ws-restore__line {
  flex: 1;
}
.ws-restore__dismiss {
  flex: none;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-sm);
}
.ws-restore__done {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  margin: 0;
  font-size: var(--font-size-sm);
}
.ws-restore__session-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0 0 var(--space-2);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
}
.ws-restore__points {
  list-style: none;
  margin: 0;
  padding: 0 0 0 var(--space-4);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.ws-restore__point {
  display: flex;
  align-items: center;
  gap: var(--space-3);
}
.ws-restore__text {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
}
.ws-restore__name {
  font-size: var(--font-size-sm);
}
.ws-restore__summary {
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
}
.ws-restore__go {
  flex: none;
}
.ws-restore__go[aria-disabled="true"] {
  opacity: 0.5;
  cursor: not-allowed;
}
.ws-restore__undo-last {
  align-self: flex-start;
}
</style>
