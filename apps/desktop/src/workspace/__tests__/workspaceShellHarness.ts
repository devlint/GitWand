/**
 * Test-only: the shell harness of `WorkspaceFilesMode.test.ts` and
 * `WorkspaceIntegrationMode.test.ts`. It mounts `WorkspaceShell` the way
 * `main.ts` does, with one repository `/r1` listing its main checkout and the
 * task `X` (`task/fix`). Import it after the file's `vi.mock` lines (they are
 * hoisted, so any import order works) and call `useShellHarness()` once at
 * the top level: it installs the beforeEach / afterEach.
 *
 * Mutate `world` to change what the next listing returns (a worktree removed
 * from outside, a registry entry archived).
 */

import { afterEach, beforeEach, expect, vi } from "vitest";
import { nextTick, type App } from "vue";
import WorkspaceShell from "../WorkspaceShell.vue";
import { createGitWandApp } from "../../bootstrap";
import { __resetTasksForTests, __setStartOnHomeForTests } from "../useTasks";
import { useRepoAdmission } from "../../composables/useRepoAdmission";
import { useRepoTabs } from "../../composables/useRepoTabs";
import { __resetForTests } from "../../composables/useTerminalSessions";
import { __resetOutputForTests } from "../../composables/terminalOutput";
import { useFileExplorer } from "../../composables/useFileExplorer";
import { gitWorktreeList, repoAdmissionCheck, terminalOpen, type WorktreeEntry } from "../../utils/backend";
import { tasksSync, type TaskEntry } from "../../utils/backend-tasks";
import { __resetTaskModesForTests } from "../useTaskMode";
import { IS_MAC } from "../../utils/platform";
import { useSettings } from "../../composables/useSettings";
import { t } from "../../composables/useI18n";
import { resetShellFakes } from "./workspaceShellMocks";

export const X = "/r1.worktrees/fix";

export function entry(path: string, branch: string, isMain: boolean): WorktreeEntry {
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

export function task(id: string, path: string, over: Partial<TaskEntry> = {}): TaskEntry {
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

/** What `gitWorktreeList` and `tasksSync` answer next. */
export const world = {
  listings: {} as Record<string, WorktreeEntry[]>,
  registry: [] as TaskEntry[],
  owned: [] as string[],
  /** The session id the next `terminalOpen` returns. */
  nextSession: 100,
};

/** The element the shell is mounted in: the same one every test (re-attached at mount). */
export const container = document.createElement("div");
let app: App | null = null;

let frames: FrameRequestCallback[] = [];
function paint() {
  const run = frames;
  frames = [];
  for (const f of run) f(0);
}

/** Installs the per-test setup and teardown. */
export function useShellHarness(): void {
  beforeEach(() => {
    __resetTasksForTests();
    // The suites start on a task; `mountShell({ home: true })` is the real launch.
    __setStartOnHomeForTests(false);
    __resetTaskModesForTests();
    resetShellFakes();
    __resetForTests();
    __resetOutputForTests();
    for (const p of [X, "/r1"]) useFileExplorer().disposeRepo(p);
    vi.clearAllMocks();
    localStorage.clear();
    world.listings = { "/r1": [entry("/r1", "main", true), entry(X, "task/fix", false)] };
    world.registry = [task("t0", "/r1"), task("t1", X, { name: "Fix" })];
    world.owned = [X];
    world.nextSession = 100;
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => world.listings[cwd] ?? []);
    vi.mocked(tasksSync).mockImplementation(async () => ({
      tasks: world.registry,
      owned: world.owned,
      defaultBranch: "main",
      commonDir: "/r1/.git",
      readonlyError: null,
    }));
    vi.mocked(terminalOpen).mockImplementation(async () => world.nextSession++);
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
    container.remove();
    container.innerHTML = "";
    document.body.innerHTML = "";
    __resetTasksForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
}

export async function settle() {
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
  paint();
}

/** `home`: launches on the home, as the app does (default: on a task). */
export async function mountShell(opts: { home?: boolean } = {}) {
  if (opts.home) __setStartOnHomeForTests(true);
  document.body.appendChild(container);
  app = createGitWandApp(WorkspaceShell);
  app.mount(container);
  await vi.waitFor(() => expect(container.querySelector(".ws-body")).not.toBeNull(), { timeout: 5000 });
  await settle();
}

/** The backend refuses `repo` ("not-opened") from now on, or takes it again; the next listing says so. */
export async function blockRepo(repo: string, blocked: boolean) {
  vi.mocked(repoAdmissionCheck).mockImplementation(async (paths) =>
    paths.map((path) => ({ path, state: blocked && path === repo ? "not-opened" : "admitted" })),
  );
  await useRepoAdmission().refresh([repo]);
  window.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(container.querySelector(".ws-blocked") !== null).toBe(blocked));
  await settle();
}
export const centreText = () => container.querySelector(".ws-centre")!.textContent!;
/** The centre's "Open…" on a repository that is not available. */
export const openButton = () =>
  [...container.querySelectorAll<HTMLElement>(".ws-centre button")].find((b) => b.textContent!.trim() === t("repoAccess.open")) ?? null;

export type Mode = "session" | "files" | "integration";
export const row = (path: string) => container.querySelector<HTMLElement>(`.ws-row[data-path="${path}"]`);
export const radio = (mode: Mode) => container.querySelector<HTMLButtonElement>(`.ws-mode[data-mode="${mode}"]`)!;

export async function choose(mode: Mode) {
  radio(mode).click();
  await settle();
}
export function key(init: KeyboardEventInit, target: Element = document.body) {
  const ev = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  target.dispatchEvent(ev);
  return ev;
}
export const closeKey = (): KeyboardEventInit => ({ key: "w", metaKey: true, ctrlKey: true });
export const modeChord = (digit: 1 | 2 | 3): KeyboardEventInit =>
  IS_MAC
    ? { key: String(digit), code: `Digit${digit}`, ctrlKey: true, metaKey: true }
    : { key: String(digit), code: `Digit${digit}`, ctrlKey: true, shiftKey: true };
