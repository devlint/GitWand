<script setup lang="ts">
/**
 * One permission request an agent holds open (Claude Code's PermissionRequest
 * hook): the tool, its summary, Deny and Allow. Shown in Session inside the
 * terminal frame (every tab's cards of the selected task, under the tabs), in
 * Files and Integration above the content, and in the Requests panel.
 *
 * Never takes the focus on its own and has no keyboard shortcut: an Allow is
 * always an explicit click (or Enter/Space on the button the user tabbed to).
 * Presentational: the parent sends the answer and says when it is `busy` or
 * `stale` (answered elsewhere first). Two slots: `header` above the title,
 * `title-end` at the end of the title's row.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import type { AgentType } from "../composables/useTerminalSessions";
import { notificationLine, showControls } from "../utils/agentPermissions";
import { tw, twCount } from "../utils/workspaceStrings";
import { isTyped, useTypedDraft } from "../utils/unsavedWork";
import { ALLOW_ARM_MS, firstAnnouncement } from "./permissionAnswers";
import type { PendingRequest } from "./usePermissionRequests";

/**
 * Past this many lines the summary is collapsed, with a toggle; Allow waits
 * until it is expanded (nothing is allowed unseen).
 */
const COLLAPSED_LINES = 6;

const props = defineProps<{
  request: PendingRequest;
  agentName: string;
  /** The answer is being sent. */
  busy?: boolean;
  /** Answered elsewhere (the terminal) before this click landed. */
  stale?: boolean;
  /** Its place in the list it is shown in: a change re-arms the Allow guard. */
  position?: number;
  /**
   * Any value that changes when the list around the card reflows (the active
   * tab, a card above expanding): a change re-arms the Allow guard.
   */
  layout?: unknown;
  /**
   * The title of the terminal tab that asked, when the card is shown away from
   * it: in Files and Integration, and in Session's frame for a tab not on screen.
   */
  tabLabel?: string;
  /** The agent of the tab that asked: its icon tile. Absent or null: the shield. */
  agent?: AgentType | null;
}>();
const emit = defineEmits<{
  answer: [decision: "allow" | "deny", reason?: string];
  /**
   * Its height changed (summary expanded or collapsed, reason field opened or
   * closed, action row turned into the stale note or back).
   */
  shape: [shape: { expanded: boolean; denying: boolean; stale: boolean }];
}>();

const summary = computed(() => props.request.summary);
// Display only: hidden characters (bidi overrides, controls) made visible.
const shown = computed(() =>
  showControls(summary.value.detail ? `${summary.value.text}\n\n${summary.value.detail}` : summary.value.text),
);
const hiddenLines = computed(() => Math.max(0, shown.value.split("\n").length - COLLAPSED_LINES));
const long = computed(() => hiddenLines.value > 0);
const expanded = ref(false);
/** Collapsed with lines out of sight: Allow is disabled. */
const unseen = computed(() => long.value && !expanded.value);
const lines = computed(() => {
  const n = summary.value.lineCount;
  if (n === null) return null;
  return twCount(n, "perm.linesOne", "perm.linesOther");
});

const denying = ref(false);
const reason = ref("");
useTypedDraft(() => denying.value && !props.stale && isTyped(reason.value));

// Layout-shift guard: a card that just appeared, or moved because one above it
// went, ignores Allow for ALLOW_ARM_MS. A click meant for the card that went
// must not allow the one that slid under the pointer before it could be read.
// Nothing moves on screen; the button only says so to assistive tech.
const armed = ref(false);
let armTimer: ReturnType<typeof setTimeout> | null = null;
function arm() {
  armed.value = false;
  if (armTimer !== null) clearTimeout(armTimer);
  armTimer = setTimeout(() => {
    armTimer = null;
    armed.value = true;
  }, ALLOW_ARM_MS);
}
arm();
watch(() => props.position, arm);
watch(() => props.layout, arm);
// Expanding moves Allow down: the guard runs again.
watch(expanded, (open) => {
  if (open) arm();
});
// The list it sits in moves the cards under it: the parent hears of it. Also
// at once: a card mounted again (moved between the frame and `.ws-perms`)
// starts collapsed, and the parent must not keep its old shape.
watch(
  [expanded, denying, () => props.stale],
  ([e, d, st]) => emit("shape", { expanded: e, denying: d, stale: st }),
  { immediate: true },
);
onBeforeUnmount(() => {
  if (armTimer !== null) clearTimeout(armTimer);
});

function allow() {
  if (!armed.value || props.busy || props.stale || summary.value.truncated || unseen.value) return;
  emit("answer", "allow");
}
function confirmDeny() {
  if (props.busy || props.stale) return;
  const typed = reason.value.trim();
  emit("answer", "deny", typed === "" ? undefined : typed);
}
function cancelDeny() {
  denying.value = false;
  reason.value = "";
}

// Filled after mount, so the live region is already in the page when its text
// changes: that change is what assistive tech announces. Once per request: the
// same request in the panel, or this card mounted again, stays silent.
const announced = ref("");
onMounted(() => {
  if (firstAnnouncement(props.request.requestId)) {
    announced.value = tw("perm.announce", notificationLine(props.request));
  }
});
</script>

