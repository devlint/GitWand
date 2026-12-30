// @vitest-environment jsdom
/**
 * Creating a task from the workspace sidebar ("+" on a repository). Same
 * harness as `WorkspaceShell.test.ts` (kept apart: that file is long):
 * `utils/backend` is mocked, `/r1` lists its main worktree, and the worktree
 * service answers from the mocks below. A created task is listed by `/r1`
 * from then on.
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
    worktreeResolveBase: vi.fn(),
    worktreeCreate: vi.fn(),
    worktreeHooksTrust: vi.fn(),
    worktreeHooksTrustSet: vi.fn(async () => {}),
    worktreeRunHook: vi.fn(),
    worktreeUrl: vi.fn(async () => null),
  };
});
vi.mock("../../utils/backend-tasks", () => ({
  tasksSync: vi.fn(async () => ({ tasks: [], owned: [], defaultBranch: null, commonDir: "", readonlyError: null })),
  taskRename: vi.fn(async () => {}),
  taskArchive: vi.fn(async () => {}),
  taskRestore: vi.fn(async () => {}),
  taskForget: vi.fn(async () => {}),
  taskDismissPr: vi.fn(async () => {}),
  worktreeAgentLock: vi.fn(async () => "unchanged"),
}));
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import WorkspaceShell from "../WorkspaceShell.vue";
import { createGitWandApp } from "../../bootstrap";
import { __resetTasksForTests, __setStartOnHomeForTests, useTasks } from "../useTasks";
import { useRepoTabs } from "../../composables/useRepoTabs";
import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { __resetOutputForTests } from "../../composables/terminalOutput";
import {
  gitWorktreeList,
  terminalOpen,
  worktreeCreate,
  worktreeHooksTrust,
  worktreeResolveBase,
  worktreeRunHook,
  type BaseResolution,
  type CreatedWorktree,
  type HookTrustStatus,
  type WorktreeEntry,
} from "../../utils/backend";
import { t } from "../../composables/useI18n";
import { tw } from "../../utils/workspaceStrings";

const NEW = "/r1.worktrees/x";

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

const BASE: BaseResolution = {
  base_ref: "origin/main",
  commit: "abc123",
  fetched_at: null,
  fallback_reason: null,
  fallback_detail: null,
};

function created(over: Partial<CreatedWorktree> = {}): CreatedWorktree {
  return { path: NEW, branch: "task/x", name: "x", kind: "task", base: BASE, warnings: [], created_at: 0, ...over };
}

const TRUSTED: HookTrustStatus = {
  hooks: { setup: "pnpm install", teardown: null, url: null },
  hash: "h1",
  trusted: true,
  repoRoot: "/r1",
};

let listings: Record<string, WorktreeEntry[]> = {};
/** What `useTasks` had selected when the setup hook was started. */
let selectedAtSetup: string | null | undefined;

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
  // These tests start on a task (the launch on the home: WorkspaceHome.test.ts).
  __setStartOnHomeForTests(false);
  __resetForTests();
  __resetOutputForTests();
  vi.clearAllMocks();
  localStorage.clear();
  listings = { "/r1": [entry("/r1", "main", true)] };
  selectedAtSetup = undefined;
  let nextSession = 100;
  vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => listings[cwd] ?? []);
  vi.mocked(terminalOpen).mockImplementation(async () => nextSession++);
  vi.mocked(worktreeResolveBase).mockResolvedValue({ base: BASE, dir: "/r1.worktrees" });
  vi.mocked(worktreeHooksTrust).mockResolvedValue(TRUSTED);
  vi.mocked(worktreeCreate).mockImplementation(async () => {
    listings["/r1"] = [...listings["/r1"], entry(NEW, "task/x", false)];
    return created();
  });
  vi.mocked(worktreeRunHook).mockImplementation(async (_c, _p, _h, _hash, o) => {
    selectedAtSetup = useTasks().selected.value?.path ?? null;
    queueMicrotask(() => o.onExit?.(0));
    return nextSession++;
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

const selectedPath = () => container.querySelector<HTMLElement>('.ws-row[aria-current="true"]')?.dataset.path;
const dialog = () => document.querySelector<HTMLElement>(`.base-modal[aria-label="${tw("newTaskIn", "r1")}"]`);
const nameInput = () => dialog()!.querySelector<HTMLInputElement>("input")!;
const createButton = () => dialog()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!;
const trustModal = () => document.querySelector<HTMLElement>(`[role=alertdialog][aria-label="${t("worktreeHooks.title")}"]`);
const errorLine = () => container.querySelector<HTMLElement>(".ws-error");
const errorLines = () =>
  [...container.querySelectorAll<HTMLElement>(".ws-error__text")].map((e) => e.textContent!.trim());

async function openDialog() {
  container.querySelector<HTMLElement>(`.ws-group[data-repo="/r1"] [aria-label="${tw("newTaskIn", "r1")}"]`)!.click();
  await vi.waitFor(() => expect(dialog()).not.toBeNull(), { timeout: 5000 });
  await settle();
}

async function typeName(value: string) {
  nameInput().value = value;
  nameInput().dispatchEvent(new Event("input"));
  await nextTick();
}

function pressKey(el: HTMLElement, key: string) {
  el.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

describe("WorkspaceShell — new task", () => {
  it("creating a task selects it and shows its setup tab in its own surface, read-only", async () => {
    await mountShell();
    await openDialog();
    expect(document.activeElement).toBe(nameInput());
    expect(dialog()!.textContent).toContain(t("worktree.baseExplicit", "origin/main"));
    expect(worktreeResolveBase).toHaveBeenCalledWith("/r1");
    await typeName("x");
    pressKey(nameInput(), "Enter");
    await vi.waitFor(() => expect(selectedPath()).toBe(NEW), { timeout: 5000 });
    await settle();
    expect(dialog()).toBeNull();
    expect(worktreeCreate).toHaveBeenCalledWith("/r1", { name: "x", kind: "task" });
    expect(useTasks().selected.value?.path).toBe(NEW);
    const tabs = useTerminalSessions().tabsFor(NEW);
    expect(tabs).toHaveLength(1);
    expect(tabs[0].type).toBe("setup");
    expect(tabs[0].readOnly).toBe(true);
    expect(useTerminalSessions().activeTabId("/r1")).toBeNull();
    await vi.waitFor(() =>
      expect(container.querySelector(`.tp-surface[data-scope="${NEW}"]`)).not.toBeNull(),
    );
    expect(errorLine()).toBeNull();
  });

  it("a task created while a linked worktree of the same repository is open as a repository is selected in its own group", async () => {
    const FEAT = "/wt/r1-feat";
    listings["/r1"] = [entry("/r1", "main", true), entry(FEAT, "feat", false)];
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => listings[cwd === FEAT ? "/r1" : cwd] ?? []);
    const repoTabs = useRepoTabs();
    for (const tab of [...repoTabs.tabs.value]) repoTabs.closeTab(tab.id);
    repoTabs.openTab(FEAT); // listed first: its group also lists every new worktree
    repoTabs.openTab("/r1");
    vi.mocked(worktreeCreate).mockImplementation(async () => {
      listings["/r1"] = [...listings["/r1"], entry(NEW, "task/x", false)];
      // The other group sees the new worktree first (its watcher, a focus).
      await useTasks().refresh(FEAT);
      return created();
    });
    await mountShell();
    await openDialog();
    await typeName("x");
    pressKey(nameInput(), "Enter");
    await vi.waitFor(() => expect(selectedPath()).toBe(NEW), { timeout: 5000 });
    await settle();
    expect(useTasks().selected.value?.repoPath).toBe("/r1");
    const current = container.querySelector<HTMLElement>('.ws-row[aria-current="true"]')!;
    expect(current.closest(".ws-group")!.getAttribute("data-repo")).toBe("/r1");
  });

  it("a task is found and selected when another listing of its repository starts while the creation's own listing runs", async () => {
    let compete = false;
    let slow = false;
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => {
      const answer = listings[cwd] ?? [];
      if (slow) {
        // The competing listing answers after the creation's own one.
        slow = false;
        await new Promise((r) => setTimeout(r, 20));
      }
      if (compete && cwd === "/r1") {
        // The terminal's output, the refs watcher or a focus lists it again meanwhile.
        compete = false;
        slow = true;
        void useTasks().refresh("/r1");
      }
      return answer;
    });
    vi.mocked(worktreeCreate).mockImplementation(async () => {
      listings["/r1"] = [...listings["/r1"], entry(NEW, "task/x", false)];
      compete = true;
      return created();
    });
    await mountShell();
    await openDialog();
    await typeName("x");
    pressKey(nameInput(), "Enter");
    await vi.waitFor(() => expect(worktreeRunHook).toHaveBeenCalled(), { timeout: 5000 });
    await settle();
    expect(selectedPath()).toBe(NEW);
    expect(useTasks().selected.value?.path).toBe(NEW);
    expect(selectedAtSetup).toBe(NEW);
    expect(useTerminalSessions().tabsFor(NEW)).toHaveLength(1);
    expect(errorLines()).not.toContain(tw("newTaskUnlisted", NEW));
    expect(errorLine()).toBeNull();
  });

  it("the setup starts in the repository, under the new task's scope, after the task is selected", async () => {
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(worktreeRunHook).toHaveBeenCalled(), { timeout: 5000 });
    const [cwd, path, hook, hash] = vi.mocked(worktreeRunHook).mock.calls[0];
    expect([cwd, path, hook, hash]).toEqual(["/r1", NEW, "setup", "h1"]);
    expect(selectedAtSetup).toBe(NEW);
  });

  it("says that a refused .gitwandrc was not used, among the shell's lines", async () => {
    vi.mocked(worktreeHooksTrust).mockResolvedValue({
      hooks: { setup: null, teardown: null, url: null },
      hash: null,
      trusted: true,
      repoRoot: "/r1",
      refusedConfig: { file: ".gitwandrc", reason: "outside" },
    });
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    const line = t("worktree.configRefused", ".gitwandrc", t("worktree.configOutside"));
    await vi.waitFor(() => expect(document.body.textContent).toContain(line), { timeout: 5000 });
    expect(selectedPath()).toBe(NEW);
  });

  it("cancelling at the trust prompt creates nothing and keeps the dialog open", async () => {
    vi.mocked(worktreeHooksTrust).mockResolvedValue({ ...TRUSTED, trusted: false });
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(trustModal()).not.toBeNull(), { timeout: 5000 });
    await settle();
    // Busy while the question is open: the dialog cannot be submitted again.
    expect(createButton().disabled).toBe(true);
    trustModal()!.querySelector<HTMLElement>(".bm-btn--ghost")!.click();
    await settle();
    expect(trustModal()).toBeNull();
    expect(worktreeCreate).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
    expect(nameInput().value).toBe("x");
    expect(createButton().disabled).toBe(false);
    expect(selectedPath()).toBe("/r1");
  });

  it("the trust prompt is shown above the dialog while it is pending, and Escape answers it alone", async () => {
    vi.mocked(worktreeHooksTrust).mockResolvedValue({ ...TRUSTED, trusted: false });
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(trustModal()).not.toBeNull(), { timeout: 5000 });
    await settle();
    const overlays = [...document.querySelectorAll(".base-modal-overlay")];
    expect(overlays.indexOf(trustModal()!.parentElement!)).toBeGreaterThan(overlays.indexOf(dialog()!.parentElement!));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
    expect(trustModal()).toBeNull();
    expect(dialog()).not.toBeNull();
    expect(worktreeCreate).not.toHaveBeenCalled();
  });

  it("a creation error is shown in the dialog and nothing is selected", async () => {
    vi.mocked(worktreeCreate).mockRejectedValue(new Error("a branch named 'task/x' already exists"));
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(dialog()!.querySelector("[role=alert]")).not.toBeNull(), { timeout: 5000 });
    expect(dialog()!.querySelector("[role=alert]")!.textContent).toContain("a branch named 'task/x' already exists");
    expect(nameInput().value).toBe("x");
    expect(createButton().disabled).toBe(false);
    expect(selectedPath()).toBe("/r1");
    expect(worktreeRunHook).not.toHaveBeenCalled();
  });

  it("an empty or blank name cannot be submitted", async () => {
    await mountShell();
    await openDialog();
    expect(createButton().disabled).toBe(true);
    await typeName("   ");
    expect(createButton().disabled).toBe(true);
    pressKey(nameInput(), "Enter");
    createButton().click();
    await settle();
    expect(worktreeHooksTrust).not.toHaveBeenCalled();
    expect(worktreeCreate).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("a base that cannot be resolved does not block creation", async () => {
    vi.mocked(worktreeResolveBase).mockRejectedValue(new Error("offline"));
    await mountShell();
    await openDialog();
    expect(dialog()!.querySelector(".ws-newtask__base")).toBeNull();
    expect(dialog()!.textContent).not.toContain(t("worktree.baseResolving"));
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(selectedPath()).toBe(NEW), { timeout: 5000 });
    expect(worktreeCreate).toHaveBeenCalledTimes(1);
  });

  it("a second Create while the first is under way does nothing", async () => {
    let finish!: () => void;
    vi.mocked(worktreeCreate).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => {
            listings["/r1"] = [...listings["/r1"], entry(NEW, "task/x", false)];
            resolve(created());
          };
        }),
    );
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await settle();
    expect(createButton().disabled).toBe(true);
    createButton().click();
    pressKey(nameInput(), "Enter");
    await settle();
    expect(worktreeHooksTrust).toHaveBeenCalledTimes(1);
    expect(worktreeCreate).toHaveBeenCalledTimes(1);
    finish();
    await vi.waitFor(() => expect(selectedPath()).toBe(NEW), { timeout: 5000 });
    expect(worktreeCreate).toHaveBeenCalledTimes(1);
  });

  it("include entries the service skipped are shown on the error line", async () => {
    vi.mocked(worktreeCreate).mockImplementation(async () => {
      listings["/r1"] = [...listings["/r1"], entry(NEW, "task/x", false)];
      return created({ warnings: [{ path: ".env", reason: "tracked", detail: null }] });
    });
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(selectedPath()).toBe(NEW), { timeout: 5000 });
    expect(errorLine()!.textContent).toContain(t("worktree.includeWarnings", ".env (tracked)"));
  });

  it("a setup that cannot start is shown on the error line", async () => {
    vi.mocked(worktreeRunHook).mockRejectedValue(new Error("spawn failed"));
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(errorLine()).not.toBeNull(), { timeout: 5000 });
    expect(errorLine()!.textContent).toContain(t("worktree.setupStartFailed", "spawn failed"));
    expect(selectedPath()).toBe(NEW);
  });

  it("a Windows path returned with backslashes selects the task listed with forward slashes, and its setup tab is under the listed path", async () => {
    const repo = "C:/w";
    const listed = "C:/w.worktrees/x";
    listings[repo] = [entry(repo, "main", true)];
    useRepoTabs().openTab(repo);
    vi.mocked(worktreeCreate).mockImplementation(async () => {
      listings[repo] = [...listings[repo], entry(listed, "task/x", false)];
      return created({ path: "C:\\w.worktrees\\x" });
    });
    await mountShell();
    container.querySelector<HTMLElement>(`.ws-group[data-repo="${repo}"] [aria-label="${tw("newTaskIn", "w")}"]`)!.click();
    const panel = () => document.querySelector<HTMLElement>(`.base-modal[aria-label="${tw("newTaskIn", "w")}"]`);
    await vi.waitFor(() => expect(panel()).not.toBeNull(), { timeout: 5000 });
    await settle();
    const input = panel()!.querySelector<HTMLInputElement>("input")!;
    input.value = "x";
    input.dispatchEvent(new Event("input"));
    await nextTick();
    panel()!.querySelector<HTMLElement>(".bm-btn--primary")!.click();
    await vi.waitFor(() => expect(selectedPath()).toBe(listed), { timeout: 5000 });
    await vi.waitFor(() => expect(useTerminalSessions().tabsFor(listed)).toHaveLength(1));
    expect(useTerminalSessions().activeTabId("C:\\w.worktrees\\x")).toBeNull();
    expect(selectedAtSetup).toBe(listed);
    expect(errorLines()).toEqual([]);
  });

  it("a created task that is not listed leaves the selection alone, still runs its setup and says so", async () => {
    vi.mocked(worktreeCreate).mockResolvedValue(created());
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(worktreeRunHook).toHaveBeenCalled(), { timeout: 5000 });
    await settle();
    expect(dialog()).toBeNull();
    expect(selectedPath()).toBe("/r1");
    expect(vi.mocked(worktreeRunHook).mock.calls[0][1]).toBe(NEW);
    expect(useTerminalSessions().tabsFor(NEW)).toHaveLength(1);
    expect(errorLines()).toEqual([tw("newTaskUnlisted", NEW)]);
  });

  it("Enter while an input method is composing does not submit", async () => {
    await mountShell();
    await openDialog();
    await typeName("修复");
    nameInput().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
    await settle();
    expect(worktreeHooksTrust).not.toHaveBeenCalled();
    expect(dialog()).not.toBeNull();
  });

  it("the base line and the error are linked to the field", async () => {
    vi.mocked(worktreeCreate).mockRejectedValue(new Error("bad name"));
    await mountShell();
    await openDialog();
    const described = () => (nameInput().getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
    const base = dialog()!.querySelector<HTMLElement>(".ws-newtask__base")!;
    expect(described()).toEqual([base.id]);
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(dialog()!.querySelector("[role=alert]")).not.toBeNull(), { timeout: 5000 });
    const error = dialog()!.querySelector<HTMLElement>("[role=alert]")!;
    expect(described()).toEqual([base.id, error.id]);
    expect(nameInput().getAttribute("aria-invalid")).toBe("true");
  });

  it("closing the repository while the dialog is open closes the dialog", async () => {
    await mountShell();
    await openDialog();
    const tabs = useRepoTabs();
    tabs.closeTab(tabs.tabs.value.find((t) => t.path === "/r1")!.id);
    await settle();
    expect(dialog()).toBeNull();
  });

  it("a repository closed during the creation: nothing is selected, the setup still runs, and the user is told", async () => {
    listings["/r2"] = [entry("/r2", "dev", true)];
    useRepoTabs().openTab("/r2");
    let finish!: () => void;
    vi.mocked(worktreeCreate).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(created());
        }),
    );
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await settle();
    const tabs = useRepoTabs();
    tabs.closeTab(tabs.tabs.value.find((t) => t.path === "/r1")!.id);
    await settle();
    const before = useTasks().selected.value?.path;
    expect(before).toBe("/r2");
    finish();
    await vi.waitFor(() => expect(worktreeRunHook).toHaveBeenCalled(), { timeout: 5000 });
    await settle();
    expect(dialog()).toBeNull();
    expect(useTasks().selected.value?.path).toBe(before);
    expect(vi.mocked(worktreeRunHook).mock.calls[0][1]).toBe(NEW);
    expect(errorLines()).toEqual([tw("newTaskUnlisted", NEW)]);
  });

  it("include warnings and a setup that cannot start are both shown, each dismissible", async () => {
    vi.mocked(worktreeCreate).mockImplementation(async () => {
      listings["/r1"] = [...listings["/r1"], entry(NEW, "task/x", false)];
      return created({ warnings: [{ path: ".env", reason: "tracked", detail: null }] });
    });
    vi.mocked(worktreeRunHook).mockRejectedValue(new Error("spawn failed"));
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(errorLines()).toHaveLength(2), { timeout: 5000 });
    expect(errorLines()).toEqual([
      t("worktree.includeWarnings", ".env (tracked)"),
      t("worktree.setupStartFailed", "spawn failed"),
    ]);
    container.querySelector<HTMLElement>(".ws-error button")!.click();
    await settle();
    expect(errorLines()).toEqual([t("worktree.setupStartFailed", "spawn failed")]);
  });

  it("the new-task dialog opens with the workspace frame", async () => {
    await mountShell();
    await openDialog();
    expect(dialog()!.classList.contains("ws-modal")).toBe(true);
    expect(dialog()!.closest(".base-modal-overlay")!.classList.contains("ws-modal")).toBe(true);
  });

  it("Escape closes the dialog and creates nothing", async () => {
    await mountShell();
    await openDialog();
    await typeName("x");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle();
    expect(dialog()).toBeNull();
    expect(worktreeHooksTrust).not.toHaveBeenCalled();
  });

  it("asks before using a folder the repository's settings chose; Cancel leaves the dialog open", async () => {
    const dir = "/srv/elsewhere";
    vi.mocked(worktreeCreate).mockImplementation(async (_cwd, req) => {
      if (req.confirmedDir !== dir) throw new Error(`worktree-dir-unconfirmed: ${dir}`);
      listings["/r1"] = [...listings["/r1"], entry(NEW, "task/x", false)];
      return created();
    });
    const question = () => document.querySelector<HTMLElement>(`[role=alertdialog][aria-label="${t("worktree.dirTitle")}"]`);
    await mountShell();
    await openDialog();
    await typeName("x");
    createButton().click();
    await vi.waitFor(() => expect(question()).not.toBeNull(), { timeout: 5000 });
    expect(question()!.textContent).toContain(dir);
    question()!.querySelector<HTMLButtonElement>(".bm-btn--ghost")!.click();
    await settle();
    expect(question()).toBeNull();
    expect(dialog()).not.toBeNull();
    expect(worktreeCreate).toHaveBeenCalledTimes(1);

    createButton().click();
    await vi.waitFor(() => expect(question()).not.toBeNull(), { timeout: 5000 });
    question()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await vi.waitFor(() => expect(selectedPath()).toBe(NEW), { timeout: 5000 });
    expect(worktreeCreate).toHaveBeenLastCalledWith("/r1", { name: "x", kind: "task", confirmedDir: dir });
  });
});
