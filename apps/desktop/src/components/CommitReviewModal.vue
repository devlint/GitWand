<script setup lang="ts">
/**
 * CommitReviewModal.vue
 *
 * Task 1b (v3.7.0) — summary + severity-sorted finding list for the
 * staged-diff Commit Review pass. Modelled on `SecretsFindingsModal.vue`.
 * Task 3 adds "Fix with agent" (tool picker); Task 4 adds the
 * iteration/coverage line.
 *
 * Scope-narrowed for PR2 (deliberate, not a bug fix): "Fix with agent" no
 * longer offers a scratch-worktree option. Manual QA against real
 * claude/codex CLIs found that a brand-new scratch worktree always hits a
 * first-run "trust this directory?" onboarding screen that misinterprets
 * the piped prompt as menu navigation (it drove a real `brew upgrade
 * --cask codex` in testing, from the CLI's default "Update now" option).
 * "Fix with agent" only ever targets the CURRENT repo now (already
 * trusted, no onboarding screen). Revisit scratch-worktree support once
 * there's a real fix — e.g. pre-trusting the directory before launching
 * the agent, or detecting the onboarding screen before writing.
 */
import { computed, ref } from "vue";
import BaseModal from "./BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import type { ReviewFinding } from "../composables/usePrPreReview";
import { sortFindingsForReview } from "../composables/useCommitReviewNav";
import type { TerminalTabType } from "../composables/useTerminalSessions";

const props = withDefaults(
  defineProps<{
    findings: ReviewFinding[];
    /** Deterministic i18n one-liner (decision D2 — no second LLM call). */
    summary?: string;
    /** True when the staged diff was truncated by the file/byte cap. */
    truncated?: boolean;
    /** Task 4 — review passes run this cycle. 0 hides the stats line. */
    iterations?: number;
    /** Task 4 — share (0-100) of the current staged diff already reviewed. */
    coverage?: number;
    /** Shows the "Fix with agent" picker. The workspace hides it: there the
     *  fix belongs to the task's own agent, a design of its own. */
    allowFixWithAgent?: boolean;
    /** The workspace's "Send to agent" (v4): the buttons' labels, the reason they
     *  are off (also their title) and the failure line, all translated by the
     *  caller (the workspace's dictionaries stay out of the main chunk). Null
     *  (v3): nothing of it is rendered. */
    agentSend?: { one: string; all: string; reason: string | null; error: string; titleOne: string; titleAll: string } | null;
  }>(),
  { summary: "", truncated: false, iterations: 0, coverage: 0, allowFixWithAgent: true, agentSend: null },
);

const emit = defineEmits<{
  jump: [id: string];
  dismiss: [id: string];
  close: [];
  "fix-with-agent": [{ tool: TerminalTabType }];
  /** The finding, or null for all of them. */
  "send-to-agent": [finding: ReviewFinding | null];
}>();

const { t } = useI18n();

// ── Task 3 — Fix with agent ──────────────────────────────────────────────
const FIX_AGENT_TOOLS: Extract<TerminalTabType, "claude" | "codex" | "opencode">[] = [
  "claude",
  "codex",
  "opencode",
];
const selectedTool = ref<TerminalTabType>("claude");

const TOOL_LABEL_KEY: Record<(typeof FIX_AGENT_TOOLS)[number], "commitReview.toolClaude" | "commitReview.toolCodex" | "commitReview.toolOpencode"> = {
  claude: "commitReview.toolClaude",
  codex: "commitReview.toolCodex",
  opencode: "commitReview.toolOpencode",
};

function toolLabel(tool: (typeof FIX_AGENT_TOOLS)[number]): string {
  return t(TOOL_LABEL_KEY[tool]);
}

function onFixWithAgentClick() {
  if (!props.findings.length) return;
  emit("fix-with-agent", { tool: selectedTool.value });
}

const SEVERITY_LABEL_KEY: Record<ReviewFinding["severity"], "commitReview.severityRisk" | "commitReview.severitySuggestion" | "commitReview.severityNit"> = {
  risk: "commitReview.severityRisk",
  suggestion: "commitReview.severitySuggestion",
  nit: "commitReview.severityNit",
};

function severityLabel(s: ReviewFinding["severity"]): string {
  return t(SEVERITY_LABEL_KEY[s]);
}

/** Severity-sorted (risk > suggestion > nit), then confidence descending —
 *  shared with `useCommitReviewNav`'s `N`/`P` cycling order (Task 2) so the
 *  modal's list and the keyboard cursor always agree. */
const sortedFindings = computed(() => sortFindingsForReview(props.findings));
</script>

