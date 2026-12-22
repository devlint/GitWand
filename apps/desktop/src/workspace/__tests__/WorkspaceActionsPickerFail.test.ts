// @vitest-environment jsdom
/**
 * A picker chunk that fails to load clears the picker state: the keymap is free again.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../ActionPicker.vue", () => { throw new Error("chunk failed"); });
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

import { key, mountShell, useShellHarness } from "./workspaceShellHarness";
import { openPickerFromLauncher, palette, paletteKey } from "./workspaceActionsHarness";
import { resetActionsFake } from "./workspaceActionsMocks";
import { __resetRunsForTests } from "../useRuns";

useShellHarness();
beforeEach(() => {
  resetActionsFake();
  __resetRunsForTests();
  sessionStorage.clear();
});

describe("WorkspaceShell: Actions, a picker chunk that fails", () => {
  it("the state is cleared: Cmd/Ctrl+K opens the palette", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await mountShell();
    await openPickerFromLauncher(false);
    key(paletteKey());
    await vi.waitFor(() => expect(palette()).not.toBeNull(), { timeout: 5000 });
  });
});
