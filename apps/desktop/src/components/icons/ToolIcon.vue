<script setup lang="ts">
import { TOOL_ICONS, type ToolIconName } from "./toolIcons";

withDefaults(defineProps<{ name: ToolIconName; size?: number }>(), { size: 16 });
</script>

<template>
  <svg
    class="tool-icon"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    fill="none"
    stroke="currentColor"
    stroke-width="1.8"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path v-for="(d, i) in TOOL_ICONS[name]" :key="i" :d="d" />
  </svg>
</template>
