<script setup lang="ts">
/**
 * The selected task's agent sessions and runs whose process is gone (stopped,
 * a closed tab, a restart of GitWand): one row each, to continue or dismiss. A run's title
 * shown is the record's (an 80-character first line, never the whole
 * instruction). Presentational: the shell opens the form and writes the dismissal.
 */
import AgentIcon from "../components/AgentIcon.vue";
import { useI18n } from "../composables/useI18n";
import { formatRelativeAge } from "../utils/relativeTime";
import { tw } from "../utils/workspaceStrings";
import { dollars } from "./runChrome";
import type { RunRecord } from "./runRecords";
import { resumeOf, type SessionRecord } from "./sessionRecords";

const props = defineProps<{
  runs: readonly RunRecord[];
  sessions?: readonly SessionRecord[];
  agentName?: (agent: SessionRecord["agent"]) => string;
}>();
const emit = defineEmits<{
  continue: [record: RunRecord];
  dismiss: [id: string];
  "continue-session": [record: SessionRecord];
  "dismiss-session": [id: string];
}>();
const { t } = useI18n();

function outcomeLine(r: RunRecord): string {
  switch (r.outcome) {
    case "gitwand-closed":
    case null:
      return tw("run.stripClosed");
    case "stopped":
      return tw("run.stripStopped");
    case "crashed":
      return tw("run.stripCrashed");
    case "limit-turns":
      return tw("run.endLimitTurns", r.maxTurns);
    case "limit-steps":
      return tw("run.endLimitSteps", r.maxTurns);
    case "limit-budget":
      return tw("run.endLimitBudget", r.maxBudgetUsd === null ? "$" : dollars(r.maxBudgetUsd));
    case "done":
      return tw("run.endDone");
    case "error":
      return tw("run.stripError");
    default:
      return tw("run.stripEnded");
  }
}
const nameOf = (r: SessionRecord) => props.agentName?.(r.agent) ?? r.agent;
/** Without an id, what continues is the folder's latest conversation, maybe not this one: the row says that. */
function sessionTitleLine(r: SessionRecord): string {
  if (resumeOf(r.agent, r.conversationId) === "last") return tw("session.mostRecent", nameOf(r));
  return r.title ? `“${r.title}”` : nameOf(r);
}
function sessionOutcome(r: SessionRecord): string {
  switch (r.how) {
    case "stopped":
      return tw("run.stripStopped");
    case "failed":
      return tw("run.stripCrashed");
    case "closed":
      return tw("session.tabClosed");
    default:
      return tw("run.stripClosed");
  }
}
const age = (r: RunRecord | SessionRecord) => formatRelativeAge(new Date(r.endedAt ?? r.startedAt).toISOString(), t);
</script>

<template>
  <section class="ws-resume" :aria-label="tw(sessions?.length ? 'session.stripLabel' : 'run.stripLabel')">
    <div v-for="r in sessions" :key="`session-${r.id}`" class="ws-resume__row" :data-session="r.id">
      <AgentIcon :agent="r.agent" :size="14" />
      <span class="ws-resume__title" :title="r.title">{{ sessionTitleLine(r) }}</span>
      <span class="ws-resume__meta">{{ sessionOutcome(r) }} · {{ age(r) }}</span>
      <button type="button" class="btn ws-btn--secondary ws-btn--sm" data-resume="continue" @click="emit('continue-session', r)">
        {{ tw("run.continue") }}
      </button>
      <button type="button" class="ws-resume__dismiss" data-resume="dismiss" @click="emit('dismiss-session', r.id)">
        {{ tw("run.dismiss") }}
      </button>
    </div>
    <div v-for="r in runs" :key="r.id" class="ws-resume__row" :data-run="r.id">
      <AgentIcon :agent="r.agent" :size="14" />
      <span class="ws-resume__title" :title="r.title">“{{ r.title }}”</span>
      <span class="ws-resume__meta">{{ outcomeLine(r) }} · {{ age(r) }}</span>
      <button type="button" class="btn ws-btn--secondary ws-btn--sm" data-resume="continue" @click="emit('continue', r)">
        {{ tw("run.continue") }}
      </button>
      <button type="button" class="ws-resume__dismiss" data-resume="dismiss" @click="emit('dismiss', r.id)">
        {{ tw("run.dismiss") }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.ws-resume {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 12px;
  border-radius: var(--ws-radius-row);
  background: var(--ws-tile);
  border: 1px solid var(--ws-line);
}
.ws-resume__row {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 0;
  font-size: var(--font-size-sm);
}
.ws-resume__title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--ws-text);
}
.ws-resume__meta {
  flex-shrink: 0;
  color: var(--ws-text-muted);
  font-size: var(--font-size-xs);
}
.ws-resume__dismiss {
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: none;
  font-size: var(--font-size-xs);
  color: var(--ws-link);
}
.ws-resume__dismiss:hover {
  text-decoration: underline;
}
</style>
