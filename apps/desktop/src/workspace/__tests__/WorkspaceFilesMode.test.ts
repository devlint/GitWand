// @vitest-environment jsdom
/**
 * The mode bar, the mode shortcuts, Cmd+W routing, the watcher and the
 * permission cards in Files mode, end to end in the shell. Same harness as
 * `WorkspaceArchive.test.ts`. `FilesMode.vue` is a stand-in (FilesMode.test.ts
 * holds the real one): it counts mounts and keeps a number of "file tabs" per
 * task, and, like the real one, forwards a Cmd+W keydown inside it to its
 * editor area (so a double close shows).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick, type App } from "vue";

const fakeFiles = vi.hoisted(() => ({ mounts: [] as string[], tabs: {} as Record<string, number>, closed: [] as string[] }));
const menu = vi.hoisted(() => ({ actions: null as null | { closeTab(): void } }));
let permEmit: ((e: unknown) => void) | null = null;

vi.mock("../../utils/backend", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../utils/backend")>();
  return {
    ...real,
    isTauri: () => false,
    setGitConfig: vi.fn(async () => {}),
    pickFolder: vi.fn(async () => null),
    registerBrowserFolderPicker: vi.fn(),
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    gitWorktreeList: vi.fn(),
    terminalOpen: vi.fn(),
    terminalWrite: vi.fn(async () => {}),
    terminalResize: vi.fn(async () => {}),
    terminalClose: vi.fn(async () => {}),
    watchRepoStart: vi.fn(async () => 1),
    watchRepoStop: vi.fn(async () => {}),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => {}),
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
vi.mock("../FilesMode.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { taskPath: { type: String, required: true }, shown: Boolean, watcher: { type: Object, default: null } },
      setup(props, { expose }) {
        fakeFiles.mounts.push(props.taskPath);
        expose({
          closeActiveTab(): boolean {
            if ((fakeFiles.tabs[props.taskPath] ?? 0) === 0) return false;
            fakeFiles.tabs[props.taskPath]--;
            fakeFiles.closed.push(props.taskPath);
            return true;
          },
          dirtyCount: () => 0,
        });
        return () =>
          h("div", {
            class: "fm-stub",
            "data-scope": props.taskPath,
            "data-shown": String(props.shown),
            // As FilesMode's `@keydown` -> `editor.onKeyDown`: Cmd/Ctrl+W closes the active tab.
            onKeydown: (e: KeyboardEvent) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "w" && (fakeFiles.tabs[props.taskPath] ?? 0) > 0) {
                fakeFiles.tabs[props.taskPath]--;
                fakeFiles.closed.push(props.taskPath);
              }
            },
          }, [h("input", { class: "fm-stub__input" })]);
      },
    }),
  };
});
vi.mock("../workspaceMenu", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../workspaceMenu")>()),
  useWorkspaceMenu: (actions: { closeTab(): void }) => {
    menu.actions = actions;
  },
}));
vi.mock("../../utils/backend-agent", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-agent")>()),
  agentPermissionsAttach: vi.fn(async () => {}),
  agentPermissionsDetach: vi.fn(async () => {}),
  agentPermissionsDetachOnUnload: vi.fn(() => true),
  agentPermissionsPending: vi.fn(async () => []),
  onAgentPermission: vi.fn(async (cb: (e: unknown) => void) => {
    permEmit = cb;
    return () => {};
  }),
}));
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import WorkspaceShell from "../WorkspaceShell.vue";
import { createGitWandApp } from "../../bootstrap";
import { __resetTasksForTests, useTasks } from "../useTasks";
import { useRepoTabs } from "../../composables/useRepoTabs";
import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { __resetOutputForTests } from "../../composables/terminalOutput";
import {
  gitWorktreeList,
  snapshotRestoreAsWorktree,
  terminalOpen,
  watchRepoStart,
  worktreeGuard,
  worktreeHooksTrust,
  worktreeRemove,
  worktreeRemovePrepare,
  worktreeRunHook,
  type HookTrustStatus,
  type WorktreeEntry,
} from "../../utils/backend";
import { tasksSync, type TaskEntry } from "../../utils/backend-tasks";
import { __resetTaskModesForTests } from "../useTaskMode";
import { IS_MAC } from "../../utils/platform";
import { tw } from "../../utils/workspaceStrings";

const X = "/r1.worktrees/fix";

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
  __resetTaskModesForTests();
  fakeFiles.mounts = [];
  fakeFiles.tabs = {};
  fakeFiles.closed = [];
  menu.actions = null;
  permEmit = null;
  __resetForTests();
  __resetOutputForTests();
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
    lock_reason: null,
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


const selectedMode = () =>
  radio("files").getAttribute("aria-checked") === "true" ? "files" : "session";

const row = (path: string) => container.querySelector<HTMLElement>(`.ws-row[data-path="${path}"]`);
const radio = (mode: "session" | "files") => container.querySelector<HTMLButtonElement>(`.ws-mode[data-mode="${mode}"]`)!;
const stubs = () => [...container.querySelectorAll<HTMLElement>(".fm-stub")];
const stubShown = (path: string) => container.querySelector<HTMLElement>(`.fm-stub[data-scope="${path}"]`)?.dataset.shown;

async function choose(mode: "session" | "files") {
  radio(mode).click();
  await settle();
}
function key(init: KeyboardEventInit, target: Element = document.body) {
  const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}
const closeKey = (): KeyboardEventInit => ({ key: "w", metaKey: true, ctrlKey: true });
const modeChord = (digit: 1 | 2): KeyboardEventInit =>
  IS_MAC
    ? { key: String(digit), code: `Digit${digit}`, ctrlKey: true, metaKey: true }
    : { key: String(digit), code: `Digit${digit}`, ctrlKey: true, altKey: true };

describe("WorkspaceShell — Session | Files modes", () => {
  it("shows a Session | Files radio group, Session checked", async () => {
    await mountShell();
    const group = container.querySelector(".ws-modes")!;
    expect(group.getAttribute("role")).toBe("radiogroup");
    expect(radio("session").getAttribute("aria-checked")).toBe("true");
    expect(radio("files").getAttribute("aria-checked")).toBe("false");
    expect(radio("files").textContent).toBe(tw("modeFiles"));
  });

  it("new_task_opens_in_session", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    expect(radio("session").getAttribute("aria-checked")).toBe("true");
    // Nothing of Files mode is loaded until a task first shows it.
    expect(fakeFiles.mounts).toEqual([]);
    expect(stubs()).toHaveLength(0);
  });

  it("mode_is_remembered_per_task", async () => {
    await mountShell();
    await choose("files");
    expect(selectedMode()).toBe("files");
    useTasks().select(X);
    await settle();
    expect(selectedMode()).toBe("session");
    await choose("files");
    useTasks().select("/r1");
    await settle();
    expect(selectedMode()).toBe("files");
    useTasks().select(X);
    await settle();
    expect(selectedMode()).toBe("files");
    // Back to Session for X only.
    await choose("session");
    useTasks().select("/r1");
    await settle();
    expect(selectedMode()).toBe("files");
  });

  it("mounts one FilesMode per task, once, on first use, and keeps it", async () => {
    await mountShell();
    await choose("files");
    expect(fakeFiles.mounts).toEqual(["/r1"]);
    expect(stubShown("/r1")).toBe("true");
    await choose("session");
    expect(stubShown("/r1")).toBe("false");
    await choose("files");
    expect(fakeFiles.mounts).toEqual(["/r1"]);
  });

  it("switching_tasks_keeps_each_tasks_file_tabs", async () => {
    await mountShell();
    await choose("files");
    useTasks().select(X);
    await settle();
    await choose("files");
    expect(fakeFiles.mounts.sort()).toEqual(["/r1", X].sort());
    expect(stubShown("/r1")).toBe("false");
    expect(stubShown(X)).toBe("true");
    useTasks().select("/r1");
    await settle();
    // Both stay mounted (the same instances: one mount each), one shown.
    expect(fakeFiles.mounts).toHaveLength(2);
    expect(stubShown("/r1")).toBe("true");
    expect(stubShown(X)).toBe("false");
  });

  it("terminals_stay_mounted_in_files_mode", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await settle();
    const surface = container.querySelector(`.ws-surface[data-scope="${X}"]`);
    expect(surface).not.toBeNull();
    await choose("files");
    // The same element, still in the document, hidden with its parent.
    expect(container.querySelector(`.ws-surface[data-scope="${X}"]`)).toBe(surface);
    expect((surface!.parentElement as HTMLElement).style.display).toBe("none");
    await choose("session");
    expect(container.querySelector(`.ws-surface[data-scope="${X}"]`)).toBe(surface);
    expect((surface!.parentElement as HTMLElement).style.display).not.toBe("none");
  });

  it("the keyboard chord switches mode; arrow keys move between the radios", async () => {
    await mountShell();
    key(modeChord(2));
    await settle();
    expect(selectedMode()).toBe("files");
    key(modeChord(1));
    await settle();
    expect(selectedMode()).toBe("session");
    radio("session").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    await settle();
    expect(selectedMode()).toBe("files");
  });

  it("cmd_w_closes_file_tab_in_files_mode (window listener: one press, one tab)", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await choose("files");
    fakeFiles.tabs[X] = 3;
    const before = useTerminalSessions().tabsFor(X).length;
    key(closeKey(), container.querySelector(`.fm-stub[data-scope="${X}"] input`)!);
    await settle();
    expect(fakeFiles.closed).toEqual([X]);
    expect(fakeFiles.tabs[X]).toBe(2);
    expect(useTerminalSessions().tabsFor(X)).toHaveLength(before);
  });

  it("cmd_w_closes_file_tab_in_files_mode (menu Close tab; the key echo within the dedupe window is absorbed)", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await choose("files");
    fakeFiles.tabs[X] = 3;
    const before = useTerminalSessions().tabsFor(X).length;
    menu.actions!.closeTab();
    expect(fakeFiles.tabs[X]).toBe(2);
    // One press that reaches the key listener and the menu: one tab.
    key(closeKey());
    menu.actions!.closeTab();
    expect(fakeFiles.tabs[X]).toBe(1);
    expect(useTerminalSessions().tabsFor(X)).toHaveLength(before);
  });

  it("cmd_w_with_no_file_tab_does_nothing_in_files_mode", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await choose("files");
    // A stale "a terminal has focus" must not send Cmd+W to the hidden terminal.
    useTerminalSessions().terminalFocused.value = true;
    const before = useTerminalSessions().tabsFor(X).length;
    const ev = key(closeKey());
    menu.actions!.closeTab();
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    expect(fakeFiles.closed).toEqual([]);
    expect(useTerminalSessions().tabsFor(X)).toHaveLength(before);
  });

  it("Cmd+W in Session mode still closes the focused terminal's tab, not a file tab", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await settle();
    fakeFiles.tabs[X] = 2;
    useTerminalSessions().terminalFocused.value = true;
    key(closeKey());
    await settle();
    expect(useTerminalSessions().tabsFor(X)).toHaveLength(0);
    expect(fakeFiles.closed).toEqual([]);
    // Unfocused: nothing.
    useTerminalSessions().terminalFocused.value = false;
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    menu.actions!.closeTab();
    expect(useTerminalSessions().tabsFor(X)).toHaveLength(1);
  });

  it("permission_cards_show_in_files_mode_for_any_tab_of_the_task", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    const [asker, active] = sessions.tabsFor(X);
    expect(sessions.activeTabId(X)).toBe(active.id);
    await vi.waitFor(() => expect(permEmit).not.toBeNull(), { timeout: 5000 });
    permEmit!({
      kind: "added",
      request: {
        requestId: "a".repeat(32),
        sessionId: asker.sessionId,
        toolName: "Bash",
        summary: { text: "rm -rf build", detail: null, lineCount: null, truncated: false },
        receivedAt: 1,
      },
    });
    await settle();
    // Session mode: the card is above the tab that asked, which is not the one on screen.
    expect(container.querySelectorAll(".ws-perm")).toHaveLength(0);
    await choose("files");
    expect(container.querySelectorAll(".ws-perm")).toHaveLength(1);
    // Another task's request does not show here.
    useTasks().select("/r1");
    await settle();
    await choose("files");
    expect(container.querySelectorAll(".ws-perm")).toHaveLength(0);
  });

  it("watcher_follows_task_path_in_files_mode_and_head_refresh_still_runs", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const starts = () => vi.mocked(watchRepoStart).mock.calls.map((c) => c[0]);
    const last = <T,>(a: T[]) => a[a.length - 1];
    await vi.waitFor(() => expect(last(starts())).toBe("/r1"), { timeout: 5000 });
    await choose("files");
    await vi.waitFor(() => expect(last(starts())).toBe(X), { timeout: 5000 });
    // The head event of the watch now on the task's folder still refreshes the task list.
    const dispatch = last(vi.mocked(watchRepoStart).mock.calls)[1] as (ev: unknown) => void;
    vi.mocked(gitWorktreeList).mockClear();
    dispatch({ kinds: ["head"], paths: [], truncated: false });
    await vi.waitFor(() => expect(gitWorktreeList).toHaveBeenCalledWith("/r1"), { timeout: 5000 });
    await choose("session");
    await vi.waitFor(() => expect(last(starts())).toBe("/r1"), { timeout: 5000 });
  });

  it("hands one shared watcher to every FilesMode", async () => {
    await mountShell();
    await choose("files");
    useTasks().select(X);
    await settle();
    await choose("files");
    expect(fakeFiles.mounts).toHaveLength(2);
  });
});
