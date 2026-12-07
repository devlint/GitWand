// @vitest-environment jsdom
/**
 * Integration mode in the shell: the third radio, its chord, one lazy mount
 * per task, the watcher, the terminals hidden, the permission cards, the agent
 * state handed down, Show files and Cmd+W. Same harness as
 * `WorkspaceFilesMode.test.ts`; `IntegrationMode.vue` is a stand-in
 * (IntegrationMode.test.ts holds the real one) that records its mounts, props
 * and catch-ups.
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
const fakeIntegration = vi.hoisted(() => ({
  mounts: [] as string[],
  unmounts: [] as string[],
  /** The props of every mounted IntegrationMode, live. */
  props: {} as Record<string, { repoPath: string; branch: string; shown: boolean; watcher: unknown; agentState: unknown }>,
  catchUps: [] as string[],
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
vi.mock("../IntegrationMode.vue", async () => {
  const { defineComponent, h, onBeforeUnmount } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: {
        taskPath: { type: String, required: true },
        repoPath: { type: String, required: true },
        branch: { type: String, required: true },
        shown: Boolean,
        watcher: { type: Object, default: null },
        agentState: { type: String, default: null },
      },
      emits: ["show-files", "open-in-editor"],
      setup(props, { expose, emit }) {
        fakeIntegration.mounts.push(props.taskPath);
        fakeIntegration.props[props.taskPath] = props;
        onBeforeUnmount(() => fakeIntegration.unmounts.push(props.taskPath));
        expose({ catchUp: () => fakeIntegration.catchUps.push(props.taskPath) });
        return () =>
          h("div", {
            class: "im-stub",
            "data-scope": props.taskPath,
            "data-shown": String(props.shown),
          }, [
            h("button", { class: "im-stub__files", onClick: () => emit("show-files") }),
            h("button", { class: "im-stub__open", onClick: () => emit("open-in-editor", "src/conflict.ts") }),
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
import { useTerminalSessions, __resetForTests, simulateChunkForTab } from "../../composables/useTerminalSessions";
import { __resetOutputForTests } from "../../composables/terminalOutput";
import { useFileExplorer } from "../../composables/useFileExplorer";
import {
  gitWorktreeList,
  openInEditor,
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
import { useSettings } from "../../composables/useSettings";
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
  fakeFiles.dirty = {};
  fakeFiles.watchers = [];
  fakeFiles.disposeOnUnmount = true;
  fakeFiles.catchUps = [];
  fakeIntegration.mounts = [];
  fakeIntegration.unmounts = [];
  fakeIntegration.props = {};
  fakeIntegration.catchUps = [];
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


type Mode = "session" | "files" | "integration";
const MODES_SHOWN: Mode[] = ["session", "files", "integration"];
const selectedMode = () => MODES_SHOWN.find((m) => radio(m).getAttribute("aria-checked") === "true");

const row = (path: string) => container.querySelector<HTMLElement>(`.ws-row[data-path="${path}"]`);
const radio = (mode: Mode) => container.querySelector<HTMLButtonElement>(`.ws-mode[data-mode="${mode}"]`)!;
const stubs = () => [...container.querySelectorAll<HTMLElement>(".im-stub")];
const stubShown = (path: string) => container.querySelector<HTMLElement>(`.im-stub[data-scope="${path}"]`)?.dataset.shown;

async function choose(mode: Mode) {
  radio(mode).click();
  await settle();
}
function key(init: KeyboardEventInit, target: Element = document.body) {
  const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}
const closeKey = (): KeyboardEventInit => ({ key: "w", metaKey: true, ctrlKey: true });
const modeChord = (digit: 1 | 2 | 3): KeyboardEventInit =>
  IS_MAC
    ? { key: String(digit), code: `Digit${digit}`, ctrlKey: true, metaKey: true }
    : { key: String(digit), code: `Digit${digit}`, ctrlKey: true, shiftKey: true };


describe("WorkspaceShell — Integration mode", () => {
  it("three radios, Integration third", async () => {
    await mountShell();
    const radios = [...container.querySelectorAll<HTMLElement>(".ws-modes .ws-mode")];
    expect(radios.map((r) => r.dataset.mode)).toEqual(["session", "files", "integration"]);
    expect(radio("integration").textContent).toBe(tw("modeIntegration"));
    expect(radio("integration").getAttribute("aria-checked")).toBe("false");
    // Nothing of Integration is loaded until a task first shows it.
    expect(fakeIntegration.mounts).toEqual([]);
  });

  it("Ctrl+Cmd+3 switches to Integration; arrows wrap across three", async () => {
    await mountShell();
    key(modeChord(3));
    await settle();
    expect(selectedMode()).toBe("integration");
    const arrow = (k: string) =>
      radio(selectedMode()!).dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
    arrow("ArrowRight");
    await settle();
    expect(selectedMode()).toBe("session");
    arrow("ArrowLeft");
    await settle();
    expect(selectedMode()).toBe("integration");
    arrow("ArrowLeft");
    await settle();
    expect(selectedMode()).toBe("files");
    arrow("End");
    await settle();
    expect(selectedMode()).toBe("integration");
  });

  it("mounts one IntegrationMode per task on first use and keeps it", async () => {
    await mountShell();
    await choose("integration");
    expect(fakeIntegration.mounts).toEqual(["/r1"]);
    expect(stubShown("/r1")).toBe("true");
    expect(fakeIntegration.props["/r1"].repoPath).toBe("/r1");
    expect(fakeIntegration.props["/r1"].branch).toBe("main");
    await choose("session");
    expect(stubShown("/r1")).toBe("false");
    useTasks().select(X);
    await settle();
    await choose("integration");
    expect(fakeIntegration.mounts).toEqual(["/r1", X]);
    expect(fakeIntegration.props[X].repoPath).toBe("/r1");
    expect(fakeIntegration.props[X].branch).toBe("task/fix");
    expect(stubShown(X)).toBe("true");
    expect(stubShown("/r1")).toBe("false");
    useTasks().select("/r1");
    await settle();
    await choose("integration");
    // The same instances: one mount each.
    expect(fakeIntegration.mounts).toEqual(["/r1", X]);
    expect(stubShown("/r1")).toBe("true");
  });

  it("watcher follows the task folder in Integration", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const starts = () => vi.mocked(watchRepoStart).mock.calls.map((c) => c[0]);
    const last = <T,>(a: T[]) => a[a.length - 1];
    await vi.waitFor(() => expect(last(starts())).toBe("/r1"), { timeout: 5000 });
    await choose("integration");
    await vi.waitFor(() => expect(last(starts())).toBe(X), { timeout: 5000 });
    // The shell's one watcher is handed down.
    const w = fakeIntegration.props[X].watcher as { on: (k: string[], h: (ev: unknown) => void) => () => void };
    const seen = vi.fn();
    w.on(["worktree"], seen);
    const dispatch = last(vi.mocked(watchRepoStart).mock.calls)[1] as (ev: unknown) => void;
    dispatch({ kinds: ["worktree"], paths: ["a.ts"], truncated: false });
    expect(seen).toHaveBeenCalledTimes(1);
  });

  it("a watch going healthy catches the Integration mode on screen up", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    await settle();
    await choose("session");
    await settle();
    await choose("integration");
    await vi.waitFor(() => expect(fakeIntegration.catchUps).toContain(X), { timeout: 3500 });
    fakeIntegration.catchUps.length = 0;
    useSettings().settings.value.liveRepoWatcher = false;
    await settle();
    useSettings().settings.value.liveRepoWatcher = true;
    await vi.waitFor(() => expect(fakeIntegration.catchUps).toEqual([X]), { timeout: 3500 });
    // Files mode on screen is not Integration's to catch up.
    expect(fakeFiles.catchUps).toEqual([]);
  }, 15000);

  it("terminals hidden and no tab shown as read in Integration", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    const [tab] = sessions.tabsFor(X);
    const surface = container.querySelector(`.ws-surface[data-scope="${X}"]`);
    // Session: output in the tab on screen is seen.
    simulateChunkForTab(X, tab.id);
    expect(tab.hasUnread).toBe(false);
    await choose("integration");
    // Integration shows no terminal (setShownScope(null)): output there is unread.
    simulateChunkForTab(X, tab.id);
    expect(tab.hasUnread).toBe(true);
    // Still mounted, hidden; no launcher either.
    expect(container.querySelector(`.ws-surface[data-scope="${X}"]`)).toBe(surface);
    expect((surface!.parentElement as HTMLElement).style.display).toBe("none");
    // Back to Session: the tab on screen is read.
    await choose("session");
    expect(tab.hasUnread).toBe(false);
  });

  it("permission cards show for any tab of the task in Integration", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "claude" });
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    const [asker] = sessions.tabsFor(X);
    await vi.waitFor(() => expect(permEmit).not.toBeNull(), { timeout: 5000 });
    permEmit!({
      kind: "added",
      request: {
        requestId: "b".repeat(32),
        sessionId: asker.sessionId,
        toolName: "Bash",
        summary: { text: "rm -rf build", detail: null, lineCount: null, truncated: false },
        receivedAt: 1,
      },
    });
    await settle();
    expect(container.querySelectorAll(".ws-perm")).toHaveLength(0);
    await choose("integration");
    expect(container.querySelectorAll(".ws-perm")).toHaveLength(1);
    // Integration shows no tab: the card says which one asked.
    expect(container.querySelector(".ws-perm__tab")).not.toBeNull();
  });

  it("agent state passed: working / unknown / null", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await settle();
    await choose("integration");
    const state = () => fakeIntegration.props[X].agentState;
    expect(state()).toBeNull();
    const [first, second] = sessions.tabsFor(X);
    first.agentSeen = "claude";
    first.status = "unknown";
    await settle();
    expect(state()).toBe("unknown");
    second.status = "working";
    await settle();
    expect(state()).toBe("working");
    second.alive = false;
    first.alive = false;
    await settle();
    expect(state()).toBeNull();
  });

  it("show-files switches the task to Files", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    container.querySelector<HTMLElement>(`.im-stub[data-scope="${X}"] .im-stub__files`)!.click();
    await settle();
    expect(selectedMode()).toBe("files");
    expect(fakeFiles.mounts).toEqual([X]);
    expect(stubShown(X)).toBe("false");
  });

  it("open-in-editor opens the file in the task's folder", async () => {
    useSettings().settings.value.editor = "nvim";
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    container.querySelector<HTMLElement>(`.im-stub[data-scope="${X}"] .im-stub__open`)!.click();
    await settle();
    expect(openInEditor).toHaveBeenCalledWith(X, "src/conflict.ts", "nvim");
  });

  it("a task leaving the list unmounts its IntegrationMode", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    expect(fakeIntegration.mounts).toEqual([X]);
    listings["/r1"] = [entry("/r1", "main", true)];
    registry = [task("t0", "/r1")];
    owned = [];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(stubs()).toHaveLength(0), { timeout: 5000 });
    expect(fakeIntegration.unmounts).toEqual([X]);
    // Back at the same path: Session, nothing mounted.
    listings["/r1"] = [entry("/r1", "main", true), entry(X, "task/fix", false)];
    registry = [task("t0", "/r1"), task("t2", X)];
    owned = [X];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(row(X)).not.toBeNull(), { timeout: 5000 });
    useTasks().select(X);
    await settle();
    expect(selectedMode()).toBe("session");
    expect(stubs()).toHaveLength(0);
  });

  it("Cmd+W in Integration closes nothing", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const sessions = useTerminalSessions();
    await sessions.openTab(X, X, () => {}, { type: "shell" });
    await choose("files");
    fakeFiles.tabs[X] = 2;
    await choose("integration");
    // A stale "a terminal has focus" must not send Cmd+W to the hidden terminal.
    sessions.terminalFocused.value = true;
    const ev = key(closeKey());
    menu.actions!.closeTab();
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    expect(sessions.tabsFor(X)).toHaveLength(1);
    expect(fakeFiles.closed).toEqual([]);
    expect(fakeFiles.tabs[X]).toBe(2);
  });
});
