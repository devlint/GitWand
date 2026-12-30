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
  migrations: [] as string[][],
  /** Roots created at each start of the quit report. */
  reports: [] as number[],
  /** Loads of the quit report that fail. */
  reportFails: 0,
  /** createGitWandApp calls already made when the question was asked. */
  createdAtAsk: [] as number[],
  /** What the migration answers; the app does not wait for it. */
  migrated: Promise.resolve() as Promise<void>,
  /** The launch screen: what it does when shown, and how many times it was. */
  launch: async () => {},
  launches: 0,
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

// The question about the folders already known: its own rules are in
// useRepoAdmission.test.ts; here, what it is given, and that nothing waits for it.
vi.mock("../composables/useRepoAdmission", () => ({
  useRepoAdmission: () => ({
    migrateOnce: (paths: string[]) => {
      h.migrations.push(paths);
      h.createdAtAsk.push(h.created.length);
      return h.migrated;
    },
  }),
}));

async function startMain() {
  vi.resetModules();
  // Registered per run: a factory that once succeeded would otherwise be reused.
  vi.doMock("../workspace/WorkspaceShell.vue", () => {
    if (h.shellFails) throw new Error("Failed to fetch dynamically imported module");
    return { default: { name: "WorkspaceShellStub" } };
  });
  vi.doMock("../composables/useQuitReport", () => {
    if (h.reportFails-- > 0) throw new Error("Failed to fetch dynamically imported module");
    return { useQuitReport: () => void h.reports.push(h.created.length) };
  });
  vi.doMock("../launch/runLaunch", () => ({ runLaunch: () => (h.launches++, h.launch()) }));
  await import("../main");
}

async function runMain() {
  await startMain();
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
    h.migrations.length = 0;
    h.reports.length = 0;
    h.reportFails = 0;
    h.createdAtAsk.length = 0;
    h.migrated = Promise.resolve();
    h.launch = async () => {};
    h.launches = 0;
    localStorage.setItem("gitwand-v4-launch", "chosen");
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

  it.each([false, true])("starts the quit report once, over the interface (workspace: %s)", async (workspacePreview) => {
    localStorage.setItem("gitwand-settings", JSON.stringify({ workspacePreview }));
    await runMain();
    await vi.waitFor(() => expect(h.reports).toEqual([1]));
  });

  it("a quit report that does not load is loaded once more, then said", async () => {
    h.reportFails = 1;
    await runMain();
    await vi.waitFor(() => expect(h.reports).toEqual([1]), { timeout: 4000 });
    expect(console.error).not.toHaveBeenCalled();
    h.reports.length = h.created.length = 0;
    h.reportFails = 2;
    await runMain();
    await vi.waitFor(() => expect(console.error).toHaveBeenCalledWith(expect.stringContaining("[quit]"), expect.anything()), { timeout: 4000 });
    expect(h.reports).toEqual([]);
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

  it.each([false, true])("asks once about the known folders, tabs then history, and mounts without the answer (workspace: %s)", async (workspacePreview) => {
    localStorage.setItem("gitwand-settings", JSON.stringify({ workspacePreview }));
    localStorage.setItem("gitwand-open-tabs", JSON.stringify({ paths: ["/t1", "/t2"], activePath: "/t2" }));
    localStorage.setItem(
      "gitwand-folder-history",
      JSON.stringify([{ path: "/h1", name: "h1", lastUsed: "", pinned: false }, null]),
    );
    h.migrated = new Promise(() => {});
    await runMain();
    expect(h.migrations).toEqual([["/t1", "/t2", "/h1", undefined]]);
    // Asked first: the interface finds the question pending and waits for it.
    expect(h.createdAtAsk).toEqual([0]);
  });

  it("a new installation says so with an empty list", async () => {
    await runMain();
    expect(h.migrations).toEqual([[]]);
  });

  it("shows the launch screen first, once, and mounts what was chosen on it", async () => {
    await runMain();
    expect(h.launches).toBe(0); // answered before
    h.created.length = 0;
    h.migrations.length = 0;
    localStorage.removeItem("gitwand-v4-launch");
    let answer!: () => void;
    h.launch = () => new Promise((r) => (answer = r));
    h.mount.mockClear();
    await startMain();
    await vi.waitFor(() => expect(h.launches).toBe(1));
    // Neither an interface nor the question about the folders behind it.
    expect([h.created.length, h.migrations.length]).toEqual([0, 0]);
    localStorage.setItem("gitwand-settings", JSON.stringify({ workspacePreview: true }));
    answer();
    await vi.waitFor(() => expect(h.mount).toHaveBeenCalled());
    expect((h.created[0] as { name: string }).name).toBe("WorkspaceShellStub");
    expect(h.migrations).toHaveLength(1);
  });

  it("a launch screen that fails does not keep the app from starting", async () => {
    localStorage.removeItem("gitwand-v4-launch");
    h.launch = () => Promise.reject(new Error("no chunk"));
    const { App, root } = await runMain();
    expect(root).toBe(App);
  });
});
