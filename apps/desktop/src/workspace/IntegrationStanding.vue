<script setup lang="ts">
/**
 * IntegrationStanding — "Where the branch stands" (v4 Integration mode, beside
 * the steps): the task's branch and its target as two lanes, with the counts
 * the mode read (`snapshot.standing` against `plan.ref`). The drawing is
 * decorative (aria-hidden): the rows say everything, in reading order. No
 * merge-base oid is read: the base row is a label. The host mounts it only
 * when a standing was read (never a placeholder).
 */
import { computed, useId } from "vue";
import { tw, twCount } from "../utils/workspaceStrings";
import { standingRows } from "./integrationChrome";

const props = defineProps<{ branch: string; target: string; ahead: number; behind: number }>();

const headingId = useId();
const rows = computed(() =>
  standingRows({ branch: props.branch, ref: props.target, standing: { ahead: props.ahead, behind: props.behind } }),
);
</script>

<template>
  <aside class="ist" :aria-labelledby="headingId">
    <h3 :id="headingId" class="ist__title">{{ tw("integration.where.title") }}</h3>
    <p v-if="rows?.kind === 'same'" class="ist__same">{{ tw("integration.where.same", target) }}</p>
    <div v-else-if="rows" class="ist__graph">
      <svg class="ist__lanes" width="30" height="78" viewBox="0 0 30 78" aria-hidden="true">
        <!-- A zero count has no tip: neither its node nor its segment above the base is drawn. -->
        <path v-if="behind > 0" class="ist__lane ist__lane--target" d="M7 0 V65" />
        <path class="ist__lane ist__lane--target ist__lane--history" d="M7 65 V78" />
        <path v-if="ahead > 0" class="ist__lane ist__lane--task" d="M21 0 V39 Q21 52 7 65" />
        <circle v-if="ahead > 0" class="ist__node ist__node--task" cx="21" cy="13" r="5" />
        <circle v-if="behind > 0" class="ist__node ist__node--target" cx="7" cy="39" r="5" />
        <circle class="ist__node ist__node--base" cx="7" cy="65" r="5" />
      </svg>
      <ul class="ist__rows">
        <li><span class="ist__name" :title="branch">{{ branch }}</span> <span class="ist__count">{{ twCount(ahead, "integration.where.aheadOne", "integration.where.aheadOther") }}</span></li>
        <li><span class="ist__name" :title="target">{{ target }}</span> <span class="ist__count">{{ twCount(behind, "integration.where.behindOne", "integration.where.behindOther") }}</span></li>
        <li class="ist__base">{{ tw("integration.where.base") }}</li>
      </ul>
    </div>
  </aside>
</template>

<style scoped>
/* On the inset, beside the steps; wraps under them when the centre is narrow (.im__body wraps). */
.ist {
  flex: 1 1 260px;
  max-width: 360px;
  min-width: 220px;
  padding: 14px 16px;
  background: var(--ws-inset);
  border: 1px solid var(--ws-line);
  border-radius: var(--ws-radius-panel);
}
.ist__title {
  margin: 0 0 10px;
  font-size: var(--font-size-xs);
  font-weight: 700;
  letter-spacing: .06em;
  text-transform: uppercase;
  color: var(--ws-text-muted);
}
.ist__graph { display: flex; gap: 10px; min-width: 0; }
.ist__lanes { flex: none; }
.ist__rows {
  list-style: none;
  margin: 0;
  padding: 0;
  display: grid;
  grid-auto-rows: 26px;
  align-items: center;
  font-size: var(--font-size-sm);
  min-width: 0;
  flex: 1 1 auto;
}
.ist__rows > li { display: flex; gap: 6px; align-items: baseline; min-width: 0; }
.ist__name {
  font-family: var(--font-mono);
  color: var(--ws-text-secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.ist__count { flex: none; color: var(--ws-text-muted); }
.ist__base { color: var(--ws-text-muted); }
.ist__same { margin: 0; font-size: var(--font-size-sm); color: var(--ws-text-muted); }
/* The lanes (decision 1): the task in the accent, the target in muted grey, the base a hollow idle node. */
.ist__lane { fill: none; stroke-width: 2; }
.ist__lane--task { stroke: var(--ws-accent); }
.ist__lane--target { stroke: var(--ws-text-muted); }
.ist__node--task { fill: var(--ws-accent); }
.ist__node--target { fill: var(--ws-text-muted); }
.ist__node--base { fill: var(--ws-inset); stroke: var(--ws-idle); stroke-width: 2; }
</style>
