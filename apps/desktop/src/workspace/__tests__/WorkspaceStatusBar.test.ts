// @vitest-environment jsdom
/** The status bar under the terminal: a direct child of .ws-surfaces, following the active tab. */

import { describe, it, expect, vi } from "vitest";

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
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
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { X, container, mountShell, settle, useShellHarness } from "./workspaceShellHarness";
import { terminalStop } from "../../utils/backend-agent";
import { handleHookEvent } from "../../composables/useAgentStatus";
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";

useShellHarness();

const bar = () => container.querySelector(".ws-statusbar");
const surfaces = () => container.querySelector<HTMLElement>(".ws-surfaces")!;
/** The agent chip: the bar itself now also carries the branch's freshness, even under a shell tab. */
const agentChip = () => container.querySelector(".ws-statusbar__agent");

async function selectX() {
  await mountShell();
  useTasks().select(X);
  await settle();
}

describe("WorkspaceBody — status bar", () => {
  it("a shell tab alone has no agent chip; the bar stays for the branch's freshness", async () => {
    await selectX();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await settle();
    expect(agentChip()).toBeNull();
    expect(bar()!.querySelector(".ws-statusbar__remote")).not.toBeNull();
    expect(surfaces().classList.contains("ws-surfaces--bar")).toBe(true);
  });

  it("a claude tab gets one, under the terminal", async () => {
    await selectX();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "claude" });
    await settle();
    expect(bar()).not.toBeNull();
    expect(surfaces().lastElementChild).toBe(bar());
    expect(surfaces().classList.contains("ws-surfaces--bar")).toBe(true);
    expect(bar()!.textContent).toContain("Claude Code");
  });

  it("the bar follows the active tab", async () => {
    await selectX();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    expect(agentChip()).toBeNull();
    sessions.setActive(X, sessions.tabsFor(X)[0].id);
    await settle();
    expect(agentChip()).not.toBeNull();
  });

  it("two agent tabs: switching swaps name and status", async () => {
    await selectX();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await sessions.openTab(X, X, () => {}, { type: "codex" });
    const [claude, codex] = sessions.tabsFor(X);
    claude.status = "working";
    codex.alive = false;
    codex.status = "exited";
    await settle();
    expect(sessions.activeTabId(X)).toBe(codex.id);
    expect(bar()!.textContent).toContain("Codex");
    expect(bar()!.textContent).toContain("Exited");
    sessions.setActive(X, claude.id);
    await settle();
    expect(bar()!.textContent).toContain("Claude Code");
    expect(bar()!.textContent).toContain("Working");
    expect(bar()!.textContent).not.toContain("Codex");
  });

  it("another task's tabs never show in the bar", async () => {
    await selectX();
    const sessions = useTerminalSessions();
    await sessions.openTab("/r1", "/r1", () => {}, { type: "claude" });
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    expect(agentChip()).toBeNull();
  });

  it("Stop asks, then ends the active tab's session; the bar then says who stopped it", async () => {
    await selectX();
    const tab = await useTerminalSessions().openTab(X, X, () => {}, { type: "claude" });
    handleHookEvent({ sessionId: tab.sessionId, event: "Stop", model: "claude-opus-4-8", agentSessionId: "0b1f2c3d-4e5f" });
    await settle();
    expect(bar()!.querySelector(".ws-statusbar__model")!.textContent).toContain("claude-opus-4-8");
    bar()!.querySelector<HTMLElement>(".ws-statusbar__stop")!.click();
    await settle();
    expect(terminalStop).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain("claude --resume 0b1f2c3d-4e5f");
    document.querySelector<HTMLElement>(".bm-btn--danger")!.click();
    await settle();
    expect(terminalStop).toHaveBeenCalledWith(tab.sessionId);
    tab.alive = false;
    tab.status = "exited";
    await settle();
    expect(bar()!.textContent).toContain("Stopped by you");
    expect(bar()!.querySelector(".ws-statusbar__stop")).toBeNull();
    expect(bar()!.querySelector(".ws-statusbar__model")).toBeNull();
  });
});
