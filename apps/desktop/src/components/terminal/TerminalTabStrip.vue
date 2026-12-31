<script setup lang="ts">
/**
 * A strip of terminal tabs with its "+" menu: one for the whole surface, or
 * one per pane once the task is split. It draws and asks; TerminalSurface acts.
 */
import { nextTick, ref, watchEffect } from "vue";
import type { TerminalTab, TerminalTabType } from "../../composables/useTerminalSessions";
import { useI18n } from "../../composables/useI18n";
import { tabMark } from "../../utils/agentStatus";
import AiSparkle from "../AiSparkle.vue";
import AgentIcon from "../AgentIcon.vue";

defineProps<{
  tabs: readonly TerminalTab[];
  /** The tab this strip shows. */
  activeId: number | null;
  classicMenu?: boolean;
  runs?: boolean;
  noNew?: boolean;
  /** What a tab's status mark says. */
  statusText: (tab: TerminalTab) => string;
  runLabel: string;
  actionLabel: string;
  /** The tab being dragged, from this strip or another. */
  dragged?: number | null;
  /** Where it would land in this strip: before that tab, or null for last; absent when it would not. */
  dropBefore?: number | null;
}>();
const emit = defineEmits<{
  select: [tab: TerminalTab];
  close: [tab: TerminalTab];
  rename: [tab: TerminalTab, title: string];
  "tab-menu": [e: MouseEvent, tab: TerminalTab];
  /** A press on a tab, which may become a drag. */
  grab: [e: PointerEvent, tab: TerminalTab];
  new: [type: TerminalTabType];
  "new-run": [];
  "new-action-run": [];
  "open-sessions": [];
  "new-ai-task": [];
}>();
const { t } = useI18n();

// ─── "+" dropdown ────────────────────────────────────────
const showDropdown = ref(false);

// Single source of truth for the outside-click listener. watchEffect adds the
// listener when showDropdown is true and removes it when false — no manual
// add/remove scattered across openDropdown and selectDropdownItem.
watchEffect((onCleanup) => {
  if (!showDropdown.value) return;
  function close() { showDropdown.value = false; }
  document.addEventListener("click", close);
  onCleanup(() => document.removeEventListener("click", close));
});

const menuRef = ref<HTMLElement | null>(null);
/** The panel is docked at the bottom: when it is short, open the menu upward. */
const menuUp = ref(false);
/** The strip is at the right edge (a pane there): open the menu leftward. */
const menuLeft = ref(false);

async function openDropdown(e: MouseEvent) {
  e.stopPropagation();
  showDropdown.value = !showDropdown.value;
  if (!showDropdown.value) return;
  menuUp.value = menuLeft.value = false;
  await nextTick();
  const menu = menuRef.value;
  const box = menu?.getBoundingClientRect();
  if (!box) return;
  if (box.bottom > window.innerHeight - 8) menuUp.value = true;
  if (box.right > window.innerWidth - 8) menuLeft.value = true;
}

function selectDropdownItem(action: () => void) {
  showDropdown.value = false;
  action();
}

// Inline rename.
const editingId = ref<number | null>(null);
const editValue = ref("");
function startRename(tab: TerminalTab) {
  editingId.value = tab.id;
  editValue.value = tab.title;
}
function onPointerDown(e: PointerEvent, tab: TerminalTab) {
  // The close cross is no handle, nor the field of a tab being renamed.
  if (editingId.value === tab.id || (e.target as Element).closest(".tp__close")) return;
  emit("grab", e, tab);
}
function commitRename(tab: TerminalTab) {
  if (editValue.value.trim()) {
    emit('rename', tab, editValue.value.trim());
  }
  editingId.value = null;
}
</script>

