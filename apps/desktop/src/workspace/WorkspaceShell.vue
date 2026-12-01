<script setup lang="ts">
// Placeholder of the GitWand 4 workspace; later tasks build it.
import { useTheme } from "../composables/useTheme";
import { tw } from "../utils/workspaceStrings";

useTheme();
</script>

<template>
  <div class="ws">{{ tw("title") }}</div>
</template>
