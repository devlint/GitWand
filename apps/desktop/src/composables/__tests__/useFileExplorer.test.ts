// @vitest-environment jsdom
// resolveFileExplorerShortcut tests below construct `new KeyboardEvent(...)`
// directly — a DOM global not covered by the plan's document./window./
// HTMLElement/createElement/matchMedia/getComputedStyle grep, but a real DOM
// dependency nonetheless.
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@/utils/backend", () => ({
  readFile: vi.fn(async (_cwd: string, path: string) => `content of ${path}`),
  writeFile: vi.fn(async () => {}),
}));

import { readFile, writeFile } from "@/utils/backend";
import { useFileExplorer, resolveFileExplorerShortcut } from "../useFileExplorer";

describe("useFileExplorer", () => {
  const REPO_A = "/repo/a";
  const REPO_B = "/repo/b";

  beforeEach(() => {
    vi.clearAllMocks();
    // Each test starts a fresh explorer instance, but the module-level
    // Maps persist across tests (same as useTerminalSessions) — clean up
    // by disposing both repos used in these tests.
    const explorer = useFileExplorer();
    explorer.disposeRepo(REPO_A);
    explorer.disposeRepo(REPO_B);
  });

  it("hasTabs reads without creating an entry; unsavedCount counts dirty tabs of every repo", async () => {
    const explorer = useFileExplorer();
    expect(explorer.hasTabs("/repo/never")).toBe(false);
    // Reading did not create an entry (tabsFor would).
    expect(explorer.hasTabs("/repo/never")).toBe(false);
    const before = explorer.unsavedCount();
    await explorer.openTab(REPO_A, REPO_A, "a.ts", true);
    await explorer.openTab(REPO_B, REPO_B, "b.ts", true);
    expect(explorer.hasTabs(REPO_A)).toBe(true);
    expect(explorer.unsavedCount()).toBe(before);
    explorer.updateContent(REPO_A, explorer.tabsFor(REPO_A)[0].id, "edited");
    explorer.updateContent(REPO_B, explorer.tabsFor(REPO_B)[0].id, "edited");
    expect(explorer.unsavedCount()).toBe(before + 2);
    explorer.disposeRepo(REPO_A);
    expect(explorer.hasTabs(REPO_A)).toBe(false);
  });

  it("keeps separate tab lists per repo", async () => {
    const explorer = useFileExplorer();
    await explorer.openTab(REPO_A, REPO_A, "a.ts", true);
    await explorer.openTab(REPO_B, REPO_B, "b.ts", true);

    expect(explorer.tabsFor(REPO_A).map((t) => t.path)).toEqual(["a.ts"]);
    expect(explorer.tabsFor(REPO_B).map((t) => t.path)).toEqual(["b.ts"]);
  });

  it("reuses the single preview tab for non-pinned opens", async () => {
    const explorer = useFileExplorer();
    await explorer.openTab(REPO_A, REPO_A, "a.ts");
    await explorer.openTab(REPO_A, REPO_A, "b.ts");

    expect(explorer.tabsFor(REPO_A).map((t) => t.path)).toEqual(["b.ts"]);
  });

  it("pinning keeps both a preview and a pinned tab open", async () => {
    const explorer = useFileExplorer();
    await explorer.openTab(REPO_A, REPO_A, "a.ts", true);
    await explorer.openTab(REPO_A, REPO_A, "b.ts");

    expect(explorer.tabsFor(REPO_A).map((t) => t.path)).toEqual(["a.ts", "b.ts"]);
  });

  it("does not create duplicate tabs when openTab is called concurrently for the same path (simulates a real double-click's click+click+dblclick sequence)", async () => {
    const explorer = useFileExplorer();

    // Fire all three calls without awaiting between them, exactly like a
    // real double-click's overlapping click/click/dblclick events.
    const p1 = explorer.openTab(REPO_A, REPO_A, "a.ts", false);
    const p2 = explorer.openTab(REPO_A, REPO_A, "a.ts", false);
    const p3 = explorer.openTab(REPO_A, REPO_A, "a.ts", true);

    const [tab1, tab2, tab3] = await Promise.all([p1, p2, p3]);

    expect(explorer.tabsFor(REPO_A).filter((t) => t.path === "a.ts")).toHaveLength(1);
    expect(tab1.id).toBe(tab2.id);
    expect(tab2.id).toBe(tab3.id);
    expect(explorer.tabsFor(REPO_A).find((t) => t.path === "a.ts")?.pinned).toBe(true);
  });

  it("derives dirty state from content vs originalContent", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO_A, REPO_A, "a.ts", true);
    expect(explorer.isDirty(tab)).toBe(false);

    explorer.updateContent(REPO_A, tab.id, "changed");
    expect(explorer.isDirty(tab)).toBe(true);
  });

  it("saveTab writes content and clears dirty state", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO_A, REPO_A, "a.ts", true);
    explorer.updateContent(REPO_A, tab.id, "changed");

    await explorer.saveTab(REPO_A, REPO_A, tab.id);

    expect(writeFile).toHaveBeenCalledWith(REPO_A, "a.ts", "changed");
    expect(explorer.isDirty(tab)).toBe(false);
  });

  it("saveTab keeps keystrokes typed during the write dirty (the disk lacks them)", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO_A, REPO_A, "a.ts", true);
    explorer.updateContent(REPO_A, tab.id, "saved text");
    let finish!: () => void;
    vi.mocked(writeFile).mockImplementationOnce(() => new Promise<void>((r) => { finish = r; }));
    const saving = explorer.saveTab(REPO_A, REPO_A, tab.id);
    explorer.updateContent(REPO_A, tab.id, "saved text plus typed during the write");
    finish();
    await saving;
    expect(writeFile).toHaveBeenCalledWith(REPO_A, "a.ts", "saved text");
    expect(tab.originalContent).toBe("saved text");
    expect(explorer.isDirty(tab)).toBe(true);
  });

  it("marks a tab as loading until readFile resolves", async () => {
    let resolveRead!: (value: string) => void;
    (readFile as any).mockImplementationOnce(
      () => new Promise((resolve) => { resolveRead = resolve; }),
    );

    const explorer = useFileExplorer();
    const openPromise = explorer.openTab(REPO_A, REPO_A, "slow.ts", true);

    // Synchronously after calling openTab (before the read resolves), the
    // placeholder tab should already be in the array and marked loading.
    const tab = explorer.tabsFor(REPO_A).find((t) => t.path === "slow.ts")!;
    expect(tab).toBeDefined();
    expect(tab.loading).toBe(true);

    resolveRead("file contents");
    await openPromise;

    expect(tab.loading).toBe(false);
    expect(tab.content).toBe("file contents");
  });

  it("marks a tab binary when readFile rejects (non-UTF8 content)", async () => {
    (readFile as any).mockRejectedValueOnce(new Error("stream did not contain valid UTF-8"));
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO_A, REPO_A, "image.png", true);

    expect(tab.binary).toBe(true);
    expect(explorer.isDirty(tab)).toBe(false);
  });

  it("closeTab removes the tab and reassigns the active tab", async () => {
    const explorer = useFileExplorer();
    const tabA = await explorer.openTab(REPO_A, REPO_A, "a.ts", true);
    const tabB = await explorer.openTab(REPO_A, REPO_A, "b.ts", true);
    explorer.setActive(REPO_A, tabB.id);

    explorer.closeTab(REPO_A, tabB.id);

    expect(explorer.tabsFor(REPO_A).map((t) => t.path)).toEqual(["a.ts"]);
    expect(explorer.activeTabId(REPO_A)).toBe(tabA.id);
  });
});