<template>
  <BaseModal
    :title="t('commitReview.modalTitle')"
    :subtitle="t('commitReview.modalSubtitle', props.findings.length)"
    size="lg"
    role="dialog"
    @close="emit('close')"
  >
    <div v-if="props.summary" class="crm-summary">{{ props.summary }}</div>
    <div v-if="props.truncated" class="crm-truncated">{{ t('commitReview.truncatedNotice') }}</div>
    <div
      v-if="props.iterations > 0"
      class="crm-stats"
      :title="`${t('commitReview.iterationsTooltip')} · ${t('commitReview.coverageTooltip')}`"
    >
      <span class="crm-stats__iter">{{ t('commitReview.iterations', props.iterations) }}</span>
      <span class="crm-stats__sep">·</span>
      <span class="crm-stats__coverage">{{ t('commitReview.coverage', props.coverage) }}</span>
    </div>

    <p v-if="props.agentSend?.error" class="crm-send-error" role="alert">{{ props.agentSend.error }}</p>

    <div v-if="sortedFindings.length === 0" class="crm-empty">{{ t('commitReview.empty') }}</div>
    <ul v-else class="crm-list">
      <li v-for="f in sortedFindings" :key="f.id" class="crm-item">
        <div class="crm-item__main">
          <span class="crm-item__chip" :class="`crm-item__chip--${f.severity}`">{{ severityLabel(f.severity) }}</span>
          <span class="crm-item__confidence mono">{{ t('commitReview.confidence', f.confidence) }}</span>
          <span class="crm-item__location mono">{{ f.path }}:{{ f.line }}</span>
        </div>
        <div class="crm-item__title">{{ f.title }}</div>
        <div class="crm-item__detail">{{ f.detail }}</div>
        <div class="crm-item__actions">
          <button type="button" class="bm-btn bm-btn--ghost crm-btn-compact crm-item__jump" @click="emit('jump', f.id)">
            {{ t('commitReview.jumpTo') }}
          </button>
          <button type="button" class="bm-btn bm-btn--ghost crm-btn-compact crm-item__dismiss" @click="emit('dismiss', f.id)">
            {{ t('commitReview.dismiss') }}
          </button>
          <button
            v-if="props.agentSend"
            type="button"
            class="bm-btn bm-btn--ghost crm-btn-compact crm-send"
            data-agent-send="one"
            :disabled="props.agentSend.reason !== null"
            :title="props.agentSend.reason ?? props.agentSend.titleOne"
            @click="emit('send-to-agent', f)"
          >{{ props.agentSend.one }}</button>
        </div>
      </li>
    </ul>

    <template #footer>
      <button
        v-if="props.agentSend"
        type="button"
        class="bm-btn bm-btn--ghost crm-btn-compact crm-send crm-send--all"
        :class="{ 'crm-send--push': !props.allowFixWithAgent }"
        data-agent-send="all"
        :disabled="props.agentSend.reason !== null || props.findings.length === 0"
        :title="props.agentSend.reason ?? props.agentSend.titleAll"
        @click="emit('send-to-agent', null)"
      >{{ props.agentSend.all }}</button>
      <div v-if="props.allowFixWithAgent" class="crm-fix-agent">
        <select v-model="selectedTool" class="crm-fix-tool" :aria-label="t('commitReview.fixWithAgent')">
          <option v-for="tool in FIX_AGENT_TOOLS" :key="tool" :value="tool">
            {{ toolLabel(tool) }}
          </option>
        </select>
        <button
          type="button"
          class="bm-btn bm-btn--primary crm-btn-compact crm-fix-btn"
          :disabled="props.findings.length === 0"
          :title="t('commitReview.fixWithAgentTooltip')"
          @click="onFixWithAgentClick"
        >
          {{ t('commitReview.fixWithAgent') }}
        </button>
      </div>
      <button type="button" class="bm-btn bm-btn--ghost crm-footer-close" @click="emit('close')">
        {{ t('commitReview.close') }}
      </button>
    </template>
  </BaseModal>
</template>

<style scoped>
.crm-summary {
  color: var(--color-text);
  margin-bottom: var(--space-4);
}

.crm-truncated {
  color: var(--color-text-muted);
  font-size: var(--font-size-sm);
  margin-bottom: var(--space-4);
}

.crm-stats {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
  margin-bottom: var(--space-4);
}

.crm-fix-agent {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  /* Pushes this group to the left of the footer while `justify-content:
     flex-end` on `.base-modal__footer` keeps Close pinned to the right. */
  margin-right: auto;
}

/* Left of the footer, like the v3 picker it stands in for. Only one group
   pushes: with the picker shown too, the picker's own margin does it. */
.crm-send--push {
  margin-right: auto;
}

.crm-send-error {
  margin: 0 0 var(--space-4);
  color: var(--color-danger, var(--color-text));
  font-size: var(--font-size-sm);
}

.crm-fix-tool {
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg);
  color: var(--color-text);
  font-size: var(--font-size-sm);
}

.crm-empty {
  color: var(--color-text-muted);
  text-align: center;
  padding: var(--space-6) 0;
}

.crm-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.crm-item {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg);
}

.crm-item__main {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  flex-wrap: wrap;
}

.crm-item__chip {
  flex-shrink: 0;
  padding: 2px var(--space-2);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-semibold);
  border-radius: var(--radius-sm);
  color: #fff;
}
.crm-item__chip--risk { background: var(--color-danger, #dc2626); }
.crm-item__chip--suggestion { background: var(--color-warning, #d97706); }
.crm-item__chip--nit { background: var(--color-text-muted, #6e7681); }

.crm-item__confidence {
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}

.crm-item__location {
  font-size: var(--font-size-sm);
  color: var(--color-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.crm-item__title {
  font-weight: var(--font-weight-semibold);
  color: var(--color-text);
}

.crm-item__detail {
  color: var(--color-text-muted);
  font-size: var(--font-size-sm);
}

.crm-item__actions {
  display: flex;
  gap: var(--space-2);
}

/* Flat, single-class modifier — never prefix `.bm-btn` with an ancestor selector
   (AGENTS.md modal-CSS rule): that raises specificity above `.bm-btn--ghost`
   and can make it silently lose. */
.crm-btn-compact {
  padding: var(--space-2) var(--space-4);
  font-size: var(--font-size-sm);
}
</style>
