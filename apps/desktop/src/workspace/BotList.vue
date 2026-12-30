<script setup lang="ts">
/**
 * The Bots section of the Action picker (D3): each Bot of the task's worktree with its
 * trigger, state and today's runs, and Turn on… / Change… / Turn off, and Create a Bot….
 * It only chooses: the parent creates Bots and turns them on and off. Every file text (names, errors) is shown as text.
 */
import { nextTick, ref, watch } from "vue";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw } from "../utils/workspaceStrings";
import { botErrorText, botFilePath, type BotEntry } from "./botCatalog";
import type { BotListProps } from "./useBotControls";

const props = defineProps<BotListProps>();
const emit = defineEmits<{ enable: [file: string]; disable: [file: string]; create: [] }>();

const root = ref<HTMLElement | null>(null);
// The new Bot's own Turn on… takes the focus, after the form gave it back to its opener.
watch(
  () => props.created,
  async (file) => {
    if (file === null) return;
    await nextTick();
    const row = [...(root.value?.querySelectorAll<HTMLElement>("[data-bot]") ?? [])].find((r) => r.dataset.bot === file);
    row?.querySelector<HTMLElement>("[data-bot-enable]")?.focus();
    // The line saying what comes next sits under the list: shown too, not cut by the footer.
    root.value?.querySelector(".ws-bots__created")?.scrollIntoView?.({ block: "nearest" });
  },
);

const TRIGGER_KEYS: Record<NonNullable<BotEntry["on"]>, WorkspaceKey> = {
  "ci-failed": "bot.trigger.ciFailed",
  "review-comment": "bot.trigger.reviewComment",
};

function trigger(e: BotEntry): string | null {
  return e.on ? tw(TRIGGER_KEYS[e.on]) : null;
}
/** The state chip; null for a file in error, whose sentence is shown instead. */
function chip(e: BotEntry): string | null {
  switch (e.state) {
    case "off":
      return tw("bot.state.off");
    case "on":
      return tw(e.level === "read" ? "bot.state.onRead" : "bot.state.onWrite");
    case "changed":
      return tw("bot.state.changed");
    case "unsupported":
      return tw("bot.state.unsupported");
    case "unknownAction":
      return tw("bot.state.unknownAction", e.actionKey ?? "");
    case "error":
      return null;
  }
}
function runsToday(e: BotEntry): string | null {
  if (e.state !== "on") return null;
  return e.perDay === 1 ? tw("bot.runsTodayOne", e.runsToday) : tw("bot.runsTodayOther", e.runsToday, e.perDay);
}
/** Why an `unsupported` Bot cannot run its Action, when the cause is a variable it uses. */
const blockedText = (e: BotEntry) => tw("bot.unsupportedVariable", `{${e.blockedVariable}}`);
const canEnable = (e: BotEntry) => e.state === "off" || e.state === "changed";
/** A Bot with an enable record, whatever it reads now, can be turned off. */
const canDisable = (e: BotEntry) => props.enabled.includes(e.file);
</script>

<template>
  <section ref="root" class="ws-picker__section ws-bots">
    <h3 class="ws-bots__head">{{ tw("bot.section") }}</h3>
    <p class="ws-bots__note">{{ tw("bot.sectionHint") }}</p>
    <p v-if="error" class="ws-bots__warn">{{ tw("bot.listError", error) }}</p>
    <p v-else-if="entries === null" class="ws-bots__note" role="status">{{ tw("bot.loading") }}</p>
    <template v-else>
      <p v-if="truncated" class="ws-bots__warn">{{ tw("bot.listTruncated") }}</p>
      <p v-if="entries.length === 0" class="ws-bots__note">{{ tw("bot.none") }}</p>
      <ul v-else class="ws-bots__list">
        <li v-for="e in entries" :key="e.file" class="ws-bots__row" :data-bot="e.file">
          <div class="ws-bots__main">
            <div class="ws-bots__title">
              <span class="ws-bots__name">{{ e.name }}</span>
              <span v-if="chip(e)" class="ws-bots__chip" :class="{ 'ws-bots__chip--warn': e.state !== 'off' && e.state !== 'on' }">{{ chip(e) }}</span>
            </div>
            <p class="ws-bots__file">{{ botFilePath(e.file) }}</p>
            <p v-if="e.description" class="ws-bots__desc">{{ e.description }}</p>
            <p v-if="trigger(e)" class="ws-bots__note">{{ trigger(e) }}</p>
            <p v-if="runsToday(e)" class="ws-bots__note">{{ runsToday(e) }}</p>
            <p v-if="e.error" class="ws-bots__error">{{ botErrorText(e.error, tw) }}</p>
            <p v-if="e.blockedVariable" class="ws-bots__error">{{ blockedText(e) }}</p>
          </div>
          <div v-if="canEnable(e) || e.state === 'on' || canDisable(e)" class="ws-bots__acts">
            <button
              v-if="canEnable(e)"
              type="button"
              class="bm-btn bm-btn--ghost"
              data-bot-enable
              :aria-label="tw('bot.enableNamed', e.name)"
              :disabled="busy"
              @click="emit('enable', e.file)"
            >
              {{ tw("bot.enable") }}
            </button>
            <button
              v-if="e.state === 'on'"
              type="button"
              class="bm-btn bm-btn--ghost"
              data-bot-change
              :aria-label="tw('bot.changeNamed', e.name)"
              :disabled="busy"
              @click="emit('enable', e.file)"
            >
              {{ tw("bot.change") }}
            </button>
            <button
              v-if="canDisable(e)"
              type="button"
              class="bm-btn bm-btn--ghost"
              data-bot-disable
              :aria-label="tw('bot.disableNamed', e.name)"
              :disabled="busy"
              @click="emit('disable', e.file)"
            >
              {{ tw("bot.disable") }}
            </button>
          </div>
        </li>
      </ul>
      <p v-if="created" class="ws-bots__note ws-bots__created" role="status">{{ tw("bot.created", botFilePath(created)) }}</p>
      <!-- Past the listing's cap a new Bot might not show: no button then. -->
      <button v-if="!truncated" type="button" class="bm-btn bm-btn--ghost ws-bots__create" data-bot-create :disabled="busy" @click="emit('create')">
        {{ tw("bot.create") }}
      </button>
    </template>
  </section>
</template>

<style scoped>
.ws-bots__head {
  margin: 0 0 4px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
}
.ws-bots__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ws-bots__row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-secondary);
}
.ws-bots__main {
  min-width: 0;
  flex: 1;
}
.ws-bots__title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.ws-bots__name {
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.ws-bots__chip {
  padding: 1px 6px;
  font-size: 11px;
  color: var(--color-text-muted);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  overflow-wrap: anywhere;
}
.ws-bots__chip--warn {
  color: var(--ws-waiting-text);
}
.ws-bots__file {
  margin: 2px 0 0;
  font: 11px var(--font-mono);
  color: var(--color-text-muted);
  overflow-wrap: anywhere;
}
.ws-bots__desc,
.ws-bots__note,
.ws-bots__warn,
.ws-bots__error {
  margin: 2px 0 0;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.ws-bots__desc,
.ws-bots__note {
  color: var(--color-text-muted);
}
.ws-bots__warn {
  color: var(--ws-waiting-text);
}
.ws-bots__error {
  color: var(--ws-danger-text);
}
.ws-bots__created {
  margin-top: 6px;
  color: var(--color-text);
}
.ws-bots__create {
  margin-top: 8px;
}
.ws-bots__acts {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}
</style>