<template>
  <div class="tp__tabs">
    <button
      v-for="tab in tabs"
      :key="tab.id"
      class="tp__tab"
      :class="{
        'tp__tab--active': tab.id === activeId,
        'tp__tab--exited': tab.status === 'exited',
        'tp__tab--dragged': tab.id === dragged,
        'tp__tab--drop-before': dropBefore === tab.id,
        'tp__tab--drop-after': dropBefore === null && tab === tabs[tabs.length - 1],
      }"
      :data-tab="tab.id"
      @pointerdown="onPointerDown($event, tab)"
      @click="emit('select', tab)"
      @contextmenu="emit('tab-menu', $event, tab)"
      @dblclick="startRename(tab)"
    >
      <input
        v-if="editingId === tab.id"
        v-model="editValue"
        class="tp__rename"
        @keyup.enter="commitRename(tab)"
        @blur="commitRename(tab)"
      />
      <span v-else class="tp__tab-label">
        <svg v-if="tab.type === 'shell' || tab.type === 'setup'" class="tp__tab-icon tp__tab-icon--shell" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>
        </svg>
        <AgentIcon v-else class="tp__tab-icon" :agent="tab.type === 'run' ? (tab.agentSeen ?? 'claude') : tab.type" />
        <svg v-if="tab.type === 'run'" class="tp__tab-run" width="9" height="9" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
        <span
          v-if="tabMark(tab.status)"
          class="tp__status"
          :class="'tp__status--' + tabMark(tab.status)"
          role="img"
          :aria-label="statusText(tab)"
          v-tooltip="statusText(tab)"
        />
        <span class="tp__tab-title">{{ tab.title }}</span>
        <span v-if="tab.hasUnread && tab.id !== activeId" class="tp__unread" />
      </span>
      <span
        class="tp__close"
        role="button"
        :aria-label="t('terminal.closeTab')"
        @click.stop="emit('close', tab)"
      >×</span>
    </button>

    <div v-if="!noNew" class="tp__new-wrap">
      <button
        class="tp__new"
        v-tooltip="t('terminal.newTab')"
        :aria-label="t('terminal.newTab')"
        aria-haspopup="menu"
        :aria-expanded="showDropdown"
        @click="openDropdown"
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
          <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
        </svg>
      </button>
      <div
        v-if="showDropdown"
        ref="menuRef"
        class="gw-menu tp__menu"
        :class="{ 'tp__menu--up': menuUp, 'tp__menu--left': menuLeft }"
        role="menu"
        @click.stop
      >
        <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new', 'shell'))">
          <svg class="tp__menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>
          </svg>
          {{ t('terminal.menuShell') }}
        </button>
        <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new', 'claude'))">
          <AgentIcon class="tp__menu-icon" agent="claude" />
          {{ t('terminal.menuClaude') }}
        </button>
        <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new', 'codex'))">
          <AgentIcon class="tp__menu-icon" agent="codex" />
          {{ t('terminal.menuCodex') }}
        </button>
        <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new', 'opencode'))">
          <AgentIcon class="tp__menu-icon" agent="opencode" />
          {{ t('terminal.menuOpenCode') }}
        </button>
        <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new', 'antigravity'))">
          <AgentIcon class="tp__menu-icon" agent="antigravity" />
          {{ t('terminal.menuAntigravity') }}
        </button>
        <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new', 'vibe'))">
          <AgentIcon class="tp__menu-icon" agent="vibe" />
          {{ t('terminal.menuVibe') }}
        </button>
        <template v-if="runs">
          <div class="gw-menu__separator" role="separator"></div>
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new-run'))">
            <svg class="tp__menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polygon points="6 4 20 12 6 20 6 4"/>
            </svg>
            {{ runLabel }}
          </button>
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new-action-run'))">
            <svg class="tp__menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M13 2 4 14h7l-1 8 9-12h-7z"/>
            </svg>
            {{ actionLabel }}
          </button>
        </template>
        <template v-if="classicMenu">
          <div class="gw-menu__separator" role="separator"></div>
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('open-sessions'))">
            <svg class="tp__menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/>
              <circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>
            </svg>
            {{ t('terminal.menuSessions') }}
          </button>
          <div class="gw-menu__separator" role="separator"></div>
          <button class="gw-menu__item tp__menu-item tp__menu-item--ai" role="menuitem" @click="selectDropdownItem(() => emit('new-ai-task'))">
            <AiSparkle class="tp__menu-icon" :size="14" :animated="false" />
            {{ t('terminal.menuNewAiTask') }}
          </button>
        </template>
      </div>
    </div>
    <slot name="tabs-end" />
  </div>
</template>

<style scoped>
.tp__tabs {
  display: flex;
  gap: 2px;
  /* Stretch, not center: the + button takes the tabs' full height so it sits
     flush on the terminal surface like a tab does. */
  align-items: stretch;
  padding: 1px 6px 0px;
  margin-bottom: 0px;
  flex-shrink: 0;
}

