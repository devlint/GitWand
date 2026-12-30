// @vitest-environment jsdom
/**
 * The palette's focus ask on the help pane dies with what it was for: a task
 * switched while the pane's chunk is still loading leaves no ask behind, so
 * the pane shown on coming back does not move focus. A file of its own: the
 * `HelpPane.vue` chunk is held back by a gate, which a module mock keeps for
 * the whole file. The rest is `WorkspaceHelp.test.ts`'s set-up.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const gate = vi.hoisted(() => {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  return { opened, open };
});

vi.mock("../HelpPane.vue", async (importOriginal) => {
  await gate.opened;
  return importOriginal();
});
vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>()),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);

import { X, container, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { __resetPaneViewsForTests, paneView } from "../usePaneView";
import { resetTreePaneWidthForTests } from "../useTreePaneWidth";
import { tw } from "../../utils/workspaceStrings";

useShellHarness();
beforeEach(() => {
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? 1200 : 320;
  });
});

const tile = () => container.querySelector<HTMLButtonElement>('.ws-body__rail [data-rail="help"]')!;
async function select(path: string) {
  useTasks().select(path);
  await settle();
}

describe("WorkspaceShell — the palette's help focus ask", () => {
  it("dies with a task switch before the pane mounts: the pane shown on coming back moves no focus", async () => {
    await mountShell();
    await select(X);
    // The palette, from the rail's search button: "Help: Actions" (the pane's chunk held back).
    const search = container.querySelector<HTMLElement>(".ws-body__rail .ws-rail__search")!;
    search.click();
    await settle();
    await vi.waitFor(() => expect(document.querySelector(".palette-item")).not.toBeNull(), { timeout: 3000 });
    const label = tw("help.named", tw("help.actions.title"));
    const row = [...document.querySelectorAll<HTMLElement>(".palette-item")].find(
      (el) => el.querySelector(".palette-item-label")?.textContent?.trim() === label,
    )!;
    row.click();
    await settle();
    expect(document.querySelector(".palette-input")).toBeNull();
    expect(paneView(X)).toBe("help");
    expect(container.querySelector(".ws-help")).toBeNull();
    // Another task, then back: X's Help is still open (its pressed tile), the tile focused.
    // The view never left Help on X: only the task switch can have dropped the ask.
    await select("/r1");
    await select(X);
    expect(paneView(X)).toBe("help");
    expect(tile().getAttribute("aria-pressed")).toBe("true");
    tile().focus();
    // The chunk arrives: the pane mounts and leaves focus on the tile.
    gate.open();
    await vi.waitFor(() => expect(container.querySelector(".ws-help__page")).not.toBeNull(), { timeout: 3000 });
    await settle();
    expect(document.activeElement).toBe(tile());
  });
});
