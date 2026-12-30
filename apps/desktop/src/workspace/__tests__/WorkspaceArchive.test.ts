// @vitest-environment jsdom
/**
 * Archiving and restoring a task from the workspace sidebar, end to end in
 * the shell. Same harness as `WorkspaceNewTask.test.ts`: `utils/backend` and
 * `utils/backend-tasks` are mocked; `/r1` lists its main worktree and an
 * owned task at `X`, and the registry answers from `registry` below.
 */

import "./workspaceShellMocks"; // no dev-server request for the PR reads
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick, type App } from "vue";

vi.mock("../../utils/backend", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../utils/backend")>();
  return {
    ...real,
    isTauri: () => false,
    setGitConfig: vi.fn(async () => {}),
    repoOpenDialog: vi.fn(async () => null),
    registerBrowserFolderPicker: vi.fn(),
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    repoAdmissionCheck: vi.fn(async (paths: string[]) => paths.map((path) => ({ path, state: "admitted" }))),
    gitWorktreeList: vi.fn(),
    terminalOpen: vi.fn(),
    terminalWrite: vi.fn(async () => {}),
    terminalResize: vi.fn(async () => {}),
    terminalClose: vi.fn(async () => {}),
    watchRepoStart: vi.fn(async () => 1),
    watchRepoStop: vi.fn(async () => {}),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
    worktreeHooksTrust: vi.fn(),
    worktreeHooksTrustSet: vi.fn(async () => {}),
    worktreeRunHook: vi.fn(),
    worktreeUrl: vi.fn(async () => null),
    worktreeGuard: vi.fn(),
    worktreeRemovePrepare: vi.fn(),
    worktreeRemove: vi.fn(),
    worktreeUnlock: vi.fn(async () => {}),
    snapshotRestoreAsWorktree: vi.fn(),
  };
});
vi.mock("../../utils/backend-tasks", () => ({
  tasksSync: vi.fn(),
  taskRename: vi.fn(async () => {}),
  taskArchive: vi.fn(async () => {}),
  taskRestore: vi.fn(async () => {}),
  taskForget: vi.fn(async () => {}),
  taskDismissPr: vi.fn(async () => {}),
  worktreeAgentLock: vi.fn(async () => "unchanged"),
}));
/** The home's chunk, held until `land`: only the first import waits. */
const homeChunk = vi.hoisted(() => {
  let land!: () => void;
  const landed = new Promise<void>((r) => (land = r));
  return { land, landed };
});
vi.mock("../HomeView.vue", async (importOriginal) => {
  await homeChunk.landed;
  return importOriginal();
});
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import WorkspaceShell from "../WorkspaceShell.vue";
import { createGitWandApp } from "../../bootstrap";
import { __resetTasksForTests, useTasks } from "../useTasks";
import { useFileExplorer } from "../../composables/useFileExplorer";
import { useRepoTabs } from "../../composables/useRepoTabs";
import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { __resetOutputForTests } from "../../composables/terminalOutput";
import {
  gitWorktreeList,
  snapshotRestoreAsWorktree,
  terminalOpen,
  worktreeGuard,
  worktreeHooksTrust,
  worktreeRemove,
  worktreeRemovePrepare,
  worktreeRunHook,
  type HookTrustStatus,
  type WorktreeEntry,
} from "../../utils/backend";
import { tasksSync, taskRename, taskArchive, worktreeAgentLock, type TaskEntry } from "../../utils/backend-tasks";
import { onBeforeInterfaceSwitch } from "../../utils/interfaceSwitchAction";
import { t } from "../../composables/useI18n";
import { tw } from "../../utils/workspaceStrings";

const X = "/r1.worktrees/fix";
const RESTORED = "/r1.worktrees/fix-restored";

function entry(path: string, branch: string, isMain: boolean): WorktreeEntry {
  return {
    path,
    branch,
    head: `${branch}0123456789`,
    is_main: isMain,
    is_locked: false,
    lock_reason: null,
    is_bare: false,
    is_prunable: false,
    prunable_reason: null,
  };
}

function task(id: string, path: string, over: Partial<TaskEntry> = {}): TaskEntry {
  return {
    id,
    path,
    name: null,
    state: "active",
    createdAt: 1,
    archivedAt: null,
    removed: false,
    snapshotId: null,
    dismissedPr: null,
    ...over,
  };
}

