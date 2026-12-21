// @vitest-environment jsdom
/**
 * The help pane in the shell: the rail's Help tile (a toggle, reopening the
 * task's last topic), the launcher's "?" and the palette's "Help:" entries
 * (they open a topic, never close it), Help on a task whose worktree cannot
 * be read, one topic per task, and the pane's lazy chunk. The harness is
 * `workspaceShellHarness.ts` (mount, the `/r1` + `X` world); the module mocks
 * come from `workspaceShellMocks.ts`. `HelpPane.vue` is the real one.
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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

import { X, container, key, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { paletteKey } from "./workspaceActionsHarness";
import { useTasks } from "../useTasks";
import { gitWorktreeList } from "../../utils/backend";
import { __resetPaneViewsForTests, paneView } from "../usePaneView";
import { resetTreePaneWidthForTests } from "../useTreePaneWidth";
import { tw } from "../../utils/workspaceStrings";

useShellHarness();
beforeEach(() => {
  __resetPaneViewsForTests();
  resetTreePaneWidthForTests();
  // A centre wide enough for the pane beside the task's minimum (the harness answers 320 everywhere).
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
    return this.classList.contains("ws-centre") ? 1200 : 320;
  });
});

const tile = (view: string) => container.querySelector<HTMLButtonElement>(`.ws-body__rail [data-rail="${view}"]`)!;
const help = () => container.querySelector<HTMLElement>(".ws-tree-pane.ws-help");
const list = () => container.querySelector<HTMLElement>(".ws-help .ws-help__list");
const page = () => container.querySelector<HTMLElement>(".ws-help .ws-help__page");
const launcherHelp = (topic: string) => container.querySelector<HTMLButtonElement>(`.ws-launcher [data-help="${topic}"]`)!;

async function select(path: string) {
  useTasks().select(path);
  await settle();
}
async function click(el: HTMLElement) {
  el.click();
  await settle();
}
/** Waits for the pane's lazy chunk to show the list, or the page of `topic`. */
async function shows(topic: string | null) {
  if (topic === null) await vi.waitFor(() => expect(list()).not.toBeNull(), { timeout: 3000 });
  else await vi.waitFor(() => expect(page()?.dataset.topic).toBe(topic), { timeout: 3000 });
}
async function closeHelp() {
  await click(container.querySelector<HTMLElement>(".ws-help__close")!);
  expect(help()).toBeNull();
}
/** Opens the palette and returns its rows' labels. */
async function paletteRows(): Promise<HTMLElement[]> {
  key(paletteKey());
  await settle();
  await vi.waitFor(() => expect(document.querySelector(".palette-item")).not.toBeNull(), { timeout: 3000 });
  return [...document.querySelectorAll<HTMLElement>(".palette-item")];
}
const labelOf = (el: HTMLElement) => el.querySelector(".palette-item-label")?.textContent?.trim() ?? "";

