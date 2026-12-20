// @vitest-environment jsdom
/**
 * A dialog chunk that fails to load releases its Actions state: the keymap is free again and,
 * for the trust question, the launch is answered. Escape closes the picker only when no child
 * dialog state is held, which is how the release is observed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const fake = vi.hoisted(() => ({
  started: [] as Array<Record<string, unknown>>,
  listing: { repoRoot: "/main-root", files: [] as unknown[], truncated: false },
}));
vi.mock("../ActionTrustDialog.vue", () => { throw new Error("chunk failed"); });
vi.mock("../ActionEditDialog.vue", () => { throw new Error("chunk failed"); });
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

import { container, key, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { X } from "./workspaceShellHarness";
import { __resetRunsForTests } from "../useRuns";
import { tw } from "../../utils/workspaceStrings";

useShellHarness();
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
  await vi.waitFor(() => expect(picker()).not.toBeNull(), { timeout: 5000 });
  await settle();
}

const fakeListing = { repoRoot: "/main-root", truncated: false, files: [{ name: "fix.md", size: 20, hash: "ab".repeat(32), text: "---\nlevel: read\n---\nLook", error: null }] };

describe("WorkspaceShell: Actions, a dialog chunk that fails", () => {
  it("the trust dialog: the question is answered no, so the picker closes on Escape again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    fake.listing = fakeListing;
    await mountShell();
    await openFromLauncher();
    [...picker()!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.includes(tw("action.reviewTrust")))!.click();
    await settle();
    escape();
    await settle();
    expect(picker()).toBeNull();
  });

  it("the editor: its state is cleared, so the picker closes on Escape again", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await mountShell();
    await openFromLauncher();
    [...document.querySelectorAll<HTMLButtonElement>(".base-modal button")].find((b) => b.textContent!.includes(tw("action.newAction")))!.click();
    await settle();
    escape();
    await settle();
    expect(picker()).toBeNull();
  });
});
