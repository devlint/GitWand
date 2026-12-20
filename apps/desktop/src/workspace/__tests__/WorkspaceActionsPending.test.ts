// @vitest-environment jsdom
/**
 * The keymap is held by the Actions state alone while the picker chunk has not rendered yet
 * (no role=dialog in the DOM): the loader of ActionPicker never resolves here.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => ({
  started: [] as Array<Record<string, unknown>>,
  listing: { repoRoot: "/main-root", files: [] as unknown[], truncated: false },
}));
vi.mock("../ActionPicker.vue", () => new Promise(() => {}));
vi.mock("../../utils/backend-runs", () => ({
  runAgentInfo: vi.fn(async () => ({ installed: true, supported: true, login: "subscription", platformRefused: false })),
  runStart: vi.fn(async (o: Record<string, unknown>) => {
    fake.started.push(o);
    return 800 + fake.started.length;
  }),
  runSend: vi.fn(async () => {}),
  runStop: vi.fn(async () => {}),
}));
vi.mock("../../utils/backend-actions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-actions")>()),
  runActionsList: vi.fn(async () => fake.listing),
}));

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
    worktreeHooksTrust: vi.fn(),
    worktreeRunHook: vi.fn(),
    worktreeUrl: vi.fn(async () => null),
    worktreeGuard: vi.fn(),
  }),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/focusVisible", async () => {
  const { focusState } = await import("./workspaceShellMocks");
  return { focusIsVisible: () => focusState.visible };
});
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { IS_MAC } from "../../utils/platform";
import { container, key, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { X } from "./workspaceShellHarness";
import { __resetRunsForTests } from "../useRuns";
import { tw } from "../../utils/workspaceStrings";

useShellHarness();
const paletteKey = (): KeyboardEventInit => (IS_MAC ? { key: "k", metaKey: true } : { key: "k", ctrlKey: true });
const later = () => new Promise((r) => setTimeout(r, 150));
beforeEach(() => {
  __resetRunsForTests();
  sessionStorage.clear();
});
const picker = () => document.querySelector<HTMLElement>(".ws-picker");
const palette = () => document.querySelector(".palette-input");
const escape = () => window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
async function openFromLauncher() {
  useTasks().select(X);
  await settle();
  container.querySelector<HTMLElement>('.ws-launcher [data-launch="action"]')!.click();
  await settle();
}

describe("WorkspaceShell: Actions, the picker chunk still loading", () => {
  it("control: with nothing open, Cmd/Ctrl+K opens the palette", async () => {
    await mountShell();
    key(paletteKey());
    await vi.waitFor(() => expect(palette()).not.toBeNull(), { timeout: 5000 });
  });

  it("with the picker's state set and its chunk pending, Cmd/Ctrl+K opens no palette", async () => {
    await mountShell();
    await openFromLauncher();
    expect(picker()).toBeNull();
    expect(document.querySelector("[role=dialog]")).toBeNull();
    key(paletteKey());
    await settle();
    await later();
    expect(palette()).toBeNull();
  });
});
