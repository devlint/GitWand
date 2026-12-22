// @vitest-environment jsdom
/**
 * A dialog chunk that fails to load releases its Actions state: for the trust question the launch is
 * answered, for the editor its state is cleared. Escape closes the picker only when no child dialog
 * state is held, which is how the release is observed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../ActionTrustDialog.vue", () => { throw new Error("chunk failed"); });
vi.mock("../ActionEditDialog.vue", () => { throw new Error("chunk failed"); });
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

import { mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { escape, openPickerFromLauncher, picker } from "./workspaceActionsHarness";
import { actionsFake, resetActionsFake } from "./workspaceActionsMocks";
import { __resetRunsForTests } from "../useRuns";
import { tw } from "../../utils/workspaceStrings";

useShellHarness();
beforeEach(() => {
  resetActionsFake();
  __resetRunsForTests();
  sessionStorage.clear();
});

const listing = { repoRoot: "/main-root", truncated: false, files: [{ name: "fix.md", size: 20, hash: "ab".repeat(32), text: "---\nlevel: read\n---\nLook", error: null }] };
const quiet = () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
};

describe("WorkspaceShell: Actions, a dialog chunk that fails", () => {
  it("the trust dialog: the question is answered no, so the picker closes on Escape again", async () => {
    quiet();
    actionsFake.listing = listing;
    await mountShell();
    await openPickerFromLauncher();
    [...picker()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.includes(tw("action.reviewTrust")))!.click();
    await settle();
    escape();
    await settle();
    expect(picker()).toBeNull();
  });

  it("the editor: its state is cleared, so the picker closes on Escape again", async () => {
    quiet();
    await mountShell();
    await openPickerFromLauncher();
    [...document.querySelectorAll<HTMLButtonElement>(".base-modal button")].find((b) => b.textContent!.includes(tw("action.newAction")))!.click();
    await settle();
    escape();
    await settle();
    expect(picker()).toBeNull();
  });
});