<template>
  <section class="ws-perm" :aria-label="tw('perm.asks', agentName, request.toolName)">
    <slot name="header" />
    <span class="ws-perm__sr" aria-live="polite">{{ announced }}</span>
    <p class="ws-perm__title">
      <span v-if="agent" class="ws-perm__agent" aria-hidden="true"><AgentIcon :agent="agent" :size="16" /></span>
      <svg v-else class="ws-perm__icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z" />
      </svg>
      <span class="ws-perm__asks">{{ tw("perm.asks", agentName, request.toolName) }}</span>
      <span v-if="lines" class="ws-perm__lines">{{ lines }}</span>
      <slot name="title-end" />
    </p>
    <p v-if="tabLabel" class="ws-perm__tab">{{ tw("perm.inTab", tabLabel) }}</p>
    <pre
      class="ws-perm__summary mono"
      :class="{ 'ws-perm__summary--collapsed': long && !expanded }"
      tabindex="0"
    >{{ shown }}</pre>
    <button
      v-if="long"
      type="button"
      class="btn ws-btn--link ws-btn--sm ws-perm__toggle"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      {{ expanded ? tw("perm.showLess") : twCount(hiddenLines, "perm.moreLinesOne", "perm.moreLinesOther") }}
    </button>
    <p v-if="unseen && !summary.truncated" class="ws-perm__hint">{{ tw("perm.expandToAllow") }}</p>
    <p v-if="summary.truncated" class="ws-perm__warn">{{ tw("perm.tooLong") }}</p>
    <p class="ws-perm__hint">{{ tw("perm.alsoTerminal") }}</p>

    <p v-if="stale" class="ws-perm__note" role="status">{{ tw("perm.notPending") }}</p>
    <div v-else-if="denying" class="ws-perm__deny">
      <input
        v-model="reason"
        class="ws-perm__reason"
        type="text"
        maxlength="500"
        :placeholder="tw('perm.reason')"
        :aria-label="tw('perm.reason')"
        :disabled="busy"
        @keydown.enter.prevent="confirmDeny"
        @keydown.esc.stop.prevent="cancelDeny"
      />
      <div class="ws-perm__actions">
        <button type="button" class="btn ws-btn--danger ws-btn--sm" :disabled="busy" @click="confirmDeny">
          {{ tw("perm.confirmDeny") }}
        </button>
        <button type="button" class="btn ws-btn--secondary ws-btn--sm" :disabled="busy" @click="cancelDeny">{{ tw("perm.cancel") }}</button>
      </div>
    </div>
    <div v-else class="ws-perm__actions">
      <!-- Deny first; Allow, the only primary, last. -->
      <button type="button" class="btn ws-btn--danger ws-btn--plain ws-btn--sm" :disabled="busy" @click="denying = true">{{ tw("perm.deny") }}</button>
      <button
        type="button"
        class="btn ws-btn--primary ws-btn--sm"
        :disabled="busy || summary.truncated || unseen"
        :aria-disabled="armed ? undefined : 'true'"
        @click="allow"
      >
        {{ tw("perm.allow") }}
      </button>
    </div>
  </section>
</template>

<style scoped>
.ws-perm {
  display: flex;
  flex-direction: column;
  gap: 8px;
  padding: 14px 16px;
  background: var(--ws-perm-bg);
  color: var(--ws-text);
  font-size: var(--font-size-base);
  border: 1px solid var(--ws-perm-border);
  border-radius: var(--ws-radius-frame);
}
.ws-perm__sr {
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
.ws-perm__title {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  font-weight: var(--font-weight-semibold);
}
.ws-perm__agent {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  border-radius: var(--ws-radius-sm);
  background: var(--ws-tile);
}
.ws-perm__icon {
  flex: none;
  color: var(--ws-perm-title);
}
.ws-perm__asks {
  min-width: 0;
  overflow-wrap: anywhere;
  color: var(--ws-perm-title);
}
.ws-perm__lines {
  color: var(--ws-text-muted);
  font-weight: var(--font-weight-medium);
  font-size: var(--font-size-sm);
}
.ws-perm__summary {
  margin: 0;
  padding: 0;
  max-height: 40vh;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: transparent;
  border: none;
  color: var(--ws-text);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  line-height: 1.45;
}
.ws-perm__summary--collapsed {
  /* Six lines, then the toggle. */
  max-height: calc(6 * 1.45em);
  overflow: hidden;
}
.ws-perm__toggle {
  align-self: flex-start;
}
.ws-perm__warn {
  margin: 0;
  color: var(--ws-perm-title);
  font-weight: var(--font-weight-medium);
}
.ws-perm__tab,
.ws-perm__hint {
  margin: 0;
  color: var(--ws-text-muted);
  font-size: var(--font-size-sm);
}
.ws-perm__note {
  margin: 0;
  color: var(--ws-text-muted);
  font-style: italic;
}
.ws-perm__deny {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
}
.ws-perm__reason {
  flex: 1;
  min-width: 200px;
  padding: var(--space-2) var(--space-3);
  background: var(--ws-inset);
  color: var(--ws-text);
  border: 1px solid var(--ws-inset-border);
  border-radius: var(--ws-radius-sm);
  font: inherit;
}
.ws-perm__reason:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: 0;
}
.ws-perm__actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
}
</style>