const TRUSTED: HookTrustStatus = {
  hooks: { setup: "pnpm install", teardown: null, url: null },
  hash: "h1",
  trusted: true,
  repoRoot: "/r1",
};

let listings: Record<string, WorktreeEntry[]> = {};
let registry: TaskEntry[] = [];
let owned: string[] = [];

let frames: FrameRequestCallback[] = [];
function paint() {
  const run = frames;
  frames = [];
  for (const f of run) f(0);
}

let app: App | null = null;
let container: HTMLElement;

beforeEach(() => {
  __resetTasksForTests();
  __resetForTests();
  __resetOutputForTests();
  for (const p of [X, "/r1"]) useFileExplorer().disposeRepo(p);
  vi.clearAllMocks();
  localStorage.clear();
  listings = { "/r1": [entry("/r1", "main", true), entry(X, "task/fix", false)] };
  registry = [task("t0", "/r1"), task("t1", X, { name: "Fix" })];
  owned = [X];
  let nextSession = 100;
  vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => listings[cwd] ?? []);
  vi.mocked(tasksSync).mockImplementation(async () => ({
    tasks: registry,
    owned,
    defaultBranch: "main",
    commonDir: "/r1/.git",
    readonlyError: null,
  }));
  vi.mocked(terminalOpen).mockImplementation(async () => nextSession++);
  vi.mocked(worktreeHooksTrust).mockResolvedValue(TRUSTED);
  vi.mocked(worktreeRunHook).mockImplementation(async (_c, _p, _h, _hash, o) => {
    queueMicrotask(() => o.onExit?.(0));
    return nextSession++;
  });
  vi.mocked(worktreeGuard).mockResolvedValue({
    untouchable: false,
    reasons: [],
    owned: true,
    recorded: true,
    teardown_required: false,
    branch: "task/fix",
    lock_reason: null, ignored: { count: 0, sample: [] },
  });
  vi.mocked(worktreeRemovePrepare).mockResolvedValue({ survivors: [], snapshot: { id: "s1" } as never });
  vi.mocked(worktreeRemove).mockImplementation(async () => {
    // What Rust's `remove_worktree` does: the worktree goes, the task is archived with its snapshot.
    listings["/r1"] = [entry("/r1", "main", true)];
    registry = [
      task("t0", "/r1"),
      task("t1", X, { name: "Fix", state: "archived", archivedAt: Math.floor(Date.now() / 1000), removed: true, snapshotId: "s1" }),
    ];
    owned = [];
    return { branch_deleted: null, warnings: [] };
  });
  const repoTabs = useRepoTabs();
  for (const tab of [...repoTabs.tabs.value]) repoTabs.closeTab(tab.id);
  repoTabs.openTab("/r1");
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(320);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(48);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 8 * 64, height: 16, left: 0, top: 0, right: 8 * 64, bottom: 16, x: 0, y: 0, toJSON() {},
  } as DOMRect);
});

