<script setup lang="ts">
/**
 * Lists the Actions a task can run: the repository's, your own and the built-in ones.
 * It only chooses: starting, trusting, editing and deleting are answered by the parent.
 * The task's Bots follow, in their own section (`BotList`), when the parent passes them.
 */
import { computed } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw, twCount } from "../utils/workspaceStrings";
import { actionErrorText, untrustedEntries, type CatalogEntry } from "./actionCatalog";
import BotList from "./BotList.vue";
import type { BotListProps } from "./useBotControls";
import type { Task } from "./useTasks";

const props = defineProps<{
  task: Task;
  /** null: still loading. */
  catalog: CatalogEntry[] | null;
  listError: string | null;
  truncated: boolean;
  refusal: string | null;
  busy: boolean;
  /** The task's Bots; null or absent: no Bots section. */
  bots?: BotListProps | null;
}>();
const emit = defineEmits<{
  run: [entry: CatalogEntry];
  trust: [];
  new: [];
  edit: [personalId: string];
  delete: [personalId: string];
  blank: [];
  cancel: [];
  "enable-bot": [file: string];
  "disable-bot": [file: string];
  "create-bot": [];
}>();

const { t } = useI18n();

const sections = computed(() => {
  const list = props.catalog ?? [];
  const of = (source: CatalogEntry["source"]) => list.filter((e) => e.source === source);
  return [
    { id: "repository", title: tw("action.sectionRepo"), hint: tw("action.sectionRepoHint"), empty: tw("action.noneRepo"), entries: of("repository") },
    { id: "personal", title: tw("action.sectionMine"), hint: null, empty: tw("action.noneMine"), entries: of("personal") },
    { id: "builtin", title: tw("action.sectionBuiltin"), hint: null, empty: tw("action.pickerEmptyBuiltin"), entries: of("builtin") },
  ];
});
const waiting = computed(() => (props.catalog ? untrustedEntries(props.catalog).length : 0));

/** Whether the row offers Run at all: a file in error, a repository file another file holds the key of, or a built-in a higher source replaces, does not. */
function offered(e: CatalogEntry): boolean {
  return e.state !== "error" && (e.source === "personal" || e.shadowedBy === null);
}
/** Whether Run is enabled: a repository file must also be trusted and unchanged. */
function startable(e: CatalogEntry): boolean {
  return offered(e) && e.unknownAgent === null && (e.source !== "repository" || e.state === "ready");
}
/** A key for a row: error entries carry no file, and two stems can differ only by case. */
function rowKey(e: CatalogEntry, i: number): string {
  return `${e.source}:${e.file?.name ?? e.personalId ?? `${e.key}#${i}`}`;
}
function shadowNote(e: CatalogEntry): string | null {
  if (e.shadowedBy === null) return null;
  if (e.source === "repository") return tw("action.pickerShadowedRepo");
  if (e.source === "personal") return tw(e.shadowedBy === "repository" ? "action.shadowedByRepo" : "action.pickerSameNameMine");
  return tw(e.shadowedBy === "repository" ? "action.builtinReplacedRepo" : "action.builtinReplacedMine");
}
function sameNameNote(e: CatalogEntry): string | null {
  if (e.sameNameAs === null) return null;
  return tw(e.sameNameAs === "repository" ? "action.pickerSameNameRepo" : "action.pickerSameNameMine");
}
function stateLabel(e: CatalogEntry): string | null {
  const key: WorkspaceKey | null =
    e.state === "untrusted" ? "action.untrusted" : e.state === "changed" ? "action.changed" : null;
  return key ? tw(key) : null;
}
function levelLabel(e: CatalogEntry): string | null {
  if (e.source !== "repository" || e.state === "error" || e.level === null) return null;
  return tw(e.level === "write" ? "action.suggestsWrite" : "action.suggestsRead");
}
</script>

