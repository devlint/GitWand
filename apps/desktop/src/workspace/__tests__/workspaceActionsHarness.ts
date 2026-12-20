/**
 * Test-only: what the Actions shell tests (`WorkspaceActions*.test.ts`) share besides the module
 * mocks (`workspaceActionsMocks.ts`): opening the picker and the palette checks.
 */
import { expect, vi } from "vitest";
import { IS_MAC } from "../../utils/platform";
import { useTasks } from "../useTasks";
import { X, container, key, settle } from "./workspaceShellHarness";

export const paletteKey = (): KeyboardEventInit => (IS_MAC ? { key: "k", metaKey: true } : { key: "k", ctrlKey: true });
export const palette = () => document.querySelector(".palette-input");
export const picker = () => document.querySelector<HTMLElement>(".ws-picker");
export const escape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));

/** Selects the task and clicks the launcher's "Run an Action…"; resolves when the picker is on screen (`rendered: false`: a picker whose chunk never loads). */
export async function openPickerFromLauncher(rendered = true): Promise<void> {
  useTasks().select(X);
  await settle();
  container.querySelector<HTMLElement>('.ws-launcher [data-launch="action"]')!.click();
  if (rendered) await vi.waitFor(() => expect(picker()).not.toBeNull(), { timeout: 5000 });
  await settle();
}

/**
 * Loads the palette's lazy chunk (opens it, then closes it) so that a later "no palette" check
 * cannot pass just because the chunk is slow. Call it before the state under test is set.
 */
export async function warmPalette(): Promise<void> {
  key(paletteKey());
  await vi.waitFor(() => expect(palette()).not.toBeNull(), { timeout: 5000 });
  escape();
  await vi.waitFor(() => expect(palette()).toBeNull(), { timeout: 5000 });
  await settle();
}
