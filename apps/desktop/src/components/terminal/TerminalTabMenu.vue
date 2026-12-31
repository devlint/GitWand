<script setup lang="ts">
/** The right-click menu of a terminal tab: where to put it, and a new shell beside it. */
import { nextTick, onBeforeUnmount, onMounted, ref } from "vue";

export interface TabMenuItem {
  label: string;
  hint?: string;
  disabled?: boolean;
  /** A line above it. */
  separator?: boolean;
  run(): void;
}
const props = defineProps<{ x: number; y: number; items: readonly TabMenuItem[]; note?: string }>();
const emit = defineEmits<{ close: [] }>();

const root = ref<HTMLElement | null>(null);
const at = ref({ x: props.x, y: props.y });
const before = document.activeElement as HTMLElement | null;

const buttons = () => [...(root.value?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];

onMounted(async () => {
  document.addEventListener("pointerdown", onOutside, true);
  window.addEventListener("blur", close);
  await nextTick();
  const box = root.value?.getBoundingClientRect();
  if (box) {
    at.value = {
      x: Math.max(8, Math.min(props.x, window.innerWidth - box.width - 8)),
      y: Math.max(8, Math.min(props.y, window.innerHeight - box.height - 8)),
    };
  }
  (buttons()[0] ?? root.value)?.focus({ preventScroll: true });
});
onBeforeUnmount(() => {
  document.removeEventListener("pointerdown", onOutside, true);
  window.removeEventListener("blur", close);
});

function onOutside(e: PointerEvent) {
  if (!root.value?.contains(e.target as Node)) close();
}
function close() {
  emit("close");
}
function run(item: TabMenuItem) {
  // The focus goes back first: the action may give it to another terminal.
  before?.focus({ preventScroll: true });
  item.run();
  close();
}
function onKey(e: KeyboardEvent) {
  if (e.key === "Escape" || e.key === "Tab") {
    e.preventDefault();
    e.stopPropagation();
    before?.focus({ preventScroll: true });
    close();
  } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    const list = buttons();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    list[(i + (e.key === "ArrowDown" ? 1 : -1) + list.length) % list.length]?.focus();
  }
}
</script>

<template>
  <Teleport to="body">
    <div
      ref="root"
      class="gw-menu tp-tab-menu"
      role="menu"
      tabindex="-1"
      :style="{ left: at.x + 'px', top: at.y + 'px' }"
      @keydown="onKey"
      @contextmenu.prevent
    >
      <template v-for="(item, i) in items" :key="i">
        <div v-if="item.separator" class="gw-menu__separator" role="separator" />
        <button type="button" class="gw-menu__item" role="menuitem" :disabled="item.disabled" @click="run(item)">
          <span class="tp-tab-menu__label">{{ item.label }}</span>
          <kbd v-if="item.hint" class="tp-tab-menu__hint">{{ item.hint }}</kbd>
        </button>
      </template>
      <p v-if="note" class="tp-tab-menu__note">{{ note }}</p>
    </div>
  </Teleport>
</template>

<style scoped>
.tp-tab-menu {
  position: fixed;
  z-index: 1000;
  min-width: 240px;
  max-width: 360px;
  outline: none;
}
.tp-tab-menu .gw-menu__item:disabled {
  opacity: 0.45;
  cursor: default;
}
.tp-tab-menu__label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  text-align: left;
}
.tp-tab-menu__hint {
  font: inherit;
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}
.tp-tab-menu__note {
  margin: 4px 12px 6px;
  font-size: var(--font-size-sm);
  color: var(--color-text-muted);
}
</style>