<template>
  <BaseModal :title="tw('action.pickerTitle')" size="md" @close="emit('cancel')">
    <div class="ws-picker">
      <p v-if="catalog === null" class="ws-picker__note" role="status">{{ tw("action.pickerLoading") }}</p>
      <template v-else>
        <p v-if="listError" class="ws-picker__warn">{{ tw("action.listError", listError) }}</p>
        <p v-if="truncated" class="ws-picker__warn">{{ tw("action.listTruncated") }}</p>
        <div v-if="waiting > 0" class="ws-picker__trust">
          <span>{{ twCount(waiting, "action.untrustedOne", "action.untrustedOther") }}</span>
          <button type="button" class="bm-btn bm-btn--ghost" :disabled="busy" @click="emit('trust')">
            {{ tw("action.reviewTrust") }}
          </button>
        </div>
        <section v-for="s in sections" :key="s.id" class="ws-picker__section">
          <h3 class="ws-picker__head">{{ s.title }}</h3>
          <p v-if="s.hint" class="ws-picker__note ws-picker__hint">{{ s.hint }}</p>
          <p v-if="s.entries.length === 0" class="ws-picker__note">{{ s.empty }}</p>
          <ul v-else class="ws-picker__list">
            <li v-for="(e, i) in s.entries" :key="rowKey(e, i)" class="ws-picker__row">
              <div class="ws-picker__main">
                <div class="ws-picker__title">
                  <span v-if="e.agent" class="ws-picker__agent" aria-hidden="true"><AgentIcon :agent="e.agent" :size="14" /></span>
                  <span class="ws-picker__name">{{ e.name }}</span>
                  <span v-if="levelLabel(e)" class="ws-picker__chip" :title="tw('action.suggestedLevel')">{{ levelLabel(e) }}</span>
                  <span v-if="stateLabel(e)" class="ws-picker__chip ws-picker__chip--warn">{{ stateLabel(e) }}</span>
                </div>
                <p v-if="e.description" class="ws-picker__desc">{{ e.description }}</p>
                <p v-if="e.error" class="ws-picker__error">{{ actionErrorText(e.error, tw) }}</p>
                <p v-if="e.unknownAgent !== null" class="ws-picker__error">{{ tw("run.notInstalled", e.unknownAgent.slice(0, 40)) }}</p>
                <p v-if="shadowNote(e)" class="ws-picker__note">{{ shadowNote(e) }}</p>
                <p v-if="sameNameNote(e)" class="ws-picker__note">{{ sameNameNote(e) }}</p>
              </div>
              <div class="ws-picker__acts">
                <button v-if="e.personalId" type="button" class="bm-btn bm-btn--ghost" data-edit :aria-label="tw('action.editNamed', e.name)" :disabled="busy" @click="emit('edit', e.personalId!)">
                  {{ tw("action.edit") }}
                </button>
                <button v-if="e.personalId" type="button" class="bm-btn bm-btn--ghost" data-delete :aria-label="tw('action.deleteNamed', e.name)" :disabled="busy" @click="emit('delete', e.personalId!)">
                  {{ tw("action.delete") }}
                </button>
                <button
                  v-if="offered(e)"
                  type="button"
                  class="bm-btn bm-btn--primary"
                  data-run
                  :aria-label="tw('action.runNamed', e.name)"
                  :disabled="busy || !startable(e)"
                  @click="emit('run', e)"
                >
                  {{ tw("action.run") }}
                </button>
              </div>
            </li>
          </ul>
        </section>
        <BotList
          v-if="bots"
          :entries="bots.entries"
          :error="bots.error"
          :truncated="bots.truncated"
          :busy="bots.busy || busy"
          :enabled="bots.enabled"
          :created="bots.created"
          @enable="(f) => emit('enable-bot', f)"
          @disable="(f) => emit('disable-bot', f)"
          @create="emit('create-bot')"
        />
      </template>
      <p v-if="refusal" class="ws-picker__error" role="alert">{{ refusal }}</p>
    </div>
    <template #footer>
      <button type="button" class="bm-btn bm-btn--ghost" :disabled="busy" @click="emit('blank')">{{ tw("action.blankRun") }}</button>
      <button type="button" class="bm-btn bm-btn--ghost" :disabled="busy" @click="emit('new')">{{ tw("action.newAction") }}</button>
      <button type="button" class="bm-btn bm-btn--ghost" @click="emit('cancel')">{{ t("common.cancel") }}</button>
    </template>
  </BaseModal>
</template>

<style scoped>
.ws-picker {
  display: flex;
  flex-direction: column;
  gap: 12px;
}
.ws-picker__head {
  margin: 0 0 4px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--color-text-muted);
}
.ws-picker__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.ws-picker__row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-secondary);
}
.ws-picker__main {
  min-width: 0;
  flex: 1;
}
.ws-picker__title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}
.ws-picker__agent {
  display: inline-flex;
}
.ws-picker__name {
  font-size: 13px;
  font-weight: 600;
  overflow-wrap: anywhere;
}
.ws-picker__chip {
  padding: 1px 6px;
  font-size: 11px;
  color: var(--color-text-muted);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
}
.ws-picker__chip--warn {
  color: var(--ws-waiting-text);
}
.ws-picker__desc,
.ws-picker__note,
.ws-picker__warn,
.ws-picker__error {
  margin: 2px 0 0;
  font-size: 12px;
  overflow-wrap: anywhere;
}
.ws-picker__desc,
.ws-picker__note {
  color: var(--color-text-muted);
}
.ws-picker__warn {
  color: var(--ws-waiting-text);
}
.ws-picker__error {
  color: var(--ws-danger-text);
}
.ws-picker__acts {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}
.ws-picker__trust {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 8px 10px;
  font-size: 12px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}
</style>
