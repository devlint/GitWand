<script setup lang="ts">
/**
 * Settings: the folders the user opened, and Forget. Shows what the registry
 * stores; each folder's state comes after, by itself.
 */
import { nextTick, onMounted, ref, useId } from "vue";
import { useI18n } from "../composables/useI18n";
import { useOpenedRepos } from "../composables/useOpenedRepos";
import { focusIsNowhere } from "../utils/focusVisible";
import type { RegistryRow } from "../utils/backend";

const { t } = useI18n();
const { rows, read, loading, readError, forgetting, forgetError, markOf, load, forget } = useOpenedRepos();
onMounted(load);

const root = ref<HTMLElement | null>(null);
const empty = ref<HTMLElement | null>(null);
const hintId = useId();
/** What the last Forget did, for a screen reader: the row is gone. */
const said = ref("");

const nameOf = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

function viaText(via: RegistryRow["via"]): string {
  switch (via) {
    case "dialog":
      return t("openedRepos.viaDialog");
    case "clone":
      return t("openedRepos.viaClone");
    case "migration":
      return t("openedRepos.viaMigration");
    case "workspace-file":
      return t("openedRepos.viaWorkspaceFile");
  }
}

/** The button that had the focus is gone: the row now at `index`, the last one, or the sentence of an empty list. */
async function placeFocus(index: number) {
  await nextTick();
  if (!focusIsNowhere()) return;
  const buttons = root.value?.querySelectorAll<HTMLElement>("li button");
  const to = buttons?.length ? buttons[Math.min(index, buttons.length - 1)] : empty.value;
  to?.focus();
}

async function onForget(path: string, index: number) {
  if (forgetting.value !== null) return;
  said.value = "";
  if (!(await forget(path))) return;
  said.value = t("openedRepos.forgotten", path);
  await placeFocus(index);
}

async function onRetry() {
  if (loading.value) return;
  await load();
  if (!readError.value) await placeFocus(0);
}
</script>

<template>
  <div ref="root" class="opened-repos">
    <p class="opened-repos__hint">{{ t("openedRepos.hint") }}</p>
    <p :id="hintId" class="opened-repos__hint">{{ t("openedRepos.forgetHint") }}</p>
    <div class="opened-repos__status" role="status">{{ said }}</div>

    <div v-if="readError !== null" class="opened-repos__error" role="alert">
      <span>{{ t("openedRepos.failed", readError) }}</span>
      <!-- Not `disabled` while it reads: the button would lose the focus. -->
      <button type="button" class="opened-repos__btn" :aria-disabled="loading || undefined" @click="onRetry">
        {{ loading ? t("repoAccess.trying") : t("repoAccess.tryAgain") }}
      </button>
    </div>
    <div v-if="forgetError" class="opened-repos__error" role="alert">
      {{ t("openedRepos.forgetFailed", forgetError.path, forgetError.why) }}
    </div>

    <ul v-if="rows.length > 0" class="opened-repos__rows">
      <li v-for="(repo, i) in rows" :key="`${repo.kind} ${repo.path}`" class="opened-repos__row">
        <div class="opened-repos__info">
          <span class="opened-repos__name">{{ nameOf(repo.path) }}</span>
          <code class="opened-repos__path mono">{{ repo.path }}</code>
          <span class="opened-repos__meta">
            <template v-if="repo.kind === 'workspace-dir'">{{ t("openedRepos.workspaceDir") }} · </template>{{ viaText(repo.via) }}
          </span>
          <span v-if="repo.broad" class="opened-repos__mark">{{ t("openedRepos.homeHint") }}</span>
          <span v-if="markOf(repo.path)" class="opened-repos__mark">
            {{ markOf(repo.path) === "missing" ? t("repoAccess.missing") : t("repoAccess.noAnswer") }}
          </span>
        </div>
        <button
          v-tooltip="t('openedRepos.forgetHint')"
          type="button"
          class="opened-repos__btn"
          :aria-label="t('openedRepos.forgetNamed', repo.path)"
          :aria-describedby="hintId"
          :aria-disabled="forgetting !== null || undefined"
          @click="onForget(repo.path, i)"
        >
          {{ forgetting === repo.path ? t("openedRepos.forgetting") : t("openedRepos.forget") }}
        </button>
      </li>
    </ul>
    <p v-else-if="read" ref="empty" class="opened-repos__empty" tabindex="-1">{{ t("openedRepos.empty") }}</p>
    <p v-else-if="readError === null" class="opened-repos__empty">{{ t("common.loading") }}</p>
  </div>
</template>

<style scoped>
.opened-repos {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
}

.opened-repos__hint,
.opened-repos__empty {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}

.opened-repos__status {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
}

.opened-repos__error {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-3);
  font-size: var(--font-size-sm);
  color: var(--color-danger);
  overflow-wrap: anywhere;
}

/* A long list scrolls by itself: the settings below stay in reach. */
.opened-repos__rows {
  list-style: none;
  margin: 0;
  padding: 0;
  max-height: 360px;
  overflow-y: auto;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
}

.opened-repos__row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-4);
  padding: var(--space-4) var(--space-5);
  background: var(--color-bg);
}

.opened-repos__row + .opened-repos__row {
  border-top: 1px solid var(--color-border);
}

.opened-repos__info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: var(--font-size-sm);
  overflow-wrap: anywhere;
}

.opened-repos__name {
  font-weight: var(--font-weight-semibold);
  color: var(--color-text);
}

.opened-repos__path {
  color: var(--color-text);
}

.opened-repos__meta {
  color: var(--color-text-muted);
}

/* The warning colour marks the line: as text it is too pale in the light theme. */
.opened-repos__mark {
  margin-top: 2px;
  padding-left: var(--space-3);
  border-left: 2px solid var(--color-warning);
  color: var(--color-text);
}

.opened-repos__btn {
  flex-shrink: 0;
  padding: var(--space-2) var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text);
  font-size: var(--font-size-sm);
  cursor: pointer;
}

.opened-repos__btn:hover {
  background: var(--color-bg-tertiary);
}

.opened-repos__btn[aria-disabled="true"] {
  opacity: 0.6;
  cursor: default;
}
</style>
