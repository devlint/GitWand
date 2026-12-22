// @vitest-environment jsdom
/**
 * The keymap is held by the Actions state alone while the picker chunk has not rendered yet
 * (no role=dialog in the DOM): the loader of ActionPicker never resolves here.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../ActionPicker.vue", () => new Promise(() => {}));
vi.mock("../../utils/backend-runs", async () => (await import("./workspaceActionsMocks")).runsBackendMock());
vi.mock("../../utils/backend-actions", async (importOriginal) =>
  (await import("./workspaceActionsMocks")).actionsBackendMock(await importOriginal<typeof import("../../utils/backend-actions")>()),
);
vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceActionsMocks")).shellBackendMock(await importOriginal<typeof import("../../utils/backend")>()),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/focusVisible", async (importOriginal) => {
  const { focusState } = await import("./workspaceShellMocks");
  return { ...(await importOriginal<typeof import("../../utils/focusVisible")>()), focusIsVisible: () => focusState.visible };
});
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { container, key, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { escape, openPickerFromLauncher, palette, paletteKey, picker, warmPalette } from "./workspaceActionsHarness";
import { resetActionsFake } from "./workspaceActionsMocks";
import { __resetRunsForTests } from "../useRuns";

useShellHarness();
beforeEach(() => {
  resetActionsFake();
  __resetRunsForTests();
  sessionStorage.clear();
});

describe("WorkspaceShell: Actions, the picker chunk still loading", () => {
  it("control: with nothing open, Cmd/Ctrl+K opens the palette", async () => {
    await mountShell();
    key(paletteKey());
    await vi.waitFor(() => expect(palette()).not.toBeNull(), { timeout: 5000 });
  });

  it("with the picker's state set and its chunk pending, Cmd/Ctrl+K opens no palette", async () => {
    await mountShell();
    // The palette's own chunk is loaded first: its absence below cannot be a slow load.
    await warmPalette();
    await openPickerFromLauncher(false);
    expect(picker()).toBeNull();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    key(paletteKey());
    await settle();
    expect(palette()).toBeNull();
  });
});
