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
}));

vi.mock("../bootstrap", () => ({
  createGitWandApp: vi.fn((root: unknown) => {
    h.created.push(root);
    return { mount: h.mount };
  }),
}));
vi.mock("../App.vue", () => ({ default: { name: "ClassicAppStub" } }));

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
