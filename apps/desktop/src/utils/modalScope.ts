import type { InjectionKey } from "vue";

/**
 * Where a BaseModal (or FolderPicker) opens inside the workspace:
 * - "modal": teleported to <body> as today, with the class `ws-modal` (the workspace frame);
 * - "embedded": inline in a pane of the workspace (a rail window), with no dialog semantics.
 * Nothing provided (the classic interface): the classic modal, unchanged.
 */
export type ModalScope = "modal" | "embedded";

export const MODAL_SCOPE_KEY: InjectionKey<ModalScope> = Symbol("modalScope");
