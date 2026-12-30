/**
 * Test-only: the module mocks and the shared fake state of the shell tests
 * (`WorkspaceFilesMode.test.ts`, `WorkspaceIntegrationMode.test.ts`).
 *
 * `vi.mock` is hoisted in its own file only, so each test file keeps its
 * `vi.mock(...)` lines and builds the mocked module from here with a dynamic
 * import: `vi.mock("../../utils/backend", async (orig) =>
 * (await import("./workspaceShellMocks")).backendMock(await orig()))`. This
 * module imports nothing that is mocked (the stubs reach the app's modules
 * lazily), so the factory never waits on itself.
 */

import { vi } from "vitest";

/** The FilesMode stand-in's record: mounts, its "file tabs" per task, closes, catch-ups. */
export const fakeFiles = {
  mounts: [] as string[],
  tabs: {} as Record<string, number>,
  /** Whether the active file tab of a task has unsaved edits. */
  dirty: {} as Record<string, boolean>,
  closed: [] as string[],
  /** The `watcher` prop of every mounted FilesMode. */
  watchers: [] as unknown[],
  catchUps: [] as string[],
  /** Changed files the host asked it to open (`openChange`), as "task:file". */
  opened: [] as string[],
  /** Whether the stub disposes its tabs on unmount, as the real one; off to pin the shell's own dispose. */
  disposeOnUnmount: true,
};
/** What `focusIsVisible` answers (when a test file mocks `utils/focusVisible`). */
export const focusState = { visible: true };
/** The native menu's actions, as the shell registers them. */
export const menu = { actions: null as null | { closeTab(): void; reloadWindow(): void } };
/** The permission event listener the shell subscribed with. */
export const perm = { emit: null as ((e: unknown) => void) | null };

// No shell suite reaches a dev server for what the PR store reads at mount (who
// you are, a repository's remote, its PRs, yours). Each answers as a server
// that cannot, to every caller, whatever else a suite mocks.
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) =>
  /\/api\/(gh-current-user|git-remote-info|gh-list-prs|gh-my-prs)\b/.test(String(input))
    ? new Response(JSON.stringify({ error: "no dev server in tests" }), { status: 503 })
    : realFetch(input, init);

/** Every shared record back to its start (each test's beforeEach). */
export function resetShellFakes(): void {
  fakeFiles.mounts = [];
  fakeFiles.tabs = {};
  fakeFiles.closed = [];
  fakeFiles.dirty = {};
  fakeFiles.watchers = [];
  fakeFiles.disposeOnUnmount = true;
  fakeFiles.catchUps = [];
  fakeFiles.opened = [];
  focusState.visible = true;
  menu.actions = null;
  perm.emit = null;
}

/**
 * `utils/backend`: what the shell needs (no git: listings come from
 * `gitWorktreeList`, set up by the harness). `extra` adds a file's own.
 */
export function backendMock<T extends object>(real: T, extra: Record<string, unknown> = {}): T {
  return {
    ...real,
    isTauri: () => false,
    setGitConfig: vi.fn(async () => {}),
    repoOpenDialog: vi.fn(async () => null),
    repoAdmissionCheck: vi.fn(async (paths: string[]) => paths.map((path) => ({ path, state: "admitted" }))),
    registerBrowserFolderPicker: vi.fn(),
    gitWorktreeList: vi.fn(),
    terminalOpen: vi.fn(),
    terminalWrite: vi.fn(async () => {}),
    terminalResize: vi.fn(async () => {}),
    terminalClose: vi.fn(async () => {}),
    watchRepoStart: vi.fn(async () => 1),
    watchRepoStop: vi.fn(async () => {}),
    openInEditor: vi.fn(async () => {}),
    ...extra,
  };
}

/** `utils/backend-tasks`: the registry is answered by the harness (`tasksSync`). */
export function backendTasksMock() {
  return {
    tasksSync: vi.fn(),
    taskRename: vi.fn(async () => {}),
    taskArchive: vi.fn(async () => {}),
    taskRestore: vi.fn(async () => {}),
    taskForget: vi.fn(async () => {}),
    taskDismissPr: vi.fn(async () => {}),
    worktreeAgentLock: vi.fn(async () => "unchanged"),
  };
}

/**
 * `utils/backend-agent`: hooks absent, permissions captured in `perm.emit`.
 * The hook stream and the tray are stubbed too: left real, the first opens an
 * `EventSource` (none in jsdom) and the second fetches the dev-server, each
 * logging an error on every mount.
 */
export function backendAgentMock<T extends object>(real: T): T {
  return {
    ...real,
    claudeHooksStatus: vi.fn(async () => ({ state: "absent", path: "/h/settings.json", planned: {} })),
    agentPermissionsAttach: vi.fn(async () => {}),
    agentPermissionsDetach: vi.fn(async () => {}),
    agentPermissionsDetachOnUnload: vi.fn(() => true),
    agentPermissionsPending: vi.fn(async () => []),
    onAgentPermission: vi.fn(async (cb: (e: unknown) => void) => {
      perm.emit = cb;
      return () => {};
    }),
    onAgentHook: vi.fn(async () => () => {}),
    traySetTasks: vi.fn(async () => {}),
    terminalStop: vi.fn(async () => {}),
  };
}

/** `workspace/workspaceMenu`: the menu's actions captured in `menu.actions`. */
export function workspaceMenuMock<T extends object>(real: T): T {
  return {
    ...real,
    useWorkspaceMenu: (actions: { closeTab(): void; reloadWindow(): void }) => {
      menu.actions = actions;
    },
  };
}

/**
 * `FilesMode.vue`: a stand-in (FilesMode.test.ts holds the real one). It
 * counts mounts and keeps a number of "file tabs" per task, and, like the real
 * one, forwards a Cmd+W keydown inside it to its editor area (so a double
 * close shows).
 */
export async function filesModeStub() {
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
          openChange: async (file: string) => void fakeFiles.opened.push(`${props.taskPath}:${file}`),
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
}

/** An empty `TaskChanges` (no target, no files): what the stats read answers in shell tests that do not look at it. */
export function emptyTaskChanges() {
  return { target: null, mergeBase: null, diffBase: null, files: [], truncated: false, uncommittedOnly: false, reason: null };
}

/** `utils/backend-task-changes`: every read answers `answer(cwd)` (default: empty). */
export function backendTaskChangesMock<T extends object>(real: T, answer: (cwd: string) => unknown = () => emptyTaskChanges()) {
  return { ...real, taskChanges: vi.fn(async (cwd: string) => answer(cwd)), taskFileDiff: vi.fn() };
}