describe("useFileExplorer.reloadTab (v3.11.2)", () => {
  const REPO = "/repo/reload";

  beforeEach(() => {
    vi.clearAllMocks();
    useFileExplorer().disposeRepo(REPO);
  });

  it("re-reads a clean tab from disk", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO, REPO, "a.ts", true);
    vi.mocked(readFile).mockResolvedValueOnce("changed on disk");
    expect(await explorer.reloadTab(REPO, REPO, tab.id)).toBe(true);
    expect(tab.content).toBe("changed on disk");
    expect(explorer.isDirty(tab)).toBe(false);
  });

  it("reports no change when the disk matches the buffer", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO, REPO, "a.ts", true);
    expect(await explorer.reloadTab(REPO, REPO, tab.id)).toBe(false);
    expect(tab.content).toBe("content of a.ts");
  });

  it("never touches a dirty tab", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO, REPO, "a.ts", true);
    explorer.updateContent(REPO, tab.id, "my edit");
    vi.mocked(readFile).mockClear();
    expect(await explorer.reloadTab(REPO, REPO, tab.id)).toBe(false);
    expect(readFile).not.toHaveBeenCalled();
    expect(tab.content).toBe("my edit");
  });

  it("hands the declined read's content to onDirty when the user typed during it", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO, REPO, "a.ts", true);
    let land!: (v: string) => void;
    vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => { land = r; }));
    const seen: string[] = [];
    const pending = explorer.reloadTab(REPO, REPO, tab.id, { onDirty: (disk) => seen.push(disk) });
    explorer.updateContent(REPO, tab.id, "typed meanwhile");
    land("agent wrote this");
    expect(await pending).toBe(false);
    expect(seen).toEqual(["agent wrote this"]);
    expect(tab.content).toBe("typed meanwhile");
  });

  it("drops a read that lands after the user typed", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO, REPO, "a.ts", true);
    let land!: (v: string) => void;
    vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => { land = r; }));
    const pending = explorer.reloadTab(REPO, REPO, tab.id);
    explorer.updateContent(REPO, tab.id, "typed meanwhile");
    land("disk");
    expect(await pending).toBe(false);
    expect(tab.content).toBe("typed meanwhile");
    expect(tab.originalContent).toBe("content of a.ts");
  });

  it("leaves a binary tab alone unless asked to retry it, then turns it into text", async () => {
    const explorer = useFileExplorer();
    vi.mocked(readFile).mockRejectedValueOnce(new Error("no such file"));
    const tab = await explorer.openTab(REPO, REPO, "gone.ts", true);
    expect(tab.binary).toBe(true);
    vi.mocked(readFile).mockClear();
    expect(await explorer.reloadTab(REPO, REPO, tab.id)).toBe(false);
    expect(readFile).not.toHaveBeenCalled();
    // Still unreadable: it stays binary.
    vi.mocked(readFile).mockRejectedValueOnce(new Error("not UTF-8"));
    expect(await explorer.reloadTab(REPO, REPO, tab.id, { retryBinary: true })).toBe(false);
    expect(tab.binary).toBe(true);
    // Back on disk, even empty: a text tab.
    vi.mocked(readFile).mockResolvedValueOnce("");
    expect(await explorer.reloadTab(REPO, REPO, tab.id, { retryBinary: true })).toBe(true);
    expect(tab.binary).toBe(false);
    expect(tab.content).toBe("");
    expect(explorer.isDirty(tab)).toBe(false);
  });

  it("keeps the buffer when the read fails", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO, REPO, "a.ts", true);
    vi.mocked(readFile).mockRejectedValueOnce(new Error("gone"));
    expect(await explorer.reloadTab(REPO, REPO, tab.id)).toBe(false);
    expect(tab.content).toBe("content of a.ts");
    expect(tab.binary).toBe(false);
  });

  it("ignores a read that lands after the tab was closed", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO, REPO, "a.ts", true);
    let land!: (v: string) => void;
    vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => { land = r; }));
    const pending = explorer.reloadTab(REPO, REPO, tab.id);
    explorer.closeTab(REPO, tab.id);
    land("disk");
    expect(await pending).toBe(false);
    expect(explorer.tabsFor(REPO)).toEqual([]);
  });

  it("ignores a read that lands after the repo was disposed", async () => {
    const explorer = useFileExplorer();
    const tab = await explorer.openTab(REPO, REPO, "a.ts", true);
    let land!: (v: string) => void;
    vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => { land = r; }));
    const pending = explorer.reloadTab(REPO, REPO, tab.id);
    explorer.disposeRepo(REPO);
    land("disk");
    expect(await pending).toBe(false);
    expect(tab.content).toBe("content of a.ts");
  });
});

describe("resolveFileExplorerShortcut", () => {
  it("returns null when not focused", () => {
    const e = new KeyboardEvent("keydown", { key: "s", metaKey: true });
    expect(resolveFileExplorerShortcut(e, false)).toBeNull();
  });

  it("maps cmd+s to save", () => {
    const e = new KeyboardEvent("keydown", { key: "s", metaKey: true });
    expect(resolveFileExplorerShortcut(e, true)).toBe("save");
  });

  it("maps cmd+w to close", () => {
    const e = new KeyboardEvent("keydown", { key: "w", metaKey: true });
    expect(resolveFileExplorerShortcut(e, true)).toBe("close");
  });

  it("maps cmd+1..9 to switch", () => {
    const e = new KeyboardEvent("keydown", { key: "3", metaKey: true });
    expect(resolveFileExplorerShortcut(e, true)).toEqual({ switch: 2 });
  });
});
