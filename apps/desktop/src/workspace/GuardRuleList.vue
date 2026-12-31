<script setup lang="ts">
/**
 * GuardRuleList: one list of the guardrails pane (the files a task may change,
 * the commands it refuses): its entries, each removable, and a field to add one.
 * `add` says why a text is no rule; the field keeps it until it is one.
 */
import { nextTick, ref, useId } from "vue";
import { tw } from "../utils/workspaceStrings";

const props = defineProps<{
  title: string;
  items: readonly { text: string; tag?: string }[];
  /** Said when there is no entry. */
  empty: string;
  /** The field's name. */
  field: string;
  placeholder: string;
  saving: boolean;
  add: (typed: string) => string | null;
}>();
const emit = defineEmits<{ remove: [index: number] }>();

const id = useId();
const typed = ref("");
const error = ref<string | null>(null);
const input = ref<HTMLInputElement | null>(null);

function submit() {
  if (props.saving) return;
  error.value = props.add(typed.value);
  if (error.value === null) typed.value = "";
}
/** The button goes with its entry: the field takes the focus. */
function remove(i: number) {
  if (props.saving) return;
  emit("remove", i);
  void nextTick(() => input.value?.focus());
}
</script>

<template>
  <fieldset class="ws-guardlist">
    <legend>{{ title }}</legend>
    <p v-if="items.length === 0" class="ws-guardlist__muted">{{ empty }}</p>
    <ul v-else class="ws-guardlist__items">
      <li v-for="(item, i) in items" :key="`${item.tag}:${item.text}`">
        <span v-if="item.tag" class="ws-guardlist__muted">{{ item.tag }}</span>
        <code>{{ item.text }}</code>
        <button type="button" class="btn btn--icon ws-guardlist__remove" :aria-label="tw('guard.remove', item.text)" :title="tw('guard.remove', item.text)" :aria-disabled="saving ? 'true' : undefined" @click="remove(i)">
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </li>
    </ul>
    <form class="ws-guardlist__add" @submit.prevent="submit">
      <slot name="before" />
      <input
        ref="input"
        v-model="typed"
        type="text"
        class="ws-guardlist__input"
        spellcheck="false"
        autocapitalize="off"
        autocomplete="off"
        :aria-label="field"
        :placeholder="placeholder"
        :aria-invalid="error ? 'true' : undefined"
        :aria-describedby="error ? `${id}-error` : undefined"
        @input="error = null"
      />
      <button type="submit" class="btn ws-btn--secondary ws-btn--sm" :aria-disabled="saving ? 'true' : undefined">{{ tw("guard.add") }}</button>
    </form>
    <p v-if="error" :id="`${id}-error`" class="ws-guardlist__error" role="alert">{{ error }}</p>
    <div v-if="items.length > 0" class="ws-guardlist__muted ws-guardlist__note"><slot name="note" /></div>
  </fieldset>
</template>

<style scoped>
.ws-guardlist {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin: 0;
  padding: 0;
  border: 0;
  min-width: 0;
}
.ws-guardlist legend {
  margin: 0 0 var(--space-2);
  padding: 0;
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
}
.ws-guardlist p,
.ws-guardlist ul {
  margin: 0;
  overflow-wrap: anywhere;
}
.ws-guardlist__muted {
  color: var(--ws-text-muted);
}
.ws-guardlist__items {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
  padding: 0;
  list-style: none;
}
.ws-guardlist__items li {
  display: flex;
  align-items: center;
  gap: var(--space-2);
}
.ws-guardlist__items li > span {
  flex: none;
}
.ws-guardlist__items code {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  font-family: var(--font-mono);
  user-select: text;
}
.ws-guardlist__remove {
  flex: none;
}
.ws-guardlist__add {
  display: flex;
  gap: var(--space-2);
}
.ws-guardlist__input {
  flex: 1;
  min-width: 0;
  box-sizing: border-box;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--color-bg-tertiary);
  color: var(--color-text);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
}
.ws-guardlist__input:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: 1px;
}
.ws-guardlist__error {
  color: var(--ws-danger-text);
}
.ws-guardlist__note :deep(ul) {
  margin-top: var(--space-2);
  padding-left: var(--space-6);
}
</style>
