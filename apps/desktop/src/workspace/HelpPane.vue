<script setup lang="ts">
/**
 * HelpPane — help beside a task, in the workspace's split pane (v4), next to
 * the Git Tree, the pull request and the restore points. With no topic it
 * lists the topics (title and one-line blurb); with one it shows its page:
 * what it is for, Example, How to, Good to know, See also. Every paragraph,
 * step and bullet is one workspace string key (helpTopics.ts), rendered as
 * text only. The workspace keeps which topic is shown: the pane only emits
 * `open` (a topic, or null for the list) and `close`.
 *
 * Focus: any topic change after mount (an in-pane link, a "?" or a palette
 * entry while the pane is open) scrolls the body to the top and focuses the
 * new page's heading, or on the list the topic the reader came from (else the first). Mounting the
 * pane moves no focus, as the other pane views do, unless the workspace asks
 * for it with `focusHeading`: it does after a palette "Help: …" entry, once
 * the palette is gone (the palette has no trigger in the pane to give focus
 * back to). The pane honours that ask, mounted or not yet, and emits `focused`.
 */
import { computed, nextTick, ref, useId, watch } from "vue";
import { tw } from "../utils/workspaceStrings";
import ToolIcon from "../components/icons/ToolIcon.vue";
import { HELP_TOPICS, helpSections, helpTopic, type HelpTopicId } from "./helpTopics";
import { RAIL_VIEW_ICON } from "./toolRail";

const props = defineProps<{
  /** The topic shown; null: the list. */
  topic: HelpTopicId | null;
  /** The workspace asks for focus on the page's heading (or the list); answered by `focused`. */
  focusHeading?: boolean;
}>();

const emit = defineEmits<{
  open: [topic: HelpTopicId | null];
  close: [];
  focused: [];
}>();

const page = computed(() => (props.topic ? helpTopic(props.topic) : null));
const sections = computed(() => new Set(page.value ? helpSections(page.value) : []));
const body = ref<HTMLElement | null>(null);
/** Per-instance id prefix for the topic rows' name (title) and description (blurb). */
const uid = useId();

/** After the render: the body back at the top, focus on the page's heading or the first topic. */
async function focusPage(from: HelpTopicId | null = null): Promise<void> {
  await nextTick();
  const el = body.value;
  if (!el) return;
  el.scrollTop = 0;
  const target = props.topic
    ? el.querySelector<HTMLElement>(".ws-help__heading")
    : ((from && el.querySelector<HTMLElement>(`.ws-help__topic[data-topic="${from}"]`)) || el.querySelector<HTMLElement>(".ws-help__topic"));
  target?.focus();
}
// Any topic change moves focus, an in-pane one (a row, All topics, a see-also) and an
// outside one alike (a "?" or a palette entry while the pane is open).
watch(() => props.topic, (_now, before) => void focusPage(before));
// The workspace's ask (a palette entry), on mount too: the pane may mount after it.
watch(
  () => props.focusHeading,
  async (ask) => {
    if (!ask) return;
    await focusPage();
    emit("focused");
  },
  { immediate: true },
);
</script>

