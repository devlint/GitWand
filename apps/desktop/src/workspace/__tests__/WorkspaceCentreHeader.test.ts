// @vitest-environment jsdom
/** The centre header: the agent tile, the task name in mono, the halo. */

import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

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
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";

useShellHarness();

const body = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf-8");
function ruleOf(selector: string): string {
  const rule = body.match(new RegExp(`\\n${selector.replace(/\./g, "\\.")} \\{([^}]*)\\}`));
  expect(rule, `${selector} rule`).not.toBeNull();
  return rule![1];
}

const tile = () => container.querySelector(".ws-centre__agent");

describe("WorkspaceBody — centre header", () => {
  it("shows no tile without an agent tab", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    expect(container.querySelector(".ws-centre__head")).not.toBeNull();
    expect(tile()).toBeNull();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await settle();
    expect(tile()).toBeNull();
  });

  it("puts the active agent tab's icon in the tile", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "claude" });
    await settle();
    expect(tile()).not.toBeNull();
    expect(tile()!.getAttribute("aria-hidden")).toBe("true");
    expect(container.querySelector(".ws-centre__agent svg")).not.toBeNull();
  });

  it("keeps the task's agent in the tile when a shell tab is active", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    const active = sessions.tabsFor(X).find((t) => t.id === sessions.activeTabId(X));
    expect(active?.type).toBe("shell");
    expect(tile()).not.toBeNull();
  });

  it("follows the active tab, not the summary's first agent", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await sessions.openTab(X, X, () => {}, { type: "codex" });
    await settle();
    const active = sessions.tabsFor(X).find((t) => t.id === sessions.activeTabId(X));
    expect(active?.type).toBe("codex");
    // Codex's mark carries a gradient; Claude's (the summary's first agent) does not.
    expect(container.querySelector(".ws-centre__agent linearGradient")).not.toBeNull();
    sessions.setActive(X, sessions.tabsFor(X)[0].id);
    await settle();
    expect(container.querySelector(".ws-centre__agent linearGradient")).toBeNull();
    expect(container.querySelector(".ws-centre__agent svg")).not.toBeNull();
  });

  it("sets the task name in mono, 19px bold", () => {
    const r = ruleOf(".ws-centre__branch");
    expect(r).toMatch(/font-family:\s*var\(--font-mono\);/);
    expect(r).toMatch(/font-size:\s*19px;/);
    expect(r).toMatch(/font-weight:\s*700;/);
  });

  it("paints the halo and drops the divider", () => {
    const r = ruleOf(".ws-centre__head");
    expect(r).toMatch(/radial-gradient\([^;]*var\(--ws-halo-header\)/);
    for (const m of r.matchAll(/border-bottom:\s*([^;]*);/g)) expect(m[1].trim()).toBe("none");
  });

  it("sizes the tile 26px with the small radius", () => {
    const r = ruleOf(".ws-centre__agent");
    expect(r).toMatch(/width:\s*26px;/);
    expect(r).toMatch(/height:\s*26px;/);
    expect(r).toMatch(/border-radius:\s*var\(--ws-radius-sm\);/);
  });
});
