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

const fakeFiles = vi.hoisted(() => ({
  mounts: [] as string[],
  tabs: {} as Record<string, number>,
  /** Whether the active file tab of a task has unsaved edits. */
  dirty: {} as Record<string, boolean>,
  closed: [] as string[],
  /** The `watcher` prop of every mounted FilesMode. */
  watchers: [] as unknown[],
  catchUps: [] as string[],
  /** Whether the stub disposes its tabs on unmount, as the real one; off to pin the shell's own dispose. */
  disposeOnUnmount: true,
}));
const focusState = vi.hoisted(() => ({ visible: true }));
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
    clipboardWriteText: vi.fn(async () => true),
    openInEditor: vi.fn(async () => {}),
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
  const { defineComponent, h, ref, watch, onBeforeUnmount } = await import("vue");
  const { useFileExplorer } = await import("../../composables/useFileExplorer");
  return {
    __esModule: true,
    default: defineComponent({
      props: { taskPath: { type: String, required: true }, shown: Boolean, watcher: { type: Object, default: null }, agentWorking: Boolean },
      emits: ["request-close-tab", "open-in-editor"],
      setup(props, { expose, emit }) {
        // As the real one: a task that leaves lets go of its file tabs.
        onBeforeUnmount(() => {
          if (fakeFiles.disposeOnUnmount) useFileExplorer().disposeRepo(props.taskPath);
        });
        // As the real one: a Files mode hidden gives up the focus held inside it.
        const root = ref<HTMLElement | null>(null);
        watch(
          () => props.shown,
          (shown) => {
            const el = document.activeElement as HTMLElement | null;
            if (!shown && el && root.value?.contains(el)) el.blur();
          },
        );
        fakeFiles.mounts.push(props.taskPath);
        fakeFiles.watchers.push(props.watcher);
        // As the real one: a dirty tab asks the host, a clean one closes.
        function closeActive(): boolean {
          if ((fakeFiles.tabs[props.taskPath] ?? 0) === 0) return false;
          if (fakeFiles.dirty[props.taskPath]) emit("request-close-tab", 1);
          else {
            fakeFiles.tabs[props.taskPath]--;
            fakeFiles.closed.push(props.taskPath);
          }
          return true;
        }
        expose({
          closeActiveTab: closeActive,
          forceCloseTab(): void {
            fakeFiles.tabs[props.taskPath]--;
            fakeFiles.dirty[props.taskPath] = false;
            fakeFiles.closed.push(props.taskPath);
          },
          tabPath: () => "src/main.ts",
          catchUp: () => fakeFiles.catchUps.push(props.taskPath),
          dirtyCount: () => (fakeFiles.dirty[props.taskPath] ? 1 : 0),
        });
        return () =>
          h("div", {
            ref: root,
            class: "fm fm-stub",
            "data-scope": props.taskPath,
            "data-shown": String(props.shown),
            "data-agent-working": String(props.agentWorking),
            // As FilesMode's `@keydown` -> `editor.onKeyDown`: Cmd/Ctrl+W closes the active tab.
            onKeydown: (e: KeyboardEvent) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "w") closeActive();
            },
          }, [
            h("input", { class: "fm-stub__input" }),
            h("button", { class: "fm-stub__open", onClick: () => emit("open-in-editor", "src/main.ts") }),
          ]);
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
  claudeHooksStatus: vi.fn(async () => ({ state: "absent", path: "/h/settings.json", planned: {} })),
  agentPermissionsAttach: vi.fn(async () => {}),
  agentPermissionsDetach: vi.fn(async () => {}),
  agentPermissionsDetachOnUnload: vi.fn(() => true),
  agentPermissionsPending: vi.fn(async () => []),
  onAgentPermission: vi.fn(async (cb: (e: unknown) => void) => {
    permEmit = cb;
    return () => {};
  }),
}));
vi.mock("../../utils/focusVisible", () => ({ focusIsVisible: () => focusState.visible }));
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import WorkspaceShell from "../WorkspaceShell.vue";
import { createGitWandApp } from "../../bootstrap";
import { __resetTasksForTests, useTasks } from "../useTasks";
import { useRepoTabs } from "../../composables/useRepoTabs";
import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { __resetOutputForTests } from "../../composables/terminalOutput";
import { useFileExplorer } from "../../composables/useFileExplorer";
import {
  clipboardWriteText,
  gitWorktreeList,
  openInEditor,
  snapshotRestoreAsWorktree,
  terminalOpen,
  watchRepoStart,
  watchRepoStop,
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
import { useSettings } from "../../composables/useSettings";
import { tw } from "../../utils/workspaceStrings";
import { switchInterface } from "../../utils/interfaceSwitchAction";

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
  fakeFiles.dirty = {};
  fakeFiles.watchers = [];
  fakeFiles.disposeOnUnmount = true;
  fakeFiles.catchUps = [];
  focusState.visible = true;
  menu.actions = null;
  permEmit = null;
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
  useSettings().settings.value.liveRepoWatcher = true;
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
    : { key: String(digit), code: `Digit${digit}`, ctrlKey: true, shiftKey: true };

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

  it("tells_files_mode_when_any_live_tab_of_the_task_is_working", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    await choose("files");
    const stub = () => container.querySelector<HTMLElement>(`.fm-stub[data-scope="${X}"]`)!;
    expect(stub().dataset.agentWorking).toBe("false");
    // A working tab behind a blocked one still counts (not the summary's most urgent status).
    const [first, second] = sessions.tabsFor(X);
    first.status = "blocked";
    second.status = "working";
    await settle();
    expect(stub().dataset.agentWorking).toBe("true");
    // A tab whose process ended is not working, whatever its last status.
    second.alive = false;
    await settle();
    expect(stub().dataset.agentWorking).toBe("false");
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

  it("hands the shell's one watcher to every FilesMode", async () => {
    await mountShell();
    await choose("files");
    useTasks().select(X);
    await settle();
    await choose("files");
    expect(fakeFiles.mounts).toHaveLength(2);
    const [first, second] = fakeFiles.watchers as Array<{ on: (k: string[], h: (ev: unknown) => void) => () => void } | null>;
    expect(first).not.toBeNull();
    expect(second).toBe(first);
    // It is the shell's: the events of the watch it started reach a handler registered on it.
    await vi.waitFor(() => expect(watchRepoStart).toHaveBeenCalled(), { timeout: 5000 });
    const seen = vi.fn();
    first!.on(["worktree"], seen);
    const dispatch = vi.mocked(watchRepoStart).mock.calls.slice(-1)[0][1] as (ev: unknown) => void;
    dispatch({ kinds: ["worktree"], paths: ["a.ts"], truncated: false });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("a watch going healthy always catches the Files mode on screen up (a load in flight absorbs it in useWatchedLoad)", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("files");
    await settle();
    await choose("session");
    await settle();
    await choose("files");
    // No time-based skip: the watch up right after entering still catches up (a write between the snapshot and the watch).
    await vi.waitFor(() => expect(fakeFiles.catchUps).toContain(X), { timeout: 3500 });
    fakeFiles.catchUps.length = 0;
    useSettings().settings.value.liveRepoWatcher = false;
    await settle();
    useSettings().settings.value.liveRepoWatcher = true;
    await vi.waitFor(() => expect(fakeFiles.catchUps).toEqual([X]), { timeout: 3500 });
  }, 15000);

  it("with the live watcher setting off, Files mode watches nothing", async () => {
    await mountShell();
    await choose("files");
    await vi.waitFor(() => expect(watchRepoStart).toHaveBeenCalled(), { timeout: 5000 });
    vi.mocked(watchRepoStart).mockClear();
    vi.mocked(watchRepoStop).mockClear();
    useSettings().settings.value.liveRepoWatcher = false;
    await settle();
    await vi.waitFor(() => expect(watchRepoStop).toHaveBeenCalled(), { timeout: 5000 });
    await choose("session");
    await choose("files");
    expect(watchRepoStart).not.toHaveBeenCalled();
  });

  it("Go to tab from the Requests panel switches back to Session", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await settle();
    const [asker] = sessions.tabsFor(X);
    await vi.waitFor(() => expect(permEmit).not.toBeNull(), { timeout: 5000 });
    permEmit!({
      kind: "added",
      request: {
        requestId: "b".repeat(32),
        sessionId: asker.sessionId,
        toolName: "Bash",
        summary: { text: "ls", detail: null, lineCount: null, truncated: false },
        receivedAt: 1,
      },
    });
    await settle();
    await choose("files");
    container.querySelector<HTMLElement>("[data-requests-toggle]")!.click();
    await settle();
    container.querySelector<HTMLElement>(".ws-requests__go")!.click();
    await settle();
    expect(selectedMode()).toBe("session");
    expect(stubShown(X)).toBe("false");
  });

  it("a card in Files mode names the tab that asked; in Session it is above that tab and says nothing", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await settle();
    const [asker] = sessions.tabsFor(X);
    await vi.waitFor(() => expect(permEmit).not.toBeNull(), { timeout: 5000 });
    permEmit!({
      kind: "added",
      request: {
        requestId: "c".repeat(32),
        sessionId: asker.sessionId,
        toolName: "Bash",
        summary: { text: "ls", detail: null, lineCount: null, truncated: false },
        receivedAt: 1,
      },
    });
    await settle();
    expect(container.querySelectorAll(".ws-perm")).toHaveLength(1);
    expect(container.querySelector(".ws-perm__tab")).toBeNull();
    await choose("files");
    expect(container.querySelector(".ws-perm__tab")?.textContent).toBe(tw("perm.inTab", asker.title));
  });

  it("the Claude Code hooks banner speaks of the shell tab: Session mode only", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    sessions.tabsFor(X)[0].agentSeen = "claude";
    await settle();
    await vi.waitFor(() => expect(container.querySelector(".ws-hooks")).not.toBeNull(), { timeout: 5000 });
    await choose("files");
    expect(container.querySelector(".ws-hooks")).toBeNull();
    await choose("session");
    expect(container.querySelector(".ws-hooks")).not.toBeNull();
  });

  describe("Cmd+W and the file tabs", () => {
    async function inFiles(tabs: number, dirty = false) {
      await mountShell();
      useTasks().select(X);
      await settle();
      await choose("files");
      fakeFiles.tabs[X] = tabs;
      fakeFiles.dirty[X] = dirty;
    }
    const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
    const dialogButton = (cls: string) => document.querySelector<HTMLElement>(`[role=alertdialog] .${cls}`)!;

    it("a dirty tab asks first; the danger button closes it", async () => {
      await inFiles(2, true);
      key(closeKey());
      await settle();
      expect(dialog()?.textContent).toContain(tw("closeFileMessage", "src/main.ts"));
      expect(dialog()?.textContent).toContain(tw("closeFileConfirm"));
      expect(fakeFiles.tabs[X]).toBe(2);
      dialogButton("bm-btn--danger").click();
      await settle();
      expect(fakeFiles.tabs[X]).toBe(1);
      expect(dialog()).toBeNull();
    });

    it("cancelling keeps the dirty tab", async () => {
      await inFiles(2, true);
      menu.actions!.closeTab();
      await settle();
      expect(dialog()).not.toBeNull();
      dialogButton("bm-btn--ghost").click();
      await settle();
      expect(fakeFiles.tabs[X]).toBe(2);
      expect(fakeFiles.closed).toEqual([]);
      expect(dialog()).toBeNull();
    });

    it("with a dialog open, the key and the menu's Close tab close no file tab", async () => {
      await inFiles(3);
      const dlg = document.createElement("div");
      dlg.setAttribute("role", "dialog");
      document.body.appendChild(dlg);
      const ev = key(closeKey());
      menu.actions!.closeTab();
      await settle();
      expect(ev.defaultPrevented).toBe(true);
      expect(fakeFiles.tabs[X]).toBe(3);
      dlg.remove();
      menu.actions!.closeTab();
      expect(fakeFiles.tabs[X]).toBe(2);
    });

    it("a held key's repeat refreshes the dedupe: the menu's echo of a late repeat closes nothing more", async () => {
      await inFiles(3);
      let now = 1000;
      vi.spyOn(performance, "now").mockImplementation(() => now);
      key(closeKey());
      now += 400;
      key({ ...closeKey(), repeat: true });
      now += 20;
      menu.actions!.closeTab();
      expect(fakeFiles.tabs[X]).toBe(2);
    });

    it("Cmd+W from an unrelated text field closes no file tab (the key is still swallowed); from inside Files mode it does", async () => {
      await inFiles(3);
      const field = document.createElement("input");
      container.appendChild(field);
      field.focus();
      expect(document.activeElement).toBe(field);
      const ev = key(closeKey(), field);
      menu.actions!.closeTab();
      expect(ev.defaultPrevented).toBe(true);
      expect(fakeFiles.tabs[X]).toBe(3);
      const inside = container.querySelector<HTMLElement>(`.fm-stub[data-scope="${X}"] input`)!;
      inside.focus();
      key(closeKey(), inside);
      expect(fakeFiles.tabs[X]).toBe(2);
    });

    it("a held Cmd+W closes one file tab", async () => {
      await inFiles(3);
      key(closeKey());
      key({ ...closeKey(), repeat: true });
      key({ ...closeKey(), repeat: true });
      expect(fakeFiles.tabs[X]).toBe(2);
    });
  });

  describe("back to the classic interface", () => {
    const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
    const classicBtn = () => container.querySelector<HTMLButtonElement>(".ws-sidebar__classic")!;

    it("back_to_classic_with_unsaved_tabs_asks_first", async () => {
      await mountShell();
      useTasks().select(X);
      await settle();
      await choose("files");
      fakeFiles.dirty[X] = true;
      classicBtn().click();
      await settle();
      expect(dialog()?.textContent).toContain(tw("leave.unsavedOne"));
      expect(switchInterface).not.toHaveBeenCalled();
      // Cancel keeps the workspace.
      document.querySelector<HTMLElement>("[role=alertdialog] .bm-btn--ghost")!.click();
      await settle();
      expect(switchInterface).not.toHaveBeenCalled();
      expect(dialog()).toBeNull();
      // Confirm switches.
      classicBtn().click();
      await settle();
      document.querySelector<HTMLElement>("[role=alertdialog] .bm-btn--danger")!.click();
      await settle();
      expect(switchInterface).toHaveBeenCalledWith(false);
    });

    it("with nothing live and nothing unsaved it switches at once; with sessions and unsaved tabs the message names both", async () => {
      await mountShell();
      useTasks().select(X);
      await settle();
      await choose("files");
      classicBtn().click();
      await settle();
      expect(dialog()).toBeNull();
      expect(switchInterface).toHaveBeenCalledTimes(1);
      await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
      fakeFiles.dirty[X] = true;
      classicBtn().click();
      await settle();
      expect(dialog()?.textContent).toContain(tw("preview.sessionsWarningOne"));
      expect(dialog()?.textContent).toContain(tw("leave.unsavedOne"));
    });
  });

  describe("a hidden Files mode keeps no keyboard focus", () => {
    const inputOf = (path: string) => container.querySelector<HTMLElement>(`.fm-stub[data-scope="${path}"] input`)!;
    const insideFm = () => document.activeElement?.closest(".fm") ?? null;
    const termInput = (path: string) =>
      container.querySelector<HTMLElement>(`.ws-surface[data-scope="${path}"] .gw-vt-input`)!;

    it("switching to Session: the focus leaves the Files mode and the terminal may take it", async () => {
      focusState.visible = false;
      await mountShell();
      useTasks().select(X);
      await settle();
      await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
      await choose("files");
      inputOf(X).focus();
      expect(insideFm()).not.toBeNull();
      await choose("session");
      expect(selectedMode()).toBe("session");
      expect(insideFm()).toBeNull();
      expect(document.activeElement).toBe(termInput(X));
      // Cmd+W now belongs to the terminal's tab, not a file tab.
      fakeFiles.tabs[X] = 2;
      key(closeKey());
      await settle();
      expect(fakeFiles.closed).toEqual([]);
    });

    it("switching task by keyboard from Files mode: the focus leaves the task that was left", async () => {
      await mountShell();
      useTasks().select(X);
      await settle();
      await choose("files");
      inputOf(X).focus();
      key({ key: "ArrowDown", metaKey: IS_MAC, altKey: IS_MAC, ctrlKey: !IS_MAC, shiftKey: !IS_MAC }, inputOf(X));
      await settle();
      expect(useTasks().selected.value?.path).not.toBe(X);
      expect(document.activeElement?.closest(`.fm-stub[data-scope="${X}"]`) ?? null).toBeNull();
    });

    it("Cmd+W with the focus left in another task's Files mode does not count as inside the shown one", async () => {
      await mountShell();
      await choose("files");
      useTasks().select(X);
      await settle();
      await choose("files");
      fakeFiles.tabs[X] = 2;
      // A field of the other (hidden) task's Files mode holds the focus.
      inputOf("/r1").focus();
      key(closeKey(), inputOf("/r1"));
      await settle();
      expect(fakeFiles.closed).toEqual([]);
      // The shown one's own field: it closes.
      inputOf(X).focus();
      key(closeKey(), inputOf(X));
      await settle();
      expect(fakeFiles.closed).toEqual([X]);
    });
  });

  it("a card in Files mode tells two tabs of the same title apart by position", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await settle();
    const [, second] = sessions.tabsFor(X);
    await vi.waitFor(() => expect(permEmit).not.toBeNull(), { timeout: 5000 });
    permEmit!({
      kind: "added",
      request: {
        requestId: "d".repeat(32),
        sessionId: second.sessionId,
        toolName: "Bash",
        summary: { text: "ls", detail: null, lineCount: null, truncated: false },
        receivedAt: 1,
      },
    });
    await settle();
    await choose("files");
    expect(container.querySelector(".ws-perm__tab")?.textContent).toBe(tw("perm.inTab", `${second.title} (2)`));
  });

  it("a task that leaves the list and comes back opens in Session with no Files mode mounted", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("files");
    expect(fakeFiles.mounts).toEqual([X]);
    // The worktree is removed behind the app's back, then made again at the same path.
    listings["/r1"] = [entry("/r1", "main", true)];
    registry = [task("t0", "/r1")];
    owned = [];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(stubs()).toHaveLength(0), { timeout: 5000 });
    listings["/r1"] = [entry("/r1", "main", true), entry(X, "task/fix", false)];
    registry = [task("t0", "/r1"), task("t2", X, { name: "Fix again" })];
    owned = [X];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(row(X)).not.toBeNull(), { timeout: 5000 });
    useTasks().select(X);
    await settle();
    expect(selectedMode()).toBe("session");
    expect(stubs()).toHaveLength(0);
    expect(fakeFiles.mounts).toEqual([X]);
  });

  describe("unsaved file tabs when a task goes away, and the external editor", () => {
    /** Unsaved tabs in the real store, which the shell reads (the stub only mounts). */
    function seedUnsaved(path: string, files: string[], clean: string[] = []) {
      const tabs = useFileExplorer().tabsFor(path);
      let id = 1;
      for (const f of files)
        tabs.push({ id: id++, path: f, content: "edited", originalContent: "disk", pinned: true, binary: false, loading: false });
      for (const f of clean)
        tabs.push({ id: id++, path: f, content: "same", originalContent: "same", pinned: true, binary: false, loading: false });
    }
    const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
    async function removeFromOutside() {
      listings["/r1"] = [entry("/r1", "main", true)];
      registry = [task("t0", "/r1")];
      owned = [];
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(row(X)).toBeNull(), { timeout: 5000 });
      await settle();
    }
    async function inFiles() {
      await mountShell();
      useTasks().select(X);
      await settle();
      await choose("files");
    }

    it("task_gone_from_outside_with_unsaved_tabs_warns_and_offers_copy_paths", async () => {
      await inFiles();
      seedUnsaved(X, ["src/a.ts", "docs/b.md"], ["clean.txt"]);
      await removeFromOutside();
      expect(dialog()?.textContent).toContain("src/a.ts");
      expect(dialog()?.textContent).toContain("docs/b.md");
      expect(dialog()?.textContent).not.toContain("clean.txt");
      expect(dialog()?.textContent).toContain(tw("unsaved.copyPaths"));
      // Nowhere to save: the offer is the paths, one per line.
      dialog()!.querySelector<HTMLElement>(".bm-btn--primary")!.click();
      await settle();
      expect(clipboardWriteText).toHaveBeenCalledWith(`${X}/src/a.ts\n${X}/docs/b.md`);
      expect(dialog()).toBeNull();
    });

    it("a task gone with no unsaved tab says nothing", async () => {
      await inFiles();
      seedUnsaved(X, [], ["clean.txt"]);
      await removeFromOutside();
      expect(dialog()).toBeNull();
      expect(clipboardWriteText).not.toHaveBeenCalled();
    });

    it("task_gone_disposes_its_file_tabs", async () => {
      // The shell's own watcher does it: the stub's unmount hook is off.
      fakeFiles.disposeOnUnmount = false;
      await inFiles();
      seedUnsaved(X, ["src/a.ts"], ["clean.txt"]);
      expect(useFileExplorer().hasTabs(X)).toBe(true);
      await removeFromOutside();
      expect(useFileExplorer().hasTabs(X)).toBe(false);
      expect(useFileExplorer().unsavedPaths(X)).toEqual([]);
    });

    it("the warning names the task as the sidebar does, not by its folder", async () => {
      await inFiles();
      seedUnsaved(X, ["src/a.ts"]);
      await removeFromOutside();
      expect(dialog()?.getAttribute("aria-label") ?? dialog()?.textContent).toContain(tw("unsaved.goneTitle", "Fix"));
      expect(dialog()?.textContent).toContain(tw("unsaved.goneMessage", "Fix", "\nsrc/a.ts"));
    });

    it("the lost paths stay on the error line when another question replaces the warning", async () => {
      await inFiles();
      seedUnsaved(X, ["src/a.ts"]);
      await removeFromOutside();
      expect(dialog()?.textContent).toContain("src/a.ts");
      // Any later question answers the warning "no".
      await useTerminalSessions().openTab("/r1", "/r1", () => {}, { type: "shell" });
      container.querySelector<HTMLButtonElement>(".ws-sidebar__classic")!.click();
      await settle();
      expect(dialog()?.textContent).toContain(tw("preview.sessionsWarningOne"));
      expect(container.querySelector(".ws-error")?.textContent).toContain("src/a.ts");
    });

    it("a question already open when the task leaves keeps its place, and the paths go to the error line", async () => {
      await inFiles();
      await useTerminalSessions().openTab("/r1", "/r1", () => {}, { type: "shell" });
      container.querySelector<HTMLButtonElement>(".ws-sidebar__classic")!.click();
      await settle();
      expect(dialog()?.textContent).toContain(tw("preview.sessionsWarningOne"));
      seedUnsaved(X, ["src/a.ts"]);
      await removeFromOutside();
      expect(container.querySelector(".ws-error")?.textContent).toContain("src/a.ts");
      // The user's question is still the one open, and still answers.
      expect(dialog()?.textContent).toContain(tw("preview.sessionsWarningOne"));
      expect(dialog()?.textContent).not.toContain(tw("unsaved.goneTitle", "Fix"));
      expect(switchInterface).not.toHaveBeenCalled();
      dialog()!.querySelector<HTMLElement>(".bm-btn--danger, .bm-btn--primary")!.click();
      await settle();
      expect(switchInterface).toHaveBeenCalled();
    });

    it("Copy paths: the dialog said it, the error line does not repeat it", async () => {
      await inFiles();
      seedUnsaved(X, ["src/a.ts"]);
      await removeFromOutside();
      expect(container.querySelector(".ws-error")).toBeNull();
      dialog()!.querySelector<HTMLElement>(".bm-btn--primary")!.click();
      await settle();
      expect(clipboardWriteText).toHaveBeenCalled();
      expect(container.querySelector(".ws-error")).toBeNull();
    });

    it("a failed copy leaves the paths on the error line", async () => {
      vi.mocked(clipboardWriteText).mockResolvedValueOnce(false);
      await inFiles();
      seedUnsaved(X, ["src/a.ts"]);
      await removeFromOutside();
      dialog()!.querySelector<HTMLElement>(".bm-btn--primary")!.click();
      await settle();
      expect(container.querySelector(".ws-error")?.textContent).toContain("src/a.ts");
    });

    it("another open dialog keeps its place: the paths go to the error line, no warning opens", async () => {
      await inFiles();
      seedUnsaved(X, ["src/a.ts"]);
      container.querySelector<HTMLElement>('.ws-group[data-repo="/r1"] .ws-group__action')!.click();
      const open = () => document.querySelector<HTMLElement>("[role=dialog]");
      await vi.waitFor(() => expect(open()).not.toBeNull(), { timeout: 5000 });
      await settle();
      await removeFromOutside();
      expect(container.querySelector(".ws-error")?.textContent).toContain("src/a.ts");
      expect(dialog()).toBeNull();
      expect(open()).not.toBeNull();
    });

    it("the paths are one per line, and the error line can take the keyboard", async () => {
      await inFiles();
      seedUnsaved(X, ["src/a.ts", "docs/b.md"]);
      await removeFromOutside();
      expect(dialog()!.querySelector(".ws-confirm__message")!.textContent).toContain("\nsrc/a.ts\ndocs/b.md");
      expect(dialog()!.querySelector(".ws-confirm__message")!.getAttribute("tabindex")).toBe("0");
      dialog()!.querySelector<HTMLElement>(".bm-btn--ghost")!.click();
      await settle();
      const line = container.querySelector(".ws-error__text")!;
      expect(line.getAttribute("tabindex")).toBe("0");
      expect(line.textContent).toContain("\nsrc/a.ts\ndocs/b.md");
    });

    it("a one-line error is not a tab stop, a multi-line or very long one is", async () => {
      vi.mocked(openInEditor).mockRejectedValueOnce(new Error("no such editor"));
      await inFiles();
      container.querySelector<HTMLElement>(`.fm-stub[data-scope="${X}"] .fm-stub__open`)!.click();
      await settle();
      seedUnsaved(X, ["src/a.ts"]);
      container.querySelector<HTMLElement>('.ws-group[data-repo="/r1"] .ws-group__action')!.click();
      await vi.waitFor(() => expect(document.querySelector("[role=dialog]")).not.toBeNull(), { timeout: 5000 });
      await removeFromOutside();
      const lines = [...container.querySelectorAll(".ws-error__text")];
      const single = lines.find((l) => !l.textContent!.includes("\n"));
      const multi = lines.find((l) => l.textContent!.includes("\n"));
      expect(single?.textContent).toContain("no such editor");
      expect(single!.hasAttribute("tabindex")).toBe(false);
      expect(multi!.getAttribute("tabindex")).toBe("0");
    });

    it("a single line too long to fit the error line is a tab stop", async () => {
      vi.mocked(openInEditor).mockRejectedValueOnce(new Error("x".repeat(300)));
      await inFiles();
      container.querySelector<HTMLElement>(`.fm-stub[data-scope="${X}"] .fm-stub__open`)!.click();
      await settle();
      const line = container.querySelector(".ws-error__text")!;
      expect(line.textContent).not.toContain("\n");
      expect(line.getAttribute("tabindex")).toBe("0");
    });

    it("a dialog whose chunk has not rendered yet still counts as open", async () => {
      await inFiles();
      seedUnsaved(X, ["src/a.ts"]);
      // Open and lose the task in the same tick: the dialog's DOM is not there yet.
      container.querySelector<HTMLElement>('.ws-group[data-repo="/r1"] .ws-group__action')!.click();
      expect(document.querySelector("[role=dialog]")).toBeNull();
      await removeFromOutside();
      expect(container.querySelector(".ws-error")?.textContent).toContain("src/a.ts");
      expect(document.body.textContent).not.toContain(tw("unsaved.goneTitle", "Fix"));
    });

    it("Copy paths joins with CRLF on Windows", async () => {
      const ua = vi.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0 (Windows NT 10.0)");
      try {
        await inFiles();
        seedUnsaved(X, ["src/a.ts", "docs/b.md"]);
        await removeFromOutside();
        dialog()!.querySelector<HTMLElement>(".bm-btn--primary")!.click();
        await settle();
        expect(clipboardWriteText).toHaveBeenCalledWith(`${X}/src/a.ts\r\n${X}/docs/b.md`);
      } finally {
        ua.mockRestore();
      }
    });

    it("Dismiss: the paths go to the error line", async () => {
      await inFiles();
      seedUnsaved(X, ["src/a.ts"]);
      await removeFromOutside();
      dialog()!.querySelector<HTMLElement>(".bm-btn--ghost")!.click();
      await settle();
      expect(clipboardWriteText).not.toHaveBeenCalled();
      expect(container.querySelector(".ws-error")?.textContent).toContain("src/a.ts");
    });

    it("open_in_editor_from_files_mode_calls_the_opener", async () => {
      useSettings().settings.value.editor = "nvim";
      await inFiles();
      container.querySelector<HTMLElement>(`.fm-stub[data-scope="${X}"] .fm-stub__open`)!.click();
      await settle();
      expect(openInEditor).toHaveBeenCalledWith(X, "src/main.ts", "nvim");
    });

    it("an editor that fails to open reports on the workspace's error lines", async () => {
      vi.mocked(openInEditor).mockRejectedValueOnce(new Error("no such editor"));
      await inFiles();
      container.querySelector<HTMLElement>(`.fm-stub[data-scope="${X}"] .fm-stub__open`)!.click();
      await settle();
      expect(container.querySelector(".ws-error")?.textContent).toContain("editor: no such editor");
    });

    it("an editor that rejects with a plain string (Tauri's String errors) shows the text, not undefined", async () => {
      vi.mocked(openInEditor).mockRejectedValueOnce("spawn nvim: not found" as never);
      await inFiles();
      container.querySelector<HTMLElement>(`.fm-stub[data-scope="${X}"] .fm-stub__open`)!.click();
      await settle();
      expect(container.querySelector(".ws-error")?.textContent).toContain("editor: spawn nvim: not found");
      expect(container.querySelector(".ws-error")?.textContent).not.toContain("undefined");
    });
  });

  it("the mode bar: arrows move, Home and End jump, modified arrows are left alone; the terminal does not take the focus back", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
    await choose("files");
    const press = (init: KeyboardEventInit) => {
      const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
      radio(selectedMode() === "files" ? "files" : "session").dispatchEvent(ev);
      return ev;
    };
    for (const mod of [{ altKey: true }, { shiftKey: true }, { ctrlKey: true }, { metaKey: true }]) {
      const ev = press({ key: "ArrowLeft", ...mod });
      expect(ev.defaultPrevented).toBe(false);
    }
    await settle();
    expect(selectedMode()).toBe("files");
    radio("files").focus();
    press({ key: "ArrowLeft" });
    await settle();
    expect(selectedMode()).toBe("session");
    expect(document.activeElement).toBe(radio("session"));
    // End: the last mode, Integration (third).
    press({ key: "End" });
    await settle();
    const integration = container.querySelector<HTMLButtonElement>('.ws-mode[data-mode="integration"]')!;
    expect(integration.getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(integration);
    press({ key: "Home" });
    await settle();
    expect(selectedMode()).toBe("session");
    expect(document.activeElement).toBe(radio("session"));
  });

  describe("the terminal and the mode bar's focus", () => {
    async function ready() {
      await mountShell();
      useTasks().select(X);
      await settle();
      await useTerminalSessions().openTab(X, X, () => {}, { type: "shell" });
      await choose("files");
    }
    const toSession = async () => {
      radio("files").focus();
      radio("files").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
      await settle();
    };

    it("a mode bar button focused by the keyboard keeps the focus", async () => {
      focusState.visible = true;
      await ready();
      await toSession();
      expect(selectedMode()).toBe("session");
      expect(document.activeElement).toBe(radio("session"));
    });

    it("a mode bar button focused by a mouse click (no focus-visible) lets the terminal take it", async () => {
      focusState.visible = false;
      await ready();
      await toSession();
      expect(selectedMode()).toBe("session");
      expect(document.activeElement).not.toBe(radio("session"));
      expect(document.activeElement).toBe(
        container.querySelector<HTMLElement>(`.ws-surface[data-scope="${X}"] .gw-vt-input`),
      );
    });
  });
});
