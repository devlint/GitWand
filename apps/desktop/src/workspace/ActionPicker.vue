<script setup lang="ts">
/**
 * Lists the Actions a task can run: the repository's, your own and the built-in ones.
 * It only chooses: starting, trusting, editing and deleting are answered by the parent.
 */
import { computed } from "vue";
import AgentIcon from "../components/AgentIcon.vue";
import BaseModal from "../components/BaseModal.vue";
import { useI18n } from "../composables/useI18n";
import type { WorkspaceKey } from "../locales/workspace/en";
import { tw } from "../utils/workspaceStrings";
import { actionErrorText, untrustedEntries, type CatalogEntry } from "./actionCatalog";
import type { Task } from "./useTasks";

const props = defineProps<{
  task: Task;
  /** null: still loading. */
  catalog: CatalogEntry[] | null;
  listError: string | null;
  truncated: boolean;
  refusal: string | null;
  busy: boolean;
}>();
const emit = defineEmits<{
  run: [entry: CatalogEntry];
  trust: [];
  new: [];
  edit: [personalId: string];
  delete: [personalId: string];
  blank: [];
  cancel: [];
}>();

const { t } = useI18n();

const sections = computed(() => {
  const list = props.catalog ?? [];
  const of = (source: CatalogEntry["source"]) => list.filter((e) => e.source === source);
  return [
    { id: "repository", title: tw("action.pickerRepo"), empty: tw("action.pickerEmptyRepo"), entries: of("repository") },
    { id: "personal", title: tw("action.pickerMine"), empty: tw("action.pickerEmptyMine"), entries: of("personal") },
    { id: "builtin", title: tw("action.pickerBuiltin"), empty: tw("action.pickerEmptyBuiltin"), entries: of("builtin") },
  ];
});
const waiting = computed(() => (props.catalog ? untrustedEntries(props.catalog).length : 0));

/** A repository file that another file holds the key of, or a built-in a higher source replaces, cannot start. */
function startable(e: CatalogEntry): boolean {
  if (e.state === "error") return false;
  if (e.source === "repository") return e.state === "ready" && e.shadowedBy === null;
  if (e.source === "builtin") return e.shadowedBy === null;
  return true;
}
function shadowNote(e: CatalogEntry): string | null {
  if (e.shadowedBy === null) return null;
  if (e.source === "repository") return tw("action.pickerShadowedRepo");
  if (e.source === "personal") return tw("action.pickerShadowedMine");
  return tw(e.shadowedBy === "repository" ? "action.builtinReplacedRepo" : "action.builtinReplacedMine");
}
function sameNameNote(e: CatalogEntry): string | null {
  if (e.sameNameAs === null) return null;
  return tw(e.sameNameAs === "repository" ? "action.pickerSameNameRepo" : "action.pickerSameNameMine");
}
function stateLabel(e: CatalogEntry): string | null {
  const key: WorkspaceKey | null =
    e.state === "untrusted" ? "action.pickerStateUntrusted" : e.state === "changed" ? "action.pickerStateChanged" : null;
  return key ? tw(key) : null;
}
function levelLabel(e: CatalogEntry): string | null {
  if (e.source !== "repository" || e.state === "error" || e.level === null) return null;
  return tw(e.level === "write" ? "action.pickerLevelWrite" : "action.pickerLevelRead");
}
</script>

<template>
  <BaseModal :title="tw('action.pickerTitle', task.name ?? '')" size="md" @close="emit('cancel')">
    <div class="ws-picker">
      <p v-if="catalog === null" class="ws-picker__note" role="status">{{ tw("action.pickerLoading") }}</p>
      <template v-else>
        <p v-if="listError" class="ws-picker__warn">{{ tw("action.pickerListError", listError) }}</p>
        <p v-if="truncated" class="ws-picker__warn">{{ tw("action.pickerTruncated") }}</p>
        <div v-if="waiting > 0" class="ws-picker__trust">
          <span>{{ waiting === 1 ? tw("action.pickerUntrustedOne") : tw("action.pickerUntrustedOther", waiting) }}</span>
          <button type="button" class="bm-btn bm-btn--ghost" :disabled="busy" @click="emit('trust')">
            {{ tw("action.pickerReviewTrust") }}
          </button>
        </div>
        <section v-for="s in sections" :key="s.id" class="ws-picker__section">
          <h3 class="ws-picker__head">{{ s.title }}</h3>
          <p v-if="s.entries.length === 0" class="ws-picker__note">{{ s.empty }}</p>
          <ul v-else class="ws-picker__list">
            <li v-for="e in s.entries" :key="`${e.source}:${e.file?.name ?? e.personalId ?? e.key}`" class="ws-picker__row">
              <div class="ws-picker__main">
                <div class="ws-picker__title">
                  <span v-if="e.agent" class="ws-picker__agent" aria-hidden="true"><AgentIcon :agent="e.agent" :size="14" /></span>
                  <span class="ws-picker__name">{{ e.name }}</span>
                  <span v-if="levelLabel(e)" class="ws-picker__chip" :title="tw('action.suggestedLevel')">{{ levelLabel(e) }}</span>
                  <span v-if="stateLabel(e)" class="ws-picker__chip ws-picker__chip--warn">{{ stateLabel(e) }}</span>
                </div>
                <p v-if="e.description" class="ws-picker__desc">{{ e.description }}</p>
                <p v-if="e.error" class="ws-picker__error">{{ actionErrorText(e.error, tw) }}</p>
                <p v-if="shadowNote(e)" class="ws-picker__note">{{ shadowNote(e) }}</p>
                <p v-if="sameNameNote(e)" class="ws-picker__note">{{ sameNameNote(e) }}</p>
              </div>
              <div class="ws-picker__acts">
                <button v-if="e.personalId" type="button" class="bm-btn bm-btn--ghost" data-edit :disabled="busy" @click="emit('edit', e.personalId!)">
                  {{ tw("action.pickerEdit") }}
                </button>
                <button v-if="e.personalId" type="button" class="bm-btn bm-btn--ghost" data-delete :disabled="busy" @click="emit('delete', e.personalId!)">
                  {{ tw("action.pickerDelete") }}
                </button>
                <button
                  v-if="e.state !== 'error' && (e.source !== 'builtin' || e.shadowedBy === null) && !(e.source === 'repository' && e.shadowedBy !== null)"
                  type="button"
                  class="bm-btn bm-btn--primary"
                  data-run
                  :disabled="busy || !startable(e)"
                  @click="emit('run', e)"
                >
                  {{ tw("action.pickerRun") }}
                </button>
              </div>
            </li>
          </ul>
        </section>
      </template>
      <p v-if="refusal" class="ws-picker__error" role="alert">{{ refusal }}</p>
    </div>
    <template #footer>
      <button type="button" class="bm-btn bm-btn--ghost" :disabled="busy" @click="emit('blank')">{{ tw("action.pickerBlank") }}</button>
      <button type="button" class="bm-btn bm-btn--ghost" :disabled="busy" @click="emit('new')">{{ tw("action.pickerNew") }}</button>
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
  color: var(--color-warning, var(--color-text));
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
  color: var(--color-warning, var(--color-text));
}
.ws-picker__error {
  color: var(--color-danger, var(--color-text));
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
