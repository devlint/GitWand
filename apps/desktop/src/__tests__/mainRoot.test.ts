// @vitest-environment jsdom
/**
 * main.ts picks the root: the workspace (lazy chunk) only when the preview
 * setting is the boolean true, and the classic App when that chunk fails to
 * load — never a blank window. bootstrap, App and the shell are stubs: what
 * is under test is which root main.ts hands to createGitWandApp.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  created: [] as unknown[],
  mount: vi.fn(),
  shellFails: false,
  /** Mount calls already made at each restore call. */
  restoreCalls: [] as number[],
}));

vi.mock("../bootstrap", () => ({
  createGitWandApp: vi.fn((root: unknown) => {
    h.created.push(root);
    return { mount: h.mount };
  }),
}));
vi.mock("../App.vue", () => ({ default: { name: "ClassicAppStub" } }));
// The real restore is fire-and-forget: its dynamic import of terminalRestore
// outlived the test and, after the next run's vi.resetModules, raced that
// run's import of main.ts for a fresh terminalOutput — main.ts could get the
// module still evaluating ("Cannot access 'restoring' before
// initialization"). Not under test here, and it would call an unmocked
// backend: stubbed, only its call is checked.
vi.mock("../composables/terminalOutput", () => ({
  restoreTerminalSessions: vi.fn(() => {
    h.restoreCalls.push(h.mount.mock.calls.length);
    return Promise.resolve();
  }),
}));

async function runMain() {
  vi.resetModules();
  // Registered per run: a factory that once succeeded would otherwise be reused.
  vi.doMock("../workspace/WorkspaceShell.vue", () => {
    if (h.shellFails) throw new Error("Failed to fetch dynamically imported module");
    return { default: { name: "WorkspaceShellStub" } };
  });
  await import("../main");
  await vi.waitFor(() => expect(h.mount).toHaveBeenCalledWith("#app"));
  const App = (await import("../App.vue")).default;
  return { App, root: h.created[0] as { name: string } };
}

describe("main.ts root", () => {
  beforeEach(() => {
    h.created.length = 0;
    h.mount.mockClear();
    h.shellFails = false;
    h.restoreCalls.length = 0;
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it("mounts the classic App when the preview is off", async () => {
    const { App, root } = await runMain();
    expect(root).toBe(App);
  });

  it("starts the terminal restore once, before the app mounts", async () => {
    await runMain();
    expect(h.restoreCalls).toEqual([0]);
  });

  it("mounts the workspace shell when the preview is on", async () => {
    localStorage.setItem("gitwand-settings", JSON.stringify({ workspacePreview: true }));
    const { root } = await runMain();
    expect(root.name).toBe("WorkspaceShellStub");
    expect(h.created).toHaveLength(1);
  });

  it("mounts the classic App when the workspace chunk fails to load", async () => {
    localStorage.setItem("gitwand-settings", JSON.stringify({ workspacePreview: true }));
    h.shellFails = true;
    const { App, root } = await runMain();
    expect(root).toBe(App);
    expect(h.created).toHaveLength(1);
    expect(console.error).toHaveBeenCalled();
  });
});