<template>
  <section class="ws-help" :aria-label="tw('rail.view.help')">
    <header class="ws-help__head ws-pane-head">
      <span class="ws-pane-head__icon" aria-hidden="true"><ToolIcon :name="RAIL_VIEW_ICON.help" :size="14" /></span>
      <h2 class="ws-help__title ws-pane-head__title">{{ tw("rail.view.help") }}</h2>
      <button type="button" class="btn btn--icon ws-pane-head__close ws-help__close" :aria-label="tw('help.close')" :title="tw('help.close')" @click="emit('close')">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
        </svg>
      </button>
    </header>
    <div ref="body" class="ws-help__body">
      <nav v-if="!page" class="ws-help__list" :aria-label="tw('help.topics')">
        <ul>
          <li v-for="t in HELP_TOPICS" :key="t.id">
            <button
              type="button"
              class="ws-help__topic"
              :data-topic="t.id"
              :aria-labelledby="`${uid}-${t.id}-title`"
              :aria-describedby="`${uid}-${t.id}-blurb`"
              @click="emit('open', t.id)"
            >
              <strong :id="`${uid}-${t.id}-title`">{{ tw(t.title) }}</strong>
              <span :id="`${uid}-${t.id}-blurb`">{{ tw(t.blurb) }}</span>
            </button>
          </li>
        </ul>
      </nav>
      <template v-else>
        <button type="button" class="btn ws-btn--link ws-btn--sm ws-help__back" @click="emit('open', null)">{{ tw("help.allTopics") }}</button>
        <article class="ws-help__page" :data-topic="page.id">
          <h3 class="ws-help__heading" tabindex="-1">{{ tw(page.title) }}</h3>
          <p v-for="k in page.intro" :key="k">{{ tw(k) }}</p>
          <section v-if="sections.has('example')" class="ws-help__section" data-section="example">
            <h4>{{ tw("help.example") }}</h4>
            <p v-for="k in page.example ?? []" :key="k">{{ tw(k) }}</p>
            <pre v-if="page.exampleCode" class="ws-help__code"><code>{{ tw(page.exampleCode) }}</code></pre>
          </section>
          <section v-if="sections.has('howto')" class="ws-help__section" data-section="howto">
            <h4>{{ tw("help.howTo") }}</h4>
            <ol>
              <li v-for="k in page.steps ?? []" :key="k">{{ tw(k) }}</li>
            </ol>
          </section>
          <section v-if="sections.has('notes')" class="ws-help__section" data-section="notes">
            <h4>{{ tw("help.goodToKnow") }}</h4>
            <ul>
              <li v-for="k in page.notes ?? []" :key="k">{{ tw(k) }}</li>
            </ul>
          </section>
          <section v-if="sections.has('seealso')" class="ws-help__section" data-section="seealso">
            <h4>{{ tw("help.seeAlso") }}</h4>
            <ul class="ws-help__see">
              <li v-for="id in page.seeAlso ?? []" :key="id">
                <button type="button" class="btn ws-btn--link ws-btn--sm" :data-see="id" @click="emit('open', id)">{{ tw(helpTopic(id).title) }}</button>
              </li>
            </ul>
          </section>
        </article>
      </template>
    </div>
  </section>
</template>

<style scoped>
/* v4 visual language: a pane view like the restore points. Workspace variables only. */
.ws-help {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  background: var(--ws-panel);
}
.ws-help__body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-3);
  padding: var(--space-4) var(--space-5);
  color: var(--ws-text);
  font-size: var(--font-size-sm);
  line-height: var(--line-height-normal);
}
.ws-help__list ul,
.ws-help__see {
  list-style: none;
  margin: 0;
  padding: 0;
}
.ws-help__list ul {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.ws-help__topic {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
  width: 100%;
  padding: var(--space-4) var(--space-5);
  border: 0;
  border-radius: var(--ws-radius-row);
  background: transparent;
  color: var(--ws-text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.ws-help__topic:hover {
  background: var(--ws-hover);
}
.ws-help__topic:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: -2px;
}
.ws-help__topic strong {
  font-weight: var(--font-weight-semibold);
}
.ws-help__topic span {
  color: var(--ws-text-muted);
  font-size: var(--font-size-xs);
}
.ws-help__back {
  align-self: flex-start;
}
.ws-help__page {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
  min-width: 0;
}
.ws-help__page p,
.ws-help__page ol,
.ws-help__page ul {
  margin: 0;
  overflow-wrap: anywhere;
}
.ws-help__page ol,
.ws-help__page ul:not(.ws-help__see) {
  padding-left: var(--space-7);
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.ws-help__heading {
  margin: 0;
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  color: var(--ws-text);
}
.ws-help__heading:focus {
  outline: none;
}
.ws-help__heading:focus-visible {
  outline: 2px solid var(--ws-focus);
  outline-offset: 2px;
  border-radius: var(--ws-radius-sm);
}
.ws-help__section {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.ws-help__section h4 {
  margin: var(--space-2) 0 0;
  color: var(--ws-text-secondary);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-semibold);
}
.ws-help__see {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
}
.ws-help__code {
  margin: 0;
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--ws-inset-border);
  border-radius: var(--ws-radius-sm);
  background: var(--ws-inset);
  color: var(--ws-text);
  font-family: var(--font-mono);
  font-size: var(--font-size-base);
  line-height: var(--line-height-normal);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