.tp__tab {
  display: flex;
  gap: 6px;
  align-items: center;
  padding: 7px 10px;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
  background: var(--bg-base, var(--color-bg));
  opacity: 0.7;
  border: none;
  cursor: pointer;
  color: inherit;
  font-size: var(--font-size-sm);
}

.tp__tab--active {
  background: var(--bg-base, var(--color-bg));
  opacity: 1 !important;
}

.tp__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  opacity: 0.5;
  flex-shrink: 0;
}

.tp__close:hover {
  opacity: 1;
  background: var(--color-bg-hover);
}

.tp__new {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  cursor: pointer;
  padding: 0 16px;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
  color: inherit;
  background: var(--bg-base, var(--color-bg));
  opacity: 0.7;
}

.tp__new:hover,
.tp__tab:hover {
  background: var(--bg-base, var(--color-bg));
  opacity: 0.8;
}

/* Dragged: the tab stays in its place, dimmed; a bar shows where it would go. */
.tp__tab.tp__tab--dragged {
  cursor: grabbing;
}
.tp__tab--dragged > * {
  opacity: 0.45;
}
.tp__tab--drop-before,
.tp__tab--drop-after {
  position: relative;
}
.tp__tab--drop-before::before,
.tp__tab--drop-after::after {
  content: "";
  position: absolute;
  top: 6px;
  bottom: 6px;
  width: 2px;
  border-radius: 1px;
  background: var(--ws-accent, var(--color-accent));
}
.tp__tab--drop-before::before {
  left: -3px;
}
.tp__tab--drop-after::after {
  right: -3px;
}

.tp__tab-run {
  flex-shrink: 0;
  margin-left: -3px;
  opacity: 0.7;
}

.tp__rename {
  width: 90px;
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  color: inherit;
  font-size: inherit;
  padding: 0 4px;
}

.tp__new-wrap {
  position: relative;
  display: flex;
}

/* "+" menu — look from the shared .gw-menu / .gw-menu__item (main.css),
   the same as the tab bar's "+" menu (RepoTabStrip). */
.tp__menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 100;
  min-width: 200px;
}

.tp__menu--left {
  left: auto;
  right: 0;
}

.tp__menu--up {
  top: auto;
  bottom: calc(100% + 4px);
}

/* Left icon slot — one 14px column for every item. */
.tp__menu-icon {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  color: var(--color-text-muted);
}

.tp__menu-item:hover svg.tp__menu-icon {
  color: var(--color-accent);
}

/* AI entry: the AI colour, like every other AI action (see AiSparkle). */
.tp__menu-item--ai,
.tp__menu-item--ai .tp__menu-icon {
  color: var(--color-ai);
}

.tp__menu-item--ai:hover {
  background: var(--color-ai-soft);
}

.tp__menu-item--ai:hover,
.tp__menu-item--ai:hover .tp__menu-icon {
  color: var(--color-ai-hover);
}

.tp__tab-label {
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
}

.tp__tab-icon {
  flex-shrink: 0;
}

.tp__tab-icon--shell {
  opacity: 0.6;
}

.tp__status {
  display: inline-block;
  width: 8px;
  height: 8px;
  flex-shrink: 0;
  box-sizing: border-box;
}
/* Shapes differ as well as colours: the meaning is not carried by colour alone. */
.tp__status--working {
  border-radius: 50%;
  background: var(--color-text-subtle);
  animation: tp-status-pulse 1.4s ease-in-out infinite;
}
.tp__status--blocked {
  background: var(--color-accent);
  transform: rotate(45deg);
}
.tp__status--yourTurn {
  border-radius: 50%;
  border: 2px solid var(--color-accent);
  opacity: 0.8;
}
.tp__status--exited {
  width: 6px;
  height: 2px;
  background: var(--color-text-subtle);
}
.tp__tab--exited {
  color: var(--color-text-subtle);
}
@keyframes tp-status-pulse {
  50% { opacity: 0.3; }
}
@media (prefers-reduced-motion: reduce) {
  .tp__status--working { animation: none; }
}

.tp__unread {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-accent);
  flex-shrink: 0;
}

/* A pane's strip: as many tabs as it holds, their titles cut, never over the next pane. */
.tp__tab-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.tp__pane-strip .tp__tab {
  flex: 0 1 auto;
  min-width: 0;
}
</style>
