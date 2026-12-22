<script setup lang="ts">
import { computed } from "vue";
import { useI18n } from "../composables/useI18n";
import { useSupportPrompt } from "../composables/useSupportPrompt";
import BaseModal from "./BaseModal.vue";

const { t, locale } = useI18n();
const { resolvedCount, statsSince, later, openSupport } = useSupportPrompt();

const emit = defineEmits<{ close: [] }>();

function onLater() {
  later();
  emit("close");
}

function onSupport(which: "coffee" | "github") {
  openSupport(which);
  emit("close");
}

const sinceLabel = computed(() => {
  const iso = statsSince.value;
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  try {
    return new Intl.DateTimeFormat(locale.value, { dateStyle: "long" }).format(d);
  } catch {
    return d.toLocaleDateString();
  }
});

const countLabel = computed(() => {
  try {
    return new Intl.NumberFormat(locale.value).format(resolvedCount.value);
  } catch {
    return String(resolvedCount.value);
  }
});
</script>

<template>
  <BaseModal size="sm" hide-header :aria-label="t('support.title')" @close="onLater">
    <div class="spm-body">
      <div class="spm-icon" aria-hidden="true">
        <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke-width="1.6"
          stroke-linecap="round" stroke-linejoin="round">
          <path d="M8 3c0 1 1 1.5 1 2.5S8 7 8 7M12 3c0 1 1 1.5 1 2.5S12 7 12 7" />
          <path d="M4 10h13v4a6 6 0 0 1-6 6h-1a6 6 0 0 1-6-6v-4z" />
          <path d="M17 11h1.5a2.5 2.5 0 0 1 0 5H17" />
        </svg>
      </div>

      <div class="spm-head">
        <h2 class="spm-title">{{ t('support.title') }}</h2>
        <p class="spm-subtitle">{{ t('support.subtitle') }}</p>
      </div>

      <p class="spm-text">{{ t('support.body') }}</p>

      <p v-if="sinceLabel" class="spm-badge">
        <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
          <path d="M12 21s-7-4.5-9.5-9A5.5 5.5 0 0 1 12 6a5.5 5.5 0 0 1 9.5 6c-2.5 4.5-9.5 9-9.5 9z" />
        </svg>
        <span>{{ t('support.badge', countLabel, sinceLabel) }}</span>
      </p>

      <div class="spm-actions">
        <button type="button" class="bm-btn bm-btn--primary spm-coffee" @click="onSupport('coffee')">
          {{ t('support.donate') }}
        </button>
        <button type="button" class="spm-link" @click="onSupport('github')">
          {{ t('support.star') }}
        </button>
        <button type="button" class="spm-link spm-link--muted" @click="onLater">
          {{ t('support.later') }}
        </button>
      </div>
    </div>
  </BaseModal>
</template>

<style scoped>
.spm-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  /* Rhythm: 20px between the blocks, more air before the actions,
     the title and its subtitle kept together. */
  gap: var(--space-7);
  padding: var(--space-8) var(--space-5) var(--space-5);
}

.spm-icon {
  display: grid;
  place-items: center;
  width: 64px;
  height: 64px;
  border-radius: 50%;
  background: var(--color-accent-soft);
}
.spm-icon svg { stroke: var(--color-accent); }

.spm-head {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}

.spm-title {
  margin: 0;
  font-size: var(--font-size-xl);
  font-weight: var(--font-weight-semibold);
  color: var(--color-text);
}

.spm-subtitle {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}

.spm-text {
  margin: 0;
  font-size: var(--font-size-md);
  line-height: var(--line-height-normal);
  color: var(--color-text);
  text-wrap: pretty;
}

.spm-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-2) var(--space-3);
  border: 1px solid color-mix(in srgb, var(--color-accent) 35%, transparent);
  border-radius: var(--radius-md);
  background: var(--color-accent-soft);
  font-size: var(--font-size-xs);
  color: var(--color-text);
  text-align: left;
}
.spm-badge svg { flex: none; fill: var(--color-accent); }

.spm-actions {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-4);
  width: 100%;
  margin-top: var(--space-4);
}

/* The primary button (GitWand violet), full width and a size up. */
.bm-btn.spm-coffee {
  justify-content: center;
  width: 100%;
  padding: var(--space-5) var(--space-6);
  border-radius: var(--radius-md);
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
}

.spm-link {
  align-self: center;
  padding: var(--space-1) var(--space-2);
  border: none;
  border-radius: var(--radius-sm);
  background: none;
  font: inherit;
  font-size: var(--font-size-sm);
  color: var(--color-accent);
  cursor: pointer;
}
.spm-link:hover { text-decoration: underline; }
.spm-link--muted { color: var(--color-text-muted); }

@media (prefers-reduced-motion: reduce) {
  .bm-btn.spm-coffee:hover:not(:disabled) { transform: none; }
}
</style>