describe("WorkspaceShell — help pane", () => {
  it("the Help tile shows the help pane, not the restore points", async () => {
    await mountShell();
    await select(X);
    expect(tile("help").getAttribute("aria-pressed")).toBe("false");
    await click(tile("help"));
    await shows(null);
    expect(help()).not.toBeNull();
    expect(container.querySelector(".ws-restore")).toBeNull();
    expect(tile("help").getAttribute("aria-pressed")).toBe("true");
    expect(paneView(X)).toBe("help");
    await click(tile("help"));
    expect(help()).toBeNull();
    expect(paneView(X)).toBeNull();
    expect(tile("help").getAttribute("aria-pressed")).toBe("false");
  });

  it("the launcher's ? opens its topic; on the topic shown it keeps it; on another it switches", async () => {
    await mountShell();
    await select(X);
    await click(launcherHelp("actions"));
    await shows("actions");
    expect(tile("help").getAttribute("aria-pressed")).toBe("true");
    // The same "?" again: never a toggle.
    await click(launcherHelp("actions"));
    expect(page()?.dataset.topic).toBe("actions");
    expect(paneView(X)).toBe("help");
    // Another "?": the page switches.
    await click(launcherHelp("background-runs"));
    await shows("background-runs");
    expect(paneView(X)).toBe("help");
  });

  it("the tile reopens the last topic; All topics clears it", async () => {
    await mountShell();
    await select(X);
    await click(launcherHelp("actions"));
    await shows("actions");
    await closeHelp();
    await click(tile("help"));
    await shows("actions");
    await click(container.querySelector<HTMLElement>(".ws-help__back")!);
    await shows(null);
    await closeHelp();
    await click(tile("help"));
    await shows(null);
    expect(page()).toBeNull();
  });

  it("the palette's Help: entry opens that topic", async () => {
    await mountShell();
    await select(X);
    const label = tw("help.named", tw("help.welcome.title"));
    expect(label).toBe("Help: Welcome to GitWand 4");
    const row = (await paletteRows()).find((el) => labelOf(el) === label);
    expect(row).toBeDefined();
    await click(row!);
    await shows("welcome");
    expect(paneView(X)).toBe("help");
    // Again on the topic shown: it stays open.
    const again = (await paletteRows()).find((el) => labelOf(el) === label)!;
    await click(again);
    await shows("welcome");
    expect(paneView(X)).toBe("help");
  });

  it("a palette Help: entry ends with focus on the opened page's heading, pane open or closed", async () => {
    await mountShell();
    await select(X);
    const heading = () => container.querySelector<HTMLElement>(".ws-help__page .ws-help__heading");
    async function fromPalette(title: string) {
      const label = tw("help.named", tw(title as never));
      // Opened from the rail's search button, as a reader does.
      const search = container.querySelector<HTMLElement>(".ws-body__rail .ws-rail__search")!;
      search.focus();
      await click(search);
      await vi.waitFor(() => expect(document.querySelector(".palette-item")).not.toBeNull(), { timeout: 3000 });
      const row = [...document.querySelectorAll<HTMLElement>(".palette-item")].find((el) => labelOf(el) === label)!;
      await click(row);
      await vi.waitFor(() => expect(document.querySelector(".palette-input")).toBeNull(), { timeout: 3000 });
    }
    // Pane closed.
    await fromPalette("help.actions.title");
    await shows("actions");
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()), { timeout: 3000 });
    // Pane open on another topic.
    await fromPalette("help.welcome.title");
    await shows("welcome");
    await vi.waitFor(() => expect(document.activeElement).toBe(heading()), { timeout: 3000 });
    await settle();
    expect(document.activeElement).toBe(heading());
  });

  it("the launcher's ? opening a closed pane leaves focus on the ?", async () => {
    await mountShell();
    await select(X);
    launcherHelp("actions").focus();
    await click(launcherHelp("actions"));
    await shows("actions");
    await settle();
    expect(document.activeElement).toBe(launcherHelp("actions"));
  });

  it("Help works on a task whose worktree cannot be read", async () => {
    vi.mocked(gitWorktreeList).mockRejectedValue(new Error("not a git repository"));
    await mountShell();
    await select("/r1");
    expect(useTasks().selected.value?.error).toBe("not a git repository");
    expect(tile("tree").getAttribute("aria-disabled")).toBe("true");
    expect(tile("help").getAttribute("aria-disabled")).not.toBe("true");
    await click(tile("help"));
    await shows(null);
    expect(help()).not.toBeNull();
    expect(tile("help").getAttribute("aria-pressed")).toBe("true");
    // The palette's rows render no id (SearchPalette keeps it in a Vue key only): read by label.
    const labels = (await paletteRows()).map(labelOf);
    expect(labels).toContain(tw("help.named", tw("help.actions.title")));
    expect(labels).not.toContain(tw("palette.view.tree"));
  });

  it("Help with no room beside the task (364 px centre): open and pressed, not rendered", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.classList.contains("ws-centre") ? 364 : 320;
    });
    await mountShell();
    await select(X);
    await click(tile("help"));
    expect(paneView(X)).toBe("help");
    expect(tile("help").getAttribute("aria-pressed")).toBe("true");
    expect(help()).toBeNull();
    expect(container.querySelector(".ws-tree-resizer")).toBeNull();
    // The launcher's "?" keeps it open (never a toggle), still not rendered.
    await click(launcherHelp("actions"));
    expect(paneView(X)).toBe("help");
    expect(tile("help").getAttribute("aria-pressed")).toBe("true");
    expect(help()).toBeNull();
  });

  it("each task keeps its own help topic", async () => {
    await mountShell();
    await select(X);
    await click(launcherHelp("actions"));
    await shows("actions");
    await select("/r1");
    expect(help()).toBeNull();
    await click(tile("help"));
    await shows(null);
    await select(X);
    await shows("actions");
  });

  it("HelpPane is lazy", () => {
    const src = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf8");
    expect(src).toMatch(/defineAsyncComponent\(\(\) => import\("\.\/HelpPane\.vue"\)\)/);
    expect(src).not.toMatch(/import HelpPane from/);
  });
});
