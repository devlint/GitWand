<script setup lang="ts">
/**
 * One permission request an agent holds open (Claude Code's PermissionRequest
 * hook): the tool, its summary, Allow and Deny. Shown above the terminal of
 * the tab that asked, and in the Requests panel.
 *
 * Never takes the focus on its own and has no keyboard shortcut: an Allow is
 * always an explicit click (or Enter/Space on the button the user tabbed to).
 * Presentational: the parent sends the answer and says when it is `busy` or
 * `stale` (answered elsewhere first).
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { notificationLine, showControls } from "../utils/agentPermissions";
import { tw, twCount } from "../utils/workspaceStrings";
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
  /** The title of the terminal tab that asked, when the card is shown away from it (Files mode). */
  tabLabel?: string;
}>();
const emit = defineEmits<{ answer: [decision: "allow" | "deny", reason?: string] }>();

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
// Expanding moves Allow down: the guard runs again.
watch(expanded, (open) => {
  if (open) arm();
});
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
      <svg class="ws-perm__icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z" />
      </svg>
      <span class="ws-perm__asks">{{ tw("perm.asks", agentName, request.toolName) }}</span>
      <span v-if="lines" class="ws-perm__lines">{{ lines }}</span>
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
      class="btn btn--ghost btn--sm ws-perm__toggle"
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
        <button type="button" class="btn btn--danger btn--sm" :disabled="busy" @click="confirmDeny">
          {{ tw("perm.confirmDeny") }}
        </button>
        <button type="button" class="btn btn--ghost btn--sm" :disabled="busy" @click="cancelDeny">{{ tw("perm.cancel") }}</button>
      </div>
    </div>
    <div v-else class="ws-perm__actions">
      <button
        type="button"
        class="btn btn--primary btn--sm"
        :disabled="busy || summary.truncated || unseen"
        :aria-disabled="armed ? undefined : 'true'"
        @click="allow"
      >
        {{ tw("perm.allow") }}
      </button>
      <button type="button" class="btn btn--ghost btn--sm" :disabled="busy" @click="denying = true">{{ tw("perm.deny") }}</button>
    </div>
  </section>
</template>

<style scoped>
.ws-perm {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  padding: var(--space-3) var(--space-5);
  background: var(--color-warning-soft);
  color: var(--color-text);
  font-size: var(--font-size-base);
  border-bottom: 1px solid var(--color-border);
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
.ws-perm__icon {
  flex: none;
  color: var(--color-warning);
}
.ws-perm__asks {
  min-width: 0;
  overflow-wrap: anywhere;
}
.ws-perm__lines {
  color: var(--color-text-muted);
  font-weight: var(--font-weight-medium);
  font-size: var(--font-size-sm);
}
.ws-perm__summary {
  margin: 0;
  padding: var(--space-3);
  max-height: 40vh;
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  background: var(--color-bg);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  font-size: var(--font-size-sm);
  line-height: 1.45;
}
.ws-perm__summary--collapsed {
  /* Six lines, then the toggle. */
  max-height: calc(6 * 1.45em + 2 * var(--space-3));
  overflow: hidden;
}
.ws-perm__toggle {
  align-self: flex-start;
  color: var(--color-text-muted);
}
.ws-perm__warn {
  margin: 0;
  color: var(--color-warning);
  font-weight: var(--font-weight-medium);
}
.ws-perm__tab,
.ws-perm__hint {
  margin: 0;
  color: var(--color-text-muted);
  font-size: var(--font-size-sm);
}
.ws-perm__note {
  margin: 0;
  color: var(--color-text-muted);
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
  background: var(--color-bg);
  color: var(--color-text);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  font: inherit;
}
.ws-perm__actions {
  display: flex;
  gap: var(--space-2);
}
</style>
