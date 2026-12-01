/**
 * The terminal components the workspace shares with the classic terminal
 * panel, loaded from that panel's chunk (`components/TerminalPanel.vue`
 * re-exports them).
 *
 * Not imported directly: a module two lazy chunks import statically is split
 * into a chunk of its own, and `main.ts`, which preloads the panel's chunk,
 * would list that new file in the main chunk — over its budget.
 */
import { defineAsyncComponent } from "vue";

const panelChunk = () => import("../components/TerminalPanel.vue");

export const TerminalSurface = defineAsyncComponent(() => panelChunk().then((m) => m.TerminalSurface));
export const AgentIcon = defineAsyncComponent(() => panelChunk().then((m) => m.AgentIcon));