afterEach(() => {
  app?.unmount();
  app = null;
  container?.remove();
  document.body.innerHTML = "";
  __resetTasksForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function settle() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
  paint();
}

async function mountShell() {
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createGitWandApp(WorkspaceShell);
  app.mount(container);
  await vi.waitFor(() => expect(container.querySelector(".ws-body")).not.toBeNull(), { timeout: 5000 });
  await settle();
}

const row = (path: string) => container.querySelector<HTMLElement>(`.ws-row[data-path="${path}"]`);
const selectedPath = () => container.querySelector<HTMLElement>('.ws-row[aria-current="true"]')?.dataset.path;
const removeDialog = () =>
  document.querySelector<HTMLElement>(`[role=alertdialog][aria-label="${t("worktree.removeTitle", "fix")}"]`);

async function menuAction(path: string, action: "rename" | "archive") {
  row(path)!.parentElement!.querySelector<HTMLElement>(".ws-row__more")!.click();
  await nextTick();
  row(path)!.parentElement!.querySelector<HTMLElement>(`[data-action="${action}"]`)!.click();
  await settle();
}

describe("WorkspaceShell — archive and restore", () => {
  // First: the chunk loads once for the file.
  it("the home landing during a rename leaves the field open, its half-typed name unsaved", async () => {
    await mountShell();
    await menuAction(X, "rename");
    const input = container.querySelector<HTMLInputElement>(".ws-row__rename")!;
    input.value = "Fix the ex";
    input.dispatchEvent(new Event("input"));
    expect(document.activeElement).toBe(input);
    expect(container.querySelector(".ws-home")).toBeNull();
    homeChunk.land();
    await vi.waitFor(() => expect(container.querySelector(".ws-home")).not.toBeNull(), { timeout: 5000 });
    await settle();
    expect(taskRename).not.toHaveBeenCalled();
    expect(container.querySelector(".ws-row__rename")).toBe(input);
    expect(input.value).toBe("Fix the ex");
    expect(document.activeElement).toBe(input);
  });

  it("shows the task's name; renaming it goes to the registry", async () => {
    await mountShell();
    expect(row(X)!.querySelector(".ws-row__label")!.textContent).toBe("Fix");
    await menuAction(X, "rename");
    const input = container.querySelector<HTMLInputElement>(".ws-row__rename")!;
    input.value = "Fix the export";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    await settle();
    expect(taskRename).toHaveBeenCalledWith("/r1", "t1", "Fix the export");
  });

  it("archives an owned task through the removal dialog, then restores it from its snapshot", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await menuAction(X, "archive");
    // Our lock is lifted before the dialog's guard runs.
    expect(worktreeAgentLock).toHaveBeenCalledWith("/r1", X, false);
    await vi.waitFor(() => expect(removeDialog()).not.toBeNull(), { timeout: 5000 });
    await settle();
    expect(vi.mocked(worktreeAgentLock).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(worktreeGuard).mock.invocationCallOrder[0],
    );
    expect(worktreeGuard).toHaveBeenCalledWith("/r1", X);
    removeDialog()!.querySelector<HTMLButtonElement>(".bm-btn--danger")!.click();
    await vi.waitFor(() => expect(removeDialog()).toBeNull(), { timeout: 5000 });
    await settle();
    expect(row(X)).toBeNull();
    expect(selectedPath()).toBe("/r1");
    // No session is left under the removed task's path.
    expect(useTerminalSessions().activeTabId(X)).toBeNull();
    // Closed with `done`: no lock set again.
    expect(worktreeAgentLock).toHaveBeenCalledTimes(1);

    // The Archived section, then Restore.
    const head = container.querySelector<HTMLButtonElement>(".ws-archived__head")!;
    expect(head.textContent?.trim()).toBe(tw("archived.header", 1));
    head.click();
    await nextTick();
    vi.mocked(snapshotRestoreAsWorktree).mockImplementation(async () => {
      listings["/r1"] = [entry("/r1", "main", true), entry(RESTORED, "restore/fix", false)];
      registry = [task("t0", "/r1"), task("t2", RESTORED, { name: "Fix" })];
      owned = [RESTORED];
      return {
        path: RESTORED,
        branch: "restore/fix",
        name: "fix-restored",
        kind: "task",
        base: { base_ref: "main", commit: "abc", fetched_at: null, fallback_reason: null, fallback_detail: null },
        warnings: [],
        created_at: 0,
      };
    });
    container.querySelector<HTMLButtonElement>('[data-archived="t1"] button')!.click();
    await vi.waitFor(() => expect(selectedPath()).toBe(RESTORED), { timeout: 5000 });
    await settle();
    expect(snapshotRestoreAsWorktree).toHaveBeenCalledWith("/r1", "s1", "Fix", undefined);
    // Shown under its name, with its new branch under it.
    expect(row(RESTORED)!.querySelector(".ws-row__label")!.textContent).toBe("Fix");
    expect(row(RESTORED)!.querySelector(".ws-row__branch")!.textContent).toBe("restore/fix");
    // Set up as after a creation, in its own surface.
    await vi.waitFor(() => expect(worktreeRunHook).toHaveBeenCalled(), { timeout: 5000 });
    expect(useTerminalSessions().tabsFor(RESTORED)[0]?.type).toBe("setup");
    expect(container.querySelector(".ws-archived__head")).toBeNull();
  });

  it("any interface switch (Settings too) lifts the agent locks the workspace set", async () => {
    await mountShell();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await vi.waitFor(() => expect(worktreeAgentLock).toHaveBeenLastCalledWith("/r1", X, true), { timeout: 5000 });
    // The work the workspace registered with switchInterface, whichever caller switches.
    const calls = vi.mocked(onBeforeInterfaceSwitch).mock.calls;
    const hook = calls[calls.length - 1][0];
    await hook();
    expect(worktreeAgentLock).toHaveBeenLastCalledWith("/r1", X, false);
  });

  it("a page going away lifts the locks; one kept in the back-forward cache does not", async () => {
    await mountShell();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await vi.waitFor(() => expect(worktreeAgentLock).toHaveBeenLastCalledWith("/r1", X, true), { timeout: 5000 });
    const hide = (persisted: boolean) => window.dispatchEvent(Object.assign(new Event("pagehide"), { persisted }));
    hide(true);
    await settle();
    expect(worktreeAgentLock).toHaveBeenLastCalledWith("/r1", X, true);
    hide(false);
    await vi.waitFor(() => expect(worktreeAgentLock).toHaveBeenLastCalledWith("/r1", X, false), { timeout: 5000 });
  });

  it("cancelling the removal sets our lock again while an agent runs in the task", async () => {
    await mountShell();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await settle();
    await menuAction(X, "archive");
    await vi.waitFor(() => expect(removeDialog()).not.toBeNull(), { timeout: 5000 });
    await settle();
    removeDialog()!.querySelector<HTMLButtonElement>(".bm-btn--ghost")!.click();
    await vi.waitFor(() => expect(removeDialog()).toBeNull(), { timeout: 5000 });
    await settle();
    expect(worktreeAgentLock).toHaveBeenLastCalledWith("/r1", X, true);
    expect(worktreeRemovePrepare).not.toHaveBeenCalled();
    expect(row(X)).not.toBeNull();
  });

  describe("unsaved file tabs", () => {
    /** Unsaved tabs in the real store, which the shell reads. */
    function seedUnsaved(path: string, files: string[]) {
      const tabs = useFileExplorer().tabsFor(path);
      files.forEach((f, i) =>
        tabs.push({ id: i + 1, path: f, content: "edited", originalContent: "disk", pinned: true, binary: false, loading: false }),
      );
    }
    const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
    const press = async (cls: "bm-btn--ghost" | "bm-btn--danger") => {
      dialog()!.querySelector<HTMLElement>(`.${cls}`)!.click();
      await settle();
    };
    const closeRepoButton = () => container.querySelector<HTMLElement>(`[aria-label="${tw("closeRepoNamed", "r1")}"]`)!;

    it("archive_with_unsaved_tabs_asks_first", async () => {
      await mountShell();
      seedUnsaved(X, ["src/a.ts", "src/b.ts"]);
      await menuAction(X, "archive");
      expect(dialog()?.textContent).toContain("2 files have unsaved changes");
      // Nothing started behind the question: no lock lifted, no removal dialog.
      expect(worktreeAgentLock).not.toHaveBeenCalled();
      expect(removeDialog()).toBeNull();
      await press("bm-btn--ghost");
      expect(dialog()).toBeNull();
      expect(removeDialog()).toBeNull();
      expect(row(X)).not.toBeNull();
      expect(useFileExplorer().unsavedPaths(X)).toHaveLength(2);
      // Confirmed: on to the removal dialog.
      await menuAction(X, "archive");
      await press("bm-btn--danger");
      await vi.waitFor(() => expect(removeDialog()).not.toBeNull(), { timeout: 5000 });
    });

    it("archive confirmed, removal dialog cancelled, then removed from outside: the loss is warned about", async () => {
      await mountShell();
      seedUnsaved(X, ["src/a.ts"]);
      await menuAction(X, "archive");
      await press("bm-btn--danger");
      await vi.waitFor(() => expect(removeDialog()).not.toBeNull(), { timeout: 5000 });
      await settle();
      removeDialog()!.querySelector<HTMLButtonElement>(".bm-btn--ghost")!.click();
      await vi.waitFor(() => expect(removeDialog()).toBeNull(), { timeout: 5000 });
      await settle();
      // The confirmation no longer stands: the worktree now goes behind our back.
      listings["/r1"] = [entry("/r1", "main", true)];
      registry = [task("t0", "/r1")];
      owned = [];
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(row(X)).toBeNull(), { timeout: 5000 });
      await settle();
      expect(dialog()?.textContent).toContain("src/a.ts");
    });

    it("a linked worktree with sessions and unsaved tabs asks one question naming both, then hides it without a second warning", async () => {
      owned = [];
      await mountShell();
      await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
      seedUnsaved(X, ["src/a.ts"]);
      await menuAction(X, "archive");
      expect(dialog()?.textContent).toContain(tw("archive.closesSessions", 1));
      expect(dialog()?.textContent).toContain(tw("unsaved.one"));
      // The loss to name is the edits; the sessions are in the message line.
      expect(dialog()?.textContent).toContain(tw("archive.confirmDiscard"));
      expect(taskArchive).not.toHaveBeenCalled();
      registry = [task("t0", "/r1"), task("t1", X, { name: "Fix", state: "archived", archivedAt: 1 })];
      await press("bm-btn--danger");
      await vi.waitFor(() => expect(taskArchive).toHaveBeenCalled(), { timeout: 5000 });
      await vi.waitFor(() => expect(row(X)).toBeNull(), { timeout: 5000 });
      await settle();
      // Confirmed once: the task leaving the list does not warn again.
      expect(dialog()).toBeNull();
    });

    it("an owned archive with unsaved tabs, confirmed, then the removal completes: no second warning, tabs disposed", async () => {
      await mountShell();
      seedUnsaved(X, ["src/a.ts"]);
      await menuAction(X, "archive");
      await press("bm-btn--danger");
      await vi.waitFor(() => expect(removeDialog()).not.toBeNull(), { timeout: 5000 });
      await settle();
      removeDialog()!.querySelector<HTMLButtonElement>(".bm-btn--danger")!.click();
      await vi.waitFor(() => expect(removeDialog()).toBeNull(), { timeout: 5000 });
      await vi.waitFor(() => expect(row(X)).toBeNull(), { timeout: 5000 });
      await settle();
      expect(worktreeRemove).toHaveBeenCalled();
      expect(dialog()).toBeNull();
      expect(container.querySelector(".ws-error")).toBeNull();
      expect(useFileExplorer().hasTabs(X)).toBe(false);
    });

    it("two open repositories listing the same worktree: closing one asks nothing and keeps the tabs", async () => {
      listings["/r2"] = [entry("/r2", "main", true), entry(X, "task/fix", false)];
      useRepoTabs().openTab("/r2");
      await mountShell();
      await vi.waitFor(() => expect(container.querySelectorAll(`.ws-row[data-path="${X}"]`).length).toBeGreaterThan(0), { timeout: 5000 });
      seedUnsaved(X, ["src/a.ts"]);
      closeRepoButton().click();
      await settle();
      expect(dialog()).toBeNull();
      expect(useRepoTabs().tabs.value.map((r) => r.path)).toEqual(["/r2"]);
      expect(useFileExplorer().unsavedPaths(X)).toHaveLength(1);
    });

    it("a main task with only Files tabs, re-spelled by the listing, keeps its tabs: the real useTasks() counts them", async () => {
      await mountShell();
      seedUnsaved("/r1", ["src/m.ts"]);
      const calls = vi.mocked(gitWorktreeList).mock.calls.length;
      listings["/r1"] = [entry("/private/r1", "main", true), entry(X, "task/fix", false)];
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(vi.mocked(gitWorktreeList).mock.calls.length).toBeGreaterThan(calls), { timeout: 5000 });
      await settle();
      expect(dialog()).toBeNull();
      expect(useFileExplorer().unsavedPaths("/r1")).toHaveLength(1);
    });

    it("close_repository_with_unsaved_tabs_asks_first", async () => {
      await mountShell();
      seedUnsaved(X, ["src/a.ts"]);
      closeRepoButton().click();
      await settle();
      expect(dialog()?.textContent).toContain(tw("unsaved.one"));
      await press("bm-btn--ghost");
      expect(container.querySelector(`.ws-group[data-repo="/r1"], .ws-row[data-path="/r1"]`)).not.toBeNull();
      expect(useRepoTabs().tabs.value.map((r) => r.path)).toEqual(["/r1"]);
      expect(useFileExplorer().unsavedPaths(X)).toHaveLength(1);
      closeRepoButton().click();
      await settle();
      await press("bm-btn--danger");
      expect(useRepoTabs().tabs.value).toHaveLength(0);
      // Confirmed once: no second warning as its tasks leave.
      expect(dialog()).toBeNull();
      expect(useFileExplorer().hasTabs(X)).toBe(false);
    });
  });
});
