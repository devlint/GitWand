// @vitest-environment jsdom
/**
 * The workspace shell (sidebar + Session mode), mounted the way `main.ts`
 * mounts it: `createGitWandApp(WorkspaceShell)`. `utils/backend` is mocked
 * (no git behaviour is under test, only the shell's wiring): `/r1` lists two
 * worktrees, `/r2` one; `terminalOpen` hands out increasing session ids and
 * keeps each session's output and exit callbacks so a test can drive them.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { nextTick, type App } from "vue";

const h = vi.hoisted(() => ({
  nextSession: 100,
  outputs: new Map<number, (chunk: string) => void>(),
  exits: new Map<number, (code: number | null) => void>(),
  /** The live watcher's change callback, once started. */
  watch: null as null | ((ev: { kinds: string[]; paths: string[]; truncated: boolean }) => void),
  /** What happened, in order, when Settings closes. */
  order: [] as string[],
  /** isTauri() as the shell sees it (false: the browser, as dev:web). */
  tauri: false,
  /** Backend events listened to (`@tauri-apps/api/event`), by name. */
  listeners: new Map<string, () => void>(),
  unlisten: vi.fn(),
  /** useLaunchpadPrs().refresh, as the PR-activity poll calls it. */
  prRefresh: vi.fn(async (_repos: unknown) => {}),
  /** Where session 7 was located when the permission cards' `ready` settled ("pending" before). */
  locatedAtReady: "pending" as unknown,
  /** The `ready` the permission store was given. */
  permReady: null as Promise<unknown> | null,
}));

vi.mock("../../utils/backend", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../utils/backend")>();
  return {
    ...real,
    isTauri: () => h.tauri,
    setGitConfig: vi.fn(async () => {
      h.order.push("setGitConfig");
    }),
    repoOpenDialog: vi.fn(async () => null),
    repoAdmitListed: vi.fn(async () => ({ admitted: [], leftOut: [], noAnswer: [], sessionOnly: null })),
    repoAdmissionCheck: vi.fn(async (paths: string[]) => paths.map((path) => ({ path, state: "admitted" }))),
    registerBrowserFolderPicker: vi.fn(),
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    gitWorktreeList: vi.fn(),
    terminalOpen: vi.fn(),
    terminalAttach: vi.fn(async () => {}),
    terminalWrite: vi.fn(async () => {}),
    terminalResize: vi.fn(async () => {}),
    terminalClose: vi.fn(async () => {}),
    watchRepoStart: vi.fn(async (_cwd: string, onChange: NonNullable<typeof h.watch>) => {
      h.watch = onChange;
      return 1;
    }),
    watchRepoStop: vi.fn(async () => {}),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
    checkForUpdates: vi.fn(async () => null),
    fetchBetaUpdate: vi.fn(async () => null),
    installUpdate: vi.fn(async () => {}),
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
vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn(async (name: string, cb: () => void) => {
    h.listeners.set(name, cb);
    return h.unlisten;
  }),
}));
/** The forge layer of the PR-activity poll: records which repositories it is asked about. */
vi.mock("../../composables/useLaunchpadPrs", async () => {
  const { ref } = await import("vue");
  return { useLaunchpadPrs: () => ({ repos: ref([]), refresh: h.prRefresh }) };
});
vi.mock("../../utils/backend-pr", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend-pr")>()),
  ghCurrentUser: vi.fn(async () => "me"),
}));
vi.mock("../../composables/useSettings", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../composables/useSettings")>();
  return {
    ...real,
    refreshSettings: vi.fn(() => {
      h.order.push("refreshSettings");
      real.refreshSettings();
    }),
  };
});
/** Stands for the Settings panel: shows its `cwd`, asks through the injected "askConfirm" (as Hooks does), closes. */
vi.mock("../../components/SettingsPanel.vue", async () => {
  const { defineComponent, h: el, inject } = await import("vue");
  return {
    __esModule: true,
    default: defineComponent({
      props: { cwd: String, errorLog: Array },
      emits: ["close", "openUpdateModal"],
      setup(props, { emit }) {
        const ask = inject<(o: { title: string; message: string }) => Promise<boolean>>("askConfirm");
        return () =>
          el("div", { class: "settings-stub", "data-cwd": props.cwd, "data-log": String(props.errorLog?.length ?? 0) }, [
            el("button", {
              class: "settings-stub__ask",
              onClick: () => ask?.({ title: "Install hook?", message: "It edits .git/hooks" }).then((ok) => (h.order.push(`asked:${ok}`))),
            }),
            el("button", { class: "settings-stub__close", onClick: () => emit("close") }),
            el("button", {
              class: "settings-stub__update",
              onClick: () => emit("openUpdateModal", { version: "9.9.9", body: "", installMethod: "auto" }),
            }),
          ]);
      },
    }),
  };
});

/** The real permission store, recording what `locate(7)` says once its `ready` settles. */
vi.mock("../usePermissionRequests", async (importOriginal) => {
  const real = await importOriginal<typeof import("../usePermissionRequests")>();
  return {
    ...real,
    startPermissionRequests: (deps: Parameters<typeof real.startPermissionRequests>[0]) => {
      // Registered before the shell's own continuations: it runs the moment the cards are listed.
      const record = () => (h.locatedAtReady = deps.locate(7));
      h.permReady = deps.ready ?? null;
      deps.ready?.then(record, record);
      return real.startPermissionRequests(deps);
    },
  };
});

import { useRepoAdmission } from "../../composables/useRepoAdmission";
import WorkspaceShell from "../WorkspaceShell.vue";
import { createGitWandApp } from "../../bootstrap";
import { __resetTasksForTests, __setStartOnHomeForTests, useTasks } from "../useTasks";
import { MAX_TABS, useRepoTabs } from "../../composables/useRepoTabs";
import { sharedBotStore } from "../botStore";
import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { __resetOutputForTests } from "../../composables/terminalOutput";
import {
  checkForUpdates,
  gitWorktreeList,
  repoOpenDialog,
  registerBrowserFolderPicker,
  repoAdmissionCheck,
  repoAdmitListed,
  terminalAttach,
  terminalClose,
  terminalOpen,
  watchRepoStop,
  type WorktreeEntry,
} from "../../utils/backend";
import { t } from "../../composables/useI18n";
import { useFileExplorer, type FileTab } from "../../composables/useFileExplorer";
import { unsavedWork } from "../../utils/unsavedWork";
import { reportSessionOnly } from "../../utils/sessionOnly";
import { switchInterface } from "../../utils/interfaceSwitchAction";
import { IS_MAC } from "../../utils/platform";
import { tw } from "../../utils/workspaceStrings";

const FEAT = "/wt/r1-feat";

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

/** The linked worktree is listed first: the sidebar still puts main first. */
const LISTINGS: Record<string, WorktreeEntry[]> = {
  "/r1": [entry(FEAT, "feat", false), entry("/r1", "main", true)],
  "/r2": [entry("/r2", "dev", true)],
  "/r3": [entry("/r3", "trunk", true), entry("/wt/r3-x", "x", false)],
};

let frames: FrameRequestCallback[] = [];
function paint() {
  const run = frames;
  frames = [];
  for (const f of run) f(0);
}

let app: App | null = null;
let container: HTMLElement;

function openRepos(paths: string[]) {
  const repoTabs = useRepoTabs();
  for (const t of [...repoTabs.tabs.value]) repoTabs.closeTab(t.id);
  for (const p of paths) repoTabs.openTab(p);
}

beforeEach(() => {
  __resetTasksForTests();
  // These tests start on a task (the launch on the home: WorkspaceHome.test.ts).
  __setStartOnHomeForTests(false);
  __resetForTests();
  __resetOutputForTests();
  vi.clearAllMocks();
  localStorage.clear();
  h.outputs.clear();
  h.exits.clear();
  h.watch = null;
  h.order = [];
  h.tauri = false;
  h.listeners.clear();
  h.locatedAtReady = "pending";
  vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => LISTINGS[cwd] ?? []);
  vi.mocked(terminalOpen).mockImplementation(async (_cwd, opts, onOutput) => {
    const id = h.nextSession++;
    h.outputs.set(id, onOutput);
    if (opts.onExit) h.exits.set(id, opts.onExit);
    return id;
  });
  openRepos(["/r1", "/r2"]);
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
  // The body is a lazy chunk of the shell, as are the terminal surfaces.
  await vi.waitFor(() => expect(container.querySelector(".ws-body")).not.toBeNull(), { timeout: 5000 });
  await settle();
}

const groups = () => [...container.querySelectorAll<HTMLElement>(".ws-group")];
const group = (repo: string) => container.querySelector<HTMLElement>(`.ws-group[data-repo="${repo}"]`)!;
const rows = (el: ParentNode = container) => [...el.querySelectorAll<HTMLElement>(".ws-row")];
const row = (path: string) => container.querySelector<HTMLElement>(`.ws-row[data-path="${path}"]`)!;
const rowLabel = (el: HTMLElement) => el.querySelector(".ws-row__label")!.textContent!.trim();
const surface = (path: string) => container.querySelector<HTMLElement>(`.tp-surface[data-scope="${path}"]`);
const selectedPath = () => container.querySelector<HTMLElement>('.ws-row[aria-current="true"]')?.dataset.path;
const centre = () => container.querySelector<HTMLElement>(".ws-centre")!;

async function select(path: string) {
  row(path).click();
  await settle();
}

async function launchShell() {
  const path = selectedPath()!;
  container.querySelector<HTMLElement>('.ws-launcher [data-launch="shell"]')!.click();
  await vi.waitFor(() => expect(surface(path)?.querySelector(".tp__host")).toBeTruthy(), { timeout: 5000 });
  await settle();
}

const taskKey = (): KeyboardEventInit =>
  IS_MAC
    ? { key: "ArrowDown", metaKey: true, altKey: true, bubbles: true, cancelable: true }
    : { key: "ArrowDown", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true };
const termKey = (): KeyboardEventInit => ({ key: "t", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true });

describe("WorkspaceShell", () => {
  it("lists a row per worktree under its repository, main first", async () => {
    await mountShell();
    expect(groups().map((g) => g.querySelector(".ws-group__name")!.textContent!.trim())).toEqual(["r1", "r2"]);
    expect(rows(group("/r1")).map(rowLabel)).toEqual(["main", "feat"]);
    expect(rows(group("/r2")).map(rowLabel)).toEqual(["dev"]);
    expect(selectedPath()).toBe("/r1");
  });

  it("an access that could not be saved is said, at the start and later", async () => {
    reportSessionOnly("disk full");
    await mountShell();
    const lines = () => [...container.querySelectorAll(".ws-error")].map((e) => e.textContent!);
    expect(lines().join()).toContain(t("repoAccess.sessionOnly", "disk full"));
    reportSessionOnly("read-only volume");
    await settle();
    expect(lines().join()).toContain(t("repoAccess.sessionOnly", "read-only volume"));
  });

  it("no repository: an empty state with Open repository as its one primary", async () => {
    openRepos([]);
    await mountShell();
    const empty = centre().querySelector(".ws-empty.ws-centre__norepo")!;
    expect(empty).not.toBeNull();
    expect(empty.querySelector(".ws-empty__line")!.textContent).toBe(tw("noRepoLine"));
    expect(empty.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
    expect(empty.querySelector("svg.gw-illustration, .gw-illustration")).toBeNull();
  });

  it("with no repository open, the centre holds only the open-repository action and no sidebar row", async () => {
    openRepos([]);
    await mountShell();
    expect(rows()).toHaveLength(0);
    const buttons = [...centre().querySelectorAll("button")];
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent!.trim()).toBe(tw("openRepo"));
    expect(centre().querySelector(".ws-launcher")).toBeNull();
  });

  it("a task with no session shows the launcher and opens no terminal", async () => {
    await mountShell();
    await select(FEAT);
    expect(selectedPath()).toBe(FEAT);
    expect(centre().querySelector(".ws-launcher")).not.toBeNull();
    expect(container.querySelector(".tp-surface")).toBeNull();
    expect(terminalOpen).not.toHaveBeenCalled();
  });

  it("the launcher's shell button opens a session in the task's worktree", async () => {
    await mountShell();
    await select(FEAT);
    await launchShell();
    expect(terminalOpen).toHaveBeenCalledTimes(1);
    expect(vi.mocked(terminalOpen).mock.calls[0][0]).toBe(FEAT);
    expect(vi.mocked(terminalOpen).mock.calls[0][1].agent).toBeUndefined();
    expect(useTerminalSessions().tabsFor(FEAT)).toHaveLength(1);
    expect(surface(FEAT)).not.toBeNull();
    expect(centre().querySelector(".ws-launcher")).toBeNull();
  });

  it("sessions keep running across a task switch and the first task's surface stays mounted, hidden", async () => {
    await mountShell();
    await launchShell();
    const a = surface("/r1")!;
    expect(a).not.toBeNull();
    await select(FEAT);
    expect(surface("/r1")).toBe(a);
    expect(a.style.display).toBe("none");
    expect(centre().querySelector(".ws-launcher")).not.toBeNull();
    await select("/r1");
    expect(surface("/r1")).toBe(a);
    expect(a.style.display).toBe("");
    expect(terminalClose).not.toHaveBeenCalled();
    expect(useTerminalSessions().tabsFor("/r1")[0].alive).toBe(true);
  });

  it("output to a task that is not selected lights its unread dot; selecting it clears the dot", async () => {
    await mountShell();
    await launchShell();
    const sessionId = useTerminalSessions().tabsFor("/r1")[0].sessionId;
    await select(FEAT);
    expect(row("/r1").querySelector(".ws-row__unread")).toBeNull();
    h.outputs.get(sessionId)!("build done\r\n");
    await settle();
    expect(row("/r1").querySelector(".ws-row__unread")).not.toBeNull();
    await select("/r1");
    expect(row("/r1").querySelector(".ws-row__unread")).toBeNull();
    expect(useTerminalSessions().tabsFor("/r1")[0].hasUnread).toBe(false);
  });

  it("the live count on a row follows the task's alive tabs", async () => {
    await mountShell();
    await launchShell();
    container.querySelector<HTMLElement>(".tp__new")!.click();
    await settle();
    container.querySelector<HTMLElement>(".tp__menu-item")!.click();
    await settle();
    const live = () => row("/r1").querySelector(".ws-row__live")?.textContent?.trim();
    expect(live()).toBe("2");
    const [first, second] = useTerminalSessions().tabsFor("/r1");
    h.exits.get(first.sessionId)!(0);
    await settle();
    expect(live()).toBe("1");
    h.exits.get(second.sessionId)!(0);
    await settle();
    expect(live()).toBeUndefined();
  });

  it("Cmd+Alt+ArrowDown (mac) selects the next task even when a terminal has focus", async () => {
    await mountShell();
    await launchShell();
    const host = surface("/r1")!.querySelector<HTMLElement>(".tp__host")!;
    host.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(useTerminalSessions().terminalFocused.value).toBe(true);
    const ev = new KeyboardEvent("keydown", taskKey());
    host.dispatchEvent(ev);
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    expect(selectedPath()).toBe(FEAT);
  });

  it("Cmd+T with the terminal focused opens a tab in the selected task, not in another", async () => {
    await mountShell();
    await launchShell();
    await select(FEAT);
    await launchShell();
    const host = surface(FEAT)!.querySelector<HTMLElement>(".tp__host")!;
    host.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    host.dispatchEvent(new KeyboardEvent("keydown", termKey()));
    await settle();
    const s = useTerminalSessions();
    expect(s.tabsFor(FEAT)).toHaveLength(2);
    expect(s.tabsFor("/r1")).toHaveLength(1);
    const calls = vi.mocked(terminalOpen).mock.calls;
    expect(calls[calls.length - 1][0]).toBe(FEAT);
  });

  it("Cmd+W with a terminal focused closes the selected task's active tab, and only that one", async () => {
    await mountShell();
    await launchShell();
    await select(FEAT);
    await launchShell();
    const host = surface(FEAT)!.querySelector<HTMLElement>(".tp__host")!;
    host.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    host.dispatchEvent(new KeyboardEvent("keydown", termKey()));
    await settle();
    const s = useTerminalSessions();
    expect(s.tabsFor(FEAT)).toHaveLength(2);
    const ev = new KeyboardEvent("keydown", { key: "w", metaKey: true, bubbles: true, cancelable: true });
    host.dispatchEvent(ev);
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    expect(s.tabsFor(FEAT)).toHaveLength(1);
    expect(s.tabsFor("/r1")).toHaveLength(1);
  });

  it("two Cmd+W presses in quick succession in a focused terminal close two tabs", async () => {
    await mountShell();
    await launchShell();
    const host = surface("/r1")!.querySelector<HTMLElement>(".tp__host")!;
    host.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    host.dispatchEvent(new KeyboardEvent("keydown", termKey()));
    await settle();
    host.dispatchEvent(new KeyboardEvent("keydown", termKey()));
    await settle();
    const s = useTerminalSessions();
    expect(s.tabsFor("/r1")).toHaveLength(3);
    const w = () => new KeyboardEvent("keydown", { key: "w", metaKey: true, bubbles: true, cancelable: true });
    host.dispatchEvent(w());
    host.dispatchEvent(w());
    await settle();
    expect(s.tabsFor("/r1")).toHaveLength(1);
  });

  it("next task from a worktree listed under two repositories reaches every row", async () => {
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) =>
      cwd === "/r2" ? [entry("/r2", "dev", true), entry(FEAT, "feat", false)] : LISTINGS[cwd] ?? [],
    );
    await mountShell();
    const current = () => {
      const r = container.querySelector<HTMLElement>('.ws-row[aria-current="true"]')!;
      return `${r.closest(".ws-group")!.getAttribute("data-repo")}:${r.dataset.path}`;
    };
    expect(current()).toBe("/r1:/r1");
    const seen: string[] = [];
    for (let i = 0; i < 4; i++) {
      window.dispatchEvent(new KeyboardEvent("keydown", taskKey()));
      await settle();
      seen.push(current());
    }
    expect(seen).toEqual([`/r1:${FEAT}`, "/r2:/r2", `/r2:${FEAT}`, "/r1:/r1"]);
  });

  it("Cmd+W with the focus on a task row closes nothing, and the key does not reach the native menu", async () => {
    await mountShell();
    await launchShell();
    const r = row("/r1");
    r.focus();
    r.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(useTerminalSessions().terminalFocused.value).toBe(false);
    const ev = new KeyboardEvent("keydown", { key: "w", metaKey: true, bubbles: true, cancelable: true });
    r.dispatchEvent(ev);
    await settle();
    expect(ev.defaultPrevented).toBe(true);
    expect(useTerminalSessions().tabsFor("/r1")).toHaveLength(1);
    expect(terminalClose).not.toHaveBeenCalled();
  });

  describe("keyboard focus follows the shown task", () => {
    const input = (path: string) => surface(path)?.querySelector<HTMLElement>(".gw-vt-input") ?? null;
    const inSurface = (path: string) => !!surface(path)?.contains(document.activeElement);

    it("starting a session from the launcher focuses its terminal", async () => {
      await mountShell();
      await launchShell();
      expect(input("/r1")).not.toBeNull();
      expect(document.activeElement).toBe(input("/r1"));
      expect(useTerminalSessions().terminalFocused.value).toBe(true);
    });

    it("a keyboard task switch takes focus out of the hidden terminal and into the shown one", async () => {
      await mountShell();
      await launchShell();
      await select(FEAT);
      await launchShell();
      await select("/r1");
      expect(inSurface("/r1")).toBe(true);
      input("/r1")!.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
      // /r1 → FEAT with the chord, from /r1's focused terminal.
      input("/r1")!.dispatchEvent(new KeyboardEvent("keydown", taskKey()));
      await settle();
      expect(selectedPath()).toBe(FEAT);
      expect(inSurface("/r1")).toBe(false);
      expect(document.activeElement).toBe(input(FEAT));
      expect(useTerminalSessions().terminalFocused.value).toBe(true);
    });

    /** /r1 with two shell tabs, the second active and focused. */
    async function twoTabs() {
      await mountShell();
      await launchShell();
      const host = surface("/r1")!.querySelector<HTMLElement>(".tp__host")!;
      host.dispatchEvent(new KeyboardEvent("keydown", termKey()));
      await settle();
      const s = useTerminalSessions();
      expect(s.tabsFor("/r1")).toHaveLength(2);
      const inputs = () => [...surface("/r1")!.querySelectorAll<HTMLElement>(".gw-vt-input")];
      expect(document.activeElement).toBe(inputs()[1]);
      return { s, inputs };
    }
    const key = (k: string): KeyboardEventInit => ({ key: k, metaKey: true, ctrlKey: true, bubbles: true, cancelable: true });

    it("switching tab with Cmd/Ctrl+1–9 focuses the tab that becomes active", async () => {
      const { inputs } = await twoTabs();
      (document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent("keydown", key("1")));
      await settle();
      expect(document.activeElement).toBe(inputs()[0]);
    });

    it("clicking a tab focuses its terminal", async () => {
      const { inputs } = await twoTabs();
      surface("/r1")!.querySelectorAll<HTMLElement>(".tp__tab")[0].click();
      await settle();
      expect(document.activeElement).toBe(inputs()[0]);
    });

    it("closing the active tab with Cmd/Ctrl+W focuses the tab that becomes active", async () => {
      const { s, inputs } = await twoTabs();
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "w", metaKey: true, bubbles: true, cancelable: true }),
      );
      await settle();
      expect(s.tabsFor("/r1")).toHaveLength(1);
      expect(document.activeElement).toBe(inputs()[0]);
      expect(s.terminalFocused.value).toBe(true);
    });

    it("closing the search bar with Escape gives the focus back to the active terminal", async () => {
      const { inputs } = await twoTabs();
      (document.activeElement as HTMLElement).dispatchEvent(
        new KeyboardEvent("keydown", { key: "f", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true }),
      );
      await settle();
      const field = surface("/r1")!.querySelector<HTMLInputElement>(".tp__search-input")!;
      expect(document.activeElement).toBe(field);
      field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      await settle();
      expect(surface("/r1")!.querySelector(".tp__search-input")).toBeNull();
      expect(document.activeElement).toBe(inputs()[1]);
    });

    it("the rename field keeps its focus while the active tab changes", async () => {
      const { s } = await twoTabs();
      const tabEl = surface("/r1")!.querySelectorAll<HTMLElement>(".tp__tab")[1];
      tabEl.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
      await settle();
      const rename = surface("/r1")!.querySelector<HTMLInputElement>(".tp__rename")!;
      rename.focus();
      s.setActive("/r1", s.tabsFor("/r1")[0].id);
      await settle();
      expect(document.activeElement).toBe(rename);
    });

    it("a switch while a dialog is open leaves the focus where it is", async () => {
      await mountShell();
      await launchShell();
      await select(FEAT);
      await launchShell();
      const dlg = document.createElement("div");
      dlg.setAttribute("role", "dialog");
      const field = document.createElement("input");
      dlg.appendChild(field);
      document.body.appendChild(dlg);
      field.focus();
      useTasks().select("/r1");
      await settle();
      expect(selectedPath()).toBe("/r1");
      expect(document.activeElement).toBe(field);
    });

    it("a switch while a text field outside the terminals has focus does not take it", async () => {
      await mountShell();
      await launchShell();
      await select(FEAT);
      await launchShell();
      const field = document.createElement("input");
      document.body.appendChild(field);
      field.focus();
      useTasks().select("/r1");
      await settle();
      expect(document.activeElement).toBe(field);
    });
  });

  it("closing a repository with live sessions asks first; confirming closes them and removes the group", async () => {
    await mountShell();
    await select("/r2");
    await launchShell();
    const sessionId = useTerminalSessions().tabsFor("/r2")[0].sessionId;
    group("/r2").querySelector<HTMLElement>(`[aria-label="${tw("closeRepoNamed", "r2")}"]`)!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>("[role=alertdialog]");
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain(tw("preview.sessionsWarningOne"));
    expect(group("/r2")).not.toBeNull();
    expect(terminalClose).not.toHaveBeenCalled();
    dialog!.querySelector<HTMLElement>(".bm-btn--danger")!.click();
    await settle();
    expect(document.querySelector("[role=alertdialog]")).toBeNull();
    expect(group("/r2")).toBeNull();
    expect(useRepoTabs().tabs.value.map((t) => t.path)).toEqual(["/r1"]);
    expect(terminalClose).toHaveBeenCalledWith(sessionId);
    expect(useTerminalSessions().tabsFor("/r2")).toHaveLength(0);
  });

  it("back to classic with live sessions asks first; cancelling leaves the setting and the sessions untouched", async () => {
    await mountShell();
    await launchShell();
    const storedBefore = localStorage.getItem("gitwand-settings");
    container.querySelector<HTMLElement>('[data-interface="classic"]')!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>("[role=alertdialog]");
    expect(dialog).not.toBeNull();
    expect(dialog!.querySelector(".bm-btn--danger")!.textContent!.trim()).toBe(tw("preview.reload"));
    dialog!.querySelector<HTMLElement>(".bm-btn--ghost")!.click();
    await settle();
    expect(document.querySelector("[role=alertdialog]")).toBeNull();
    expect(switchInterface).not.toHaveBeenCalled();
    expect(localStorage.getItem("gitwand-settings")).toBe(storedBefore);
    expect(useTerminalSessions().liveCount()).toBe(1);
    expect(terminalClose).not.toHaveBeenCalled();
  });

  it("back to classic with no live session switches at once", async () => {
    await mountShell();
    container.querySelector<HTMLElement>('[data-interface="classic"]')!.click();
    await settle();
    expect(document.querySelector("[role=alertdialog]")).toBeNull();
    expect(switchInterface).toHaveBeenCalledWith(false, "workspace");
  });

  it("a failing worktree listing shows the repository with one row carrying the error", async () => {
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => {
      if (cwd === "/r2") throw new Error("not a git repository");
      return LISTINGS[cwd] ?? [];
    });
    await mountShell();
    const r2 = rows(group("/r2"));
    expect(r2).toHaveLength(1);
    expect(r2[0].querySelector(".ws-row__warn")).not.toBeNull();
    r2[0].dispatchEvent(new MouseEvent("mouseenter"));
    expect(document.querySelector(".gw-tooltip")?.textContent).toContain("not a git repository");
  });
});

describe("WorkspaceShell — sessions from before a reload", () => {
  const info = (id: number, cwd: string, kind: string, alive = true) => ({
    id, cwd, kind, alive, exitCode: alive ? null : 0, cols: 80, rows: 24,
  });

  it("adopts a live unclaimed session whose cwd is a task's path, and only that one", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([
      info(7, FEAT, "codex"),
      info(8, `${FEAT}/src`, "shell"),
      info(9, "/r2", "claude", false),
    ]);
    await mountShell();
    await vi.waitFor(() => expect(s.tabsFor(FEAT)).toHaveLength(1));
    expect(s.tabsFor(FEAT)[0]).toMatchObject({ type: "codex", sessionId: 7, agentSeen: "codex" });
    expect(vi.mocked(terminalAttach).mock.calls.map((c) => c[0])).toEqual([7]);
    // A subfolder of a task and an ended session stay for the notice.
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([8, 9]);
    expect(s.tabsFor("/r2")).toHaveLength(0);
    expect(terminalOpen).not.toHaveBeenCalled();
  });

  it("adopts a session that becomes unclaimed after the tasks are listed", async () => {
    await mountShell();
    const s = useTerminalSessions();
    s.setUnclaimed([info(11, "/r2", "shell")]);
    await vi.waitFor(() => expect(s.tabsFor("/r2")).toHaveLength(1));
    expect(s.tabsFor("/r2")[0]).toMatchObject({ type: "shell", sessionId: 11, readOnly: false });
    expect(s.unclaimed.value).toEqual([]);
  });

  it("the permission cards are listed only once the first adoption pass has listed its tabs", async () => {
    const s = useTerminalSessions();
    let restore: () => void = () => {};
    s.beginRestore(new Promise<void>((r) => (restore = r)));
    s.setUnclaimed([info(7, FEAT, "claude")]);
    await mountShell();
    expect(h.locatedAtReady).toBe("pending");
    // Not the restore itself: the cards wait for the pass that follows it,
    // whatever order the continuations on the restore were registered in.
    expect(h.permReady).not.toBe(s.whenRestored());
    restore();
    await settle();
    const tab = s.tabsFor(FEAT).find((t) => t.sessionId === 7)!;
    expect(h.locatedAtReady).toEqual({ scope: FEAT, tabId: tab.id });
  });

  it("the cards also wait for the first listing when the restore settles first", async () => {
    let list: () => void = () => {};
    const held = new Promise<void>((r) => (list = r));
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => {
      if (cwd === "/r1") await held;
      return LISTINGS[cwd] ?? [];
    });
    const s = useTerminalSessions();
    // No restore begun: it has settled already.
    s.setUnclaimed([info(7, FEAT, "claude")]);
    await mountShell();
    expect(h.locatedAtReady).toBe("pending");
    expect(s.tabsFor(FEAT)).toHaveLength(0);
    list();
    await vi.waitFor(() => expect(h.locatedAtReady).not.toBe("pending"));
    const tab = s.tabsFor(FEAT).find((t) => t.sessionId === 7)!;
    expect(h.locatedAtReady).toEqual({ scope: FEAT, tabId: tab.id });
  });

  it("a listing that never returns holds the cards back only up to the cap", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"], shouldAdvanceTime: true });
    try {
      vi.mocked(gitWorktreeList).mockImplementation((cwd: string) =>
        cwd === "/r2" ? new Promise(() => {}) : Promise.resolve(LISTINGS[cwd] ?? []),
      );
      useTerminalSessions().setUnclaimed([info(7, FEAT, "claude")]);
      await mountShell();
      expect(h.locatedAtReady).toBe("pending");
      await vi.advanceTimersByTimeAsync(5_000);
      await vi.waitFor(() => expect(h.locatedAtReady).not.toBe("pending"));
      // /r1 was listed meanwhile: its session was adopted by the first pass.
      expect(h.locatedAtReady).toMatchObject({ scope: FEAT });
    } finally {
      vi.useRealTimers();
    }
  });

  it("a workspace unmounted while the restore is pending adopts nothing", async () => {
    const s = useTerminalSessions();
    let restore: () => void = () => {};
    s.beginRestore(new Promise<void>((r) => (restore = r)));
    s.setUnclaimed([info(7, FEAT, "codex")]);
    await mountShell();
    app!.unmount();
    app = null;
    restore();
    await settle();
    expect(terminalAttach).not.toHaveBeenCalled();
    expect(s.tabsFor(FEAT)).toHaveLength(0);
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([7]);
  });

  it("tasks and unclaimed sessions changing together adopt each session once", async () => {
    const s = useTerminalSessions();
    let restore: () => void = () => {};
    s.beginRestore(new Promise<void>((r) => (restore = r)));
    await mountShell();
    // The same tick: a repository is opened (its tasks listed later) and the
    // unclaimed list changes; then it changes again with the listing.
    useRepoTabs().openTab("/r3");
    s.setUnclaimed([info(7, FEAT, "codex"), info(12, "/wt/r3-x", "shell")]);
    await settle();
    s.setUnclaimed([...s.unclaimed.value]);
    restore();
    await vi.waitFor(() => expect(s.tabsFor("/wt/r3-x")).toHaveLength(1));
    await settle();
    expect(vi.mocked(terminalAttach).mock.calls.map((c) => c[0]).sort()).toEqual([12, 7].sort());
    expect(s.tabsFor(FEAT)).toHaveLength(1);
    expect(s.unclaimed.value).toEqual([]);
  });

  it("a session waits for its repository to be listed, then is adopted", async () => {
    const s = useTerminalSessions();
    s.setUnclaimed([info(12, "/wt/r3-x", "codex")]);
    await mountShell();
    expect(s.unclaimed.value.map((i) => i.id)).toEqual([12]);
    expect(terminalAttach).not.toHaveBeenCalled();
    useRepoTabs().openTab("/r3");
    await vi.waitFor(() => expect(s.tabsFor("/wt/r3-x")).toHaveLength(1));
    expect(s.tabsFor("/wt/r3-x")[0]).toMatchObject({ type: "codex", sessionId: 12 });
    expect(s.unclaimed.value).toEqual([]);
  });
});

describe("WorkspaceShell — Cmd+Shift+G", () => {
  const activate = () => h.listeners.get("global-shortcut-activate")!();

  it("with no repository open, the global shortcut runs the workspace's open-a-repository flow", async () => {
    h.tauri = true;
    openRepos([]);
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
    await mountShell();
    await vi.waitFor(() => expect(h.listeners.has("global-shortcut-activate")).toBe(true));
    activate();
    await vi.waitFor(() => expect(group("/r3")).not.toBeNull());
    await settle();
    expect(repoOpenDialog).toHaveBeenCalledTimes(1);
    expect(repoOpenDialog).toHaveBeenCalledWith("repo", "en", undefined);
    // The state of the folder just opened is read again.
    expect(vi.mocked(repoAdmissionCheck).mock.calls.some(([paths]) => paths.includes("/r3"))).toBe(true);
    await vi.waitFor(() => expect(selectedPath()).toBe("/r3"));
  });

  it("with a repository open, it only brings the window forward (the backend does): nothing is picked", async () => {
    h.tauri = true;
    await mountShell();
    await vi.waitFor(() => expect(h.listeners.has("global-shortcut-activate")).toBe(true));
    activate();
    await settle();
    expect(repoOpenDialog).not.toHaveBeenCalled();
  });

  it("stops listening on unmount", async () => {
    h.tauri = true;
    await mountShell();
    await vi.waitFor(() => expect(h.listeners.has("global-shortcut-activate")).toBe(true));
    app!.unmount();
    app = null;
    expect(h.unlisten).toHaveBeenCalledTimes(1);
  });

  it("does not listen in the browser", async () => {
    await mountShell();
    expect(h.listeners.size).toBe(0);
  });
});

describe("WorkspaceShell — PR activity notifications", () => {
  afterEach(() => vi.useRealTimers());

  it("polls the open repositories' PRs every 60 s while mounted, and stops on unmount", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mountShell();
    h.prRefresh.mockClear();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.prRefresh).toHaveBeenCalledTimes(1);
    expect(h.prRefresh.mock.calls[0][0]).toEqual([
      { path: "/r1", name: "r1" },
      { path: "/r2", name: "r2" },
    ]);
    app!.unmount();
    app = null;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.prRefresh).toHaveBeenCalledTimes(1);
  });

  it("reads them at launch, with notifications off too", async () => {
    const { useSettings } = await import("../../composables/useSettings");
    const { settings } = useSettings();
    const level = settings.value.notificationLevel;
    settings.value.notificationLevel = "none";
    try {
      h.prRefresh.mockClear();
      await mountShell();
      await vi.waitFor(() => expect(h.prRefresh).toHaveBeenCalledTimes(1));
      await settle();
      expect(h.prRefresh).toHaveBeenCalledTimes(1);
    } finally {
      settings.value.notificationLevel = level;
    }
  });

  it("Settings gets the app log, where the notifications are written", async () => {
    const { useLogs } = await import("../../composables/useLogs");
    useLogs().clear();
    useLogs().log("info", "r1: PR #1 opened", "notifications");
    await mountShell();
    container.querySelector<HTMLElement>(".ws-sidebar__settings")!.click();
    await vi.waitFor(() => expect(container.querySelector(".settings-stub")).not.toBeNull(), { timeout: 5000 });
    expect(container.querySelector(".settings-stub")!.getAttribute("data-log")).toBe("1");
  });
});

describe("WorkspaceShell — update check", () => {
  const updateModal = () => document.querySelector(`[aria-label="${t("update.title", "9.9.9")}"]`);

  afterEach(() => vi.useRealTimers());

  it("checks for updates 5 s after it starts and shows the update modal when one is found", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(checkForUpdates).mockResolvedValueOnce({ version: "9.9.9", body: "", installMethod: "auto" });
    await mountShell();
    expect(checkForUpdates).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(updateModal()).not.toBeNull(), { timeout: 5000 });
  });

  it("no update found shows nothing", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await mountShell();
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(checkForUpdates).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".um-hero")).toBeNull();
  });

  it("Settings' update button opens the update modal", async () => {
    await mountShell();
    container.querySelector<HTMLElement>(".ws-sidebar__settings")!.click();
    await vi.waitFor(() => expect(container.querySelector(".settings-stub")).not.toBeNull(), { timeout: 5000 });
    container.querySelector<HTMLElement>(".settings-stub__update")!.click();
    await vi.waitFor(() => expect(updateModal()).not.toBeNull(), { timeout: 5000 });
  });
});

describe("WorkspaceShell — review follow-ups", () => {
  /** A listing that answers when the test says so. */
  function heldListings() {
    const release = new Map<string, () => void>();
    vi.mocked(gitWorktreeList).mockImplementation(
      (cwd: string) =>
        new Promise((resolve) => {
          release.set(cwd, () => resolve(LISTINGS[cwd] ?? []));
        }),
    );
    return release;
  }

  async function mountHeld() {
    container = document.createElement("div");
    document.body.appendChild(container);
    app = createGitWandApp(WorkspaceShell);
    app.mount(container);
    await vi.waitFor(() => expect(container.querySelector(".ws-body")).not.toBeNull(), { timeout: 5000 });
    await settle();
  }

  const listCalls = (cwd: string) => vi.mocked(gitWorktreeList).mock.calls.filter((c) => c[0] === cwd).length;

  it("before the first listings return, each open repository shows a loading group and the centre a loading state", async () => {
    const release = heldListings();
    await mountHeld();
    expect(groups().map((g) => g.dataset.repo)).toEqual(["/r1", "/r2"]);
    expect(group("/r1").querySelector(".ws-group__loading")?.textContent?.trim()).toBe(tw("loadingTasks"));
    expect(rows()).toHaveLength(0);
    const loading = centre().querySelector(".ws-centre__loading");
    expect(loading?.textContent?.trim()).toBe(tw("loadingTasks"));
    expect(centre().querySelectorAll("button")).toHaveLength(0);
    release.get("/r1")!();
    await settle();
    expect(rows(group("/r1")).map(rowLabel)).toEqual(["main", "feat"]);
    expect(group("/r1").querySelector(".ws-group__loading")).toBeNull();
    expect(group("/r2").querySelector(".ws-group__loading")).not.toBeNull();
    expect(centre().querySelector(".ws-centre__loading")).toBeNull();
    expect(centre().querySelector(".ws-launcher")).not.toBeNull();
  });

  it("a repository still loading can be closed from its group", async () => {
    heldListings();
    await mountHeld();
    group("/r2").querySelector<HTMLElement>(`[aria-label="${tw("closeRepoNamed", "r2")}"]`)!.click();
    await settle();
    expect(useRepoTabs().tabs.value.map((t) => t.path)).toEqual(["/r1"]);
    expect(group("/r2")).toBeNull();
  });

  describe("a repository whose folder may not be used", () => {
    /** The folders the backend refuses; everything else is open. */
    const refused = new Map<string, "not-opened" | "missing" | "not-a-repository" | "away">();
    const notice = (repo: string) => group(repo).querySelector<HTMLElement>(".ws-blocked");
    beforeEach(() => {
      refused.clear();
      vi.mocked(repoAdmissionCheck).mockImplementation(async (paths) =>
        paths.map((path) => {
          const state = refused.get(path) ?? "admitted";
          if (state === "away") throw new Error("IPC timeout");
          return { path, state: state as "admitted" };
        }),
      );
    });
    afterEach(async () => {
      vi.mocked(repoAdmissionCheck).mockImplementation(async (paths) => paths.map((path) => ({ path, state: "admitted" })));
      // The states outlive a mount, a folder picked in vain too.
      await useRepoAdmission().refresh(["/r1", "/r2"]);
    });

    it("is not listed, keeps its group, and opens in place", async () => {
      refused.set("/r2", "not-opened");
      await mountShell();
      expect(listCalls("/r2")).toBe(0);
      expect(notice("/r2")!.textContent).toContain(t("repoAccess.notOpened"));
      vi.mocked(repoOpenDialog).mockImplementationOnce(async () => {
        refused.delete("/r2");
        return { path: "/r2", registered: true, sessionOnly: null };
      });
      notice("/r2")!.querySelector<HTMLElement>("button")!.click();
      await vi.waitFor(() => expect(rows(group("/r2"))).not.toHaveLength(0));
      expect(repoOpenDialog).toHaveBeenLastCalledWith("repo", "en", "/r2");
      expect(notice("/r2")).toBeNull();
    });

    it("a restored submodule where git would find another repository is not listed, and says so", async () => {
      localStorage.setItem("gitwand-submodule-tabs", JSON.stringify([["/r2", { repo: "/", path: "r2" }]]));
      const look = vi.spyOn(await import("../../utils/backend"), "gitCheckEmbeddedRepo").mockResolvedValue("refused");
      try {
        await mountShell();
        expect(look).toHaveBeenCalledWith("/", "r2", true);
        expect(listCalls("/r1")).toBeGreaterThan(0);
        expect(listCalls("/r2")).toBe(0);
        expect(notice("/r2")!.textContent).toContain(t("repoAccess.refused"));
        vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r2", registered: true, sessionOnly: null });
        notice("/r2")!.querySelector<HTMLElement>("button")!.click();
        await vi.waitFor(() => expect(rows(group("/r2"))).not.toHaveLength(0));
      } finally {
        look.mockRestore();
      }
    });

    it("a restored submodule not initialized is listed by itself once it is", async () => {
      localStorage.setItem("gitwand-submodule-tabs", JSON.stringify([["/r2", { repo: "/", path: "r2" }]]));
      const look = vi.spyOn(await import("../../utils/backend"), "gitCheckEmbeddedRepo").mockResolvedValue("not-initialized");
      try {
        await mountShell();
        expect(notice("/r2")!.textContent).toContain(t("repoAccess.notInitialized"));
        look.mockResolvedValue("ok");
        await vi.waitFor(() => expect(rows(group("/r2"))).not.toHaveLength(0), 8_000);
      } finally {
        look.mockRestore();
        localStorage.removeItem("gitwand-submodule-tabs");
      }
    }, 15_000);

    it("another folder picked opens that one, and leaves it as it was", async () => {
      refused.set("/r2", "not-opened");
      await mountShell();
      vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
      notice("/r2")!.querySelector<HTMLElement>("button")!.click();
      await vi.waitFor(() => expect(rows(group("/r3"))).not.toHaveLength(0));
      expect(notice("/r2")).not.toBeNull();
    });

    it("picked in vain: says there is no repository, and offers Open no more", async () => {
      refused.set("/r2", "not-opened");
      await mountShell();
      vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r2", registered: false, sessionOnly: null });
      notice("/r2")!.querySelector<HTMLElement>("button")!.click();
      await vi.waitFor(() => expect(notice("/r2")!.textContent).toContain(t("repoAccess.notARepository")));
      expect(notice("/r2")!.querySelector("button")).toBeNull();
    });

    it("alone and off the home, the centre says why instead of loading for ever", async () => {
      refused.set("/r2", "not-opened");
      openRepos(["/r2"]);
      await mountShell();
      await vi.waitFor(() => expect(centre().textContent).toContain(t("repoAccess.notOpened")));
      expect(centre().querySelector(".ws-centre__loading")).toBeNull();
    });

    it("while the start's question is open, nothing is read in a restored folder", async () => {
      // Never asked about by another test of this file: their state is unknown.
      LISTINGS["/q1"] = [entry("/q1", "main", true)];
      LISTINGS["/q2"] = [entry("/q2", "main", true)];
      openRepos(["/q1", "/q2"]);
      let settleQuestion!: () => void;
      vi.mocked(repoAdmitListed).mockImplementationOnce(
        () => new Promise((r) => (settleQuestion = () => r({ admitted: [], leftOut: [], noAnswer: [], sessionOnly: null }))),
      );
      void useRepoAdmission().migrateOnce(["/q1", "/q2"]);
      const fetched = vi.spyOn(globalThis, "fetch");
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        container = document.body.appendChild(document.createElement("div"));
        app = createGitWandApp(WorkspaceShell);
        app.mount(container);
        await vi.waitFor(() => expect(container.querySelector(".ws-body")).not.toBeNull(), { timeout: 5000 });
        // Past the cap on the first listings.
        await vi.advanceTimersByTimeAsync(20_000);
        expect(repoAdmitListed).toHaveBeenCalledTimes(1);
        expect(repoAdmissionCheck).not.toHaveBeenCalled();
        expect(gitWorktreeList).not.toHaveBeenCalled();
        expect(h.prRefresh).not.toHaveBeenCalled();
        expect(h.watch).toBeNull();
        const inRepos = fetched.mock.calls.map(([u, i]) => decodeURIComponent(`${String(u)} ${String(i?.body ?? "")}`));
        expect(inRepos.filter((c) => /q1|q2/.test(c))).toEqual([]);
      } finally {
        settleQuestion();
        fetched.mockRestore();
        vi.useRealTimers();
      }
      await vi.waitFor(() => expect(h.prRefresh).toHaveBeenCalled());
      expect(vi.mocked(repoAdmissionCheck).mock.calls.slice(0, 2)).toEqual([[["/q1"]], [["/q2"]]]);
      // One read for all of them, however many checks there were.
      expect(h.prRefresh).toHaveBeenCalledTimes(1);
      expect(rows(group("/q2"))).not.toHaveLength(0);
    });

    it("a folder that never answers leaves the other repositories alone", async () => {
      LISTINGS["/dead"] = [entry("/dead", "main", true)];
      openRepos(["/dead", "/r2"]);
      const { getMockImplementation } = vi.mocked(repoAdmissionCheck);
      const answers = getMockImplementation.call(vi.mocked(repoAdmissionCheck))!;
      vi.mocked(repoAdmissionCheck).mockImplementation((paths) =>
        paths.includes("/dead") ? new Promise(() => {}) : answers(paths),
      );
      await mountShell();
      await vi.waitFor(() => expect(rows(group("/r2"))).not.toHaveLength(0));
      expect(listCalls("/dead")).toBe(0);
    });

    it("one that did not answer is not read, says so, and Try again lists it", async () => {
      refused.set("/r2", "away");
      openRepos(["/r2"]);
      await mountShell();
      await vi.waitFor(() => expect(notice("/r2")?.textContent).toContain(t("repoAccess.noAnswer")));
      expect(listCalls("/r2")).toBe(0);
      expect(centre().textContent).toContain(t("repoAccess.noAnswer"));
      // Coming back to the window does not ask it again.
      vi.mocked(repoAdmissionCheck).mockClear();
      window.dispatchEvent(new Event("focus"));
      await settle();
      expect(vi.mocked(repoAdmissionCheck).mock.calls.flat(2)).not.toContain("/r2");
      const retry = [...centre().querySelectorAll<HTMLElement>("button")].find((b) => b.textContent!.trim() === t("repoAccess.tryAgain"))!;
      refused.delete("/r2");
      retry.focus();
      retry.click();
      await vi.waitFor(() => expect(rows(group("/r2"))).not.toHaveLength(0));
      expect(notice("/r2")).toBeNull();
      await vi.waitFor(() => expect(document.activeElement).toBe(group("/r2").querySelector(".ws-group__toggle")));
    });

    it("its running session does not ask it again: neither what the terminal prints nor a moved ref", async () => {
      await mountShell();
      await launchShell();
      const { sessionId } = useTerminalSessions().tabsFor("/r1")[0];
      await vi.waitFor(() => expect(h.watch).not.toBeNull());
      const asked = () => vi.mocked(repoAdmissionCheck).mock.calls.flat(2);
      const printed = async () => {
        vi.mocked(repoAdmissionCheck).mockClear();
        h.outputs.get(sessionId)!("work\r\n");
        h.watch!({ kinds: ["refs"], paths: [".git/refs/heads/x"], truncated: false });
        // The output's burst is over after 800 ms.
        await new Promise((r) => setTimeout(r, 900));
        await settle();
      };
      await printed();
      expect(asked()).toContain("/r1");
      refused.set("/r1", "away");
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(notice("/r1")?.textContent).toContain(t("repoAccess.noAnswer")));
      await printed();
      expect(asked()).not.toContain("/r1");
    });

    it("says it in a live region that was there before", async () => {
      await mountShell();
      const region = container.querySelector<HTMLElement>("[data-blocked-status]")!;
      expect([region.getAttribute("role"), region.textContent!.trim()]).toEqual(["status", ""]);
      refused.set("/r2", "missing");
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(region.textContent).toContain(t("repoAccess.missing")));
      expect(region.isConnected).toBe(true);
    });

    it("opened from its button, which goes: the focus lands on its repository", async () => {
      refused.set("/r2", "not-opened");
      await mountShell();
      vi.mocked(repoOpenDialog).mockImplementationOnce(async () => {
        refused.delete("/r2");
        return { path: "/r2", registered: true, sessionOnly: null };
      });
      const open = notice("/r2")!.querySelector<HTMLElement>("button")!;
      open.focus();
      open.click();
      await vi.waitFor(() => expect(notice("/r2")).toBeNull());
      await vi.waitFor(() => expect(document.activeElement).toBe(group("/r2").querySelector(".ws-group__toggle")));
    });

    it("a disk disconnected for a moment: the tasks stay, and come back without a click", async () => {
      await mountShell();
      await select(FEAT);
      // Files mode holds the open edits: the same instance must still be there.
      container.querySelector<HTMLElement>('[data-mode="files"]')!.click();
      await vi.waitFor(() => expect(container.querySelector(".ws-files")).not.toBeNull());
      const files = container.querySelector(".ws-files");
      vi.useFakeTimers({ shouldAdvanceTime: true });
      try {
        refused.set("/r1", "missing");
        window.dispatchEvent(new Event("focus"));
        await vi.waitFor(() => expect(notice("/r1")).not.toBeNull());
        expect(rows(group("/r1"))).toHaveLength(2);
        expect(container.querySelector(".ws-files")).toBe(files);
        refused.delete("/r1");
        await vi.advanceTimersByTimeAsync(5_000);
        await vi.waitFor(() => expect(notice("/r1")).toBeNull());
        expect(container.querySelector(".ws-files")).toBe(files);
      } finally {
        // The mode of a task outlives the mount.
        container.querySelector<HTMLElement>('[data-mode="session"]')!.click();
        vi.useRealTimers();
      }
    });

    it("forgotten from Settings with edits in a task: asked first, over Settings; a no changes nothing, a yes loses none", async () => {
      await mountShell();
      const explorer = useFileExplorer();
      explorer.tabsFor(FEAT).push({ id: 9001, path: "a.txt", content: "mine", originalContent: "a" } as FileTab);
      try {
        const work = unsavedWork()!;
        expect(work.folders()).toEqual([FEAT]);
        const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
        for (const [button, agreed] of [["ghost", false], ["danger", true]] as const) {
          const answer = work.mayForget([FEAT], "/r1");
          await vi.waitFor(() => expect(dialog()).not.toBeNull());
          expect(dialog()!.textContent).toContain(tw("unsaved.one"));
          expect(dialog()!.textContent).toContain(tw("access.forgetUnsaved", "/r1"));
          dialog()!.querySelector<HTMLElement>(`.bm-btn--${button}`)!.click();
          expect((await answer) !== null).toBe(agreed);
          await settle();
        }
        refused.set("/r1", "not-opened");
        await useRepoAdmission().refresh(["/r1"]);
        await vi.waitFor(() => expect(notice("/r1")).not.toBeNull());
        expect(explorer.unsavedPaths(FEAT)).toEqual(["a.txt"]);
      } finally {
        explorer.disposeRepo(FEAT);
      }
    });

    it("forgotten while a shell runs in a task: it stays there to be stopped, and no other can be started", async () => {
      await mountShell();
      await launchShell();
      expect(container.querySelector(".tp__new")).not.toBeNull();
      refused.set("/r1", "not-opened");
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(notice("/r1")).not.toBeNull());
      expect(container.querySelector(".tp__tab")).not.toBeNull();
      expect(container.querySelector(".tp__new")).toBeNull();
      refused.delete("/r1");
      await useRepoAdmission().refresh(["/r1"]);
      await vi.waitFor(() => expect(container.querySelector(".tp__new")).not.toBeNull());
    });

    it("blocked since the window came back: its terminals have rows, linked worktrees included; closing it asks, then stops them all", async () => {
      refused.set("/r1", "not-opened");
      await mountShell();
      const sessions = useTerminalSessions();
      sessions.rememberRepo(FEAT, "/r1");
      for (const p of ["/r1", FEAT]) await sessions.openTab(p, p, () => {});
      await vi.waitFor(() => expect(rows(group("/r1"))).toHaveLength(2));
      expect(rows(group("/r1")).map(rowLabel)).toEqual(["r1", FEAT.split("/").pop()]);
      await select(FEAT);
      expect(centre().querySelector(".tp__tab")).not.toBeNull();
      expect(centre().querySelector(".tp__new")).toBeNull();
      container.querySelector<HTMLElement>(`[aria-label="${tw("closeRepoNamed", "r1")}"]`)!.click();
      const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      expect(sessions.hasTabs(FEAT)).toBe(true);
      dialog()!.querySelector<HTMLElement>(".bm-btn--danger")!.click();
      await vi.waitFor(() => expect(["/r1", FEAT].some(sessions.hasTabs)).toBe(false));
      expect(useRepoTabs().tabs.value.map((t) => t.path)).not.toContain("/r1");
    });

    it("forgotten while a task of it is on screen: the next refresh says so, with no launcher", async () => {
      await mountShell();
      await select(FEAT);
      await vi.waitFor(() => expect(centre().querySelector(".ws-statusbar")).not.toBeNull());
      refused.set("/r1", "not-opened");
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => expect(notice("/r1")).not.toBeNull());
      expect(centre().querySelector(".ws-launcher")).toBeNull();
      expect(centre().textContent).toContain(t("repoAccess.notOpened"));
      expect(rows(group("/r1"))).toHaveLength(2);
      // Nothing to push from a folder no git may run in.
      expect(centre().querySelector(".ws-statusbar")).toBeNull();
    });
  });

  it("a repository closed before its listing returned does not take the selection when it is open again later", async () => {
    await mountShell();
    // /r3's listings wait for the test.
    const held: Array<() => void> = [];
    vi.mocked(gitWorktreeList).mockImplementation((cwd: string) =>
      cwd === "/r3"
        ? new Promise((resolve) => held.push(() => resolve(LISTINGS["/r3"])))
        : Promise.resolve(LISTINGS[cwd] ?? []),
    );
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
    container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
    await settle();
    group("/r3").querySelector<HTMLElement>(`[aria-label="${tw("closeRepoNamed", "r3")}"]`)!.click();
    await settle();
    await select(FEAT);
    // Opened again by something other than "Open repository" (no new request to select it).
    useRepoTabs().openTab("/r3");
    await settle();
    for (const release of held) release();
    await settle();
    expect(rows(group("/r3")).map(rowLabel)).toEqual(["trunk", "x"]);
    expect(selectedPath()).toBe(FEAT);
  });

  it("a worktree listed under two repositories is shown selected in one row only", async () => {
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) =>
      cwd === "/r2" ? [entry("/r2", "dev", true), entry(FEAT, "feat", false)] : LISTINGS[cwd] ?? [],
    );
    await mountShell();
    expect(container.querySelectorAll(`.ws-row[data-path="${FEAT}"]`)).toHaveLength(2);
    await select(FEAT);
    const current = container.querySelectorAll('.ws-row[aria-current="true"]');
    expect(current).toHaveLength(1);
    expect(current[0].closest(".ws-group")!.getAttribute("data-repo")).toBe("/r1");
    expect(container.querySelectorAll(".ws-row--selected")).toHaveLength(1);
  });

  it("a worktree listed under two repositories, clicked in the second group, is highlighted there", async () => {
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) =>
      cwd === "/r2" ? [entry("/r2", "dev", true), entry(FEAT, "feat", false)] : LISTINGS[cwd] ?? [],
    );
    await mountShell();
    group("/r2").querySelector<HTMLElement>(`.ws-row[data-path="${FEAT}"]`)!.click();
    await settle();
    const current = container.querySelectorAll('.ws-row[aria-current="true"]');
    expect(current).toHaveLength(1);
    expect(current[0].closest(".ws-group")!.getAttribute("data-repo")).toBe("/r2");
    // And back to the first group's row.
    group("/r1").querySelector<HTMLElement>(`.ws-row[data-path="${FEAT}"]`)!.click();
    await settle();
    expect(container.querySelector('.ws-row[aria-current="true"]')!.closest(".ws-group")!.getAttribute("data-repo")).toBe("/r1");
  });

  it("opening a new repository lists it once and selects its main task", async () => {
    await mountShell();
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3/", registered: true, sessionOnly: null });
    container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
    await vi.waitFor(() => expect(selectedPath()).toBe("/r3"));
    await settle();
    expect(rows(group("/r3")).map(rowLabel)).toEqual(["trunk", "x"]);
    expect(listCalls("/r3")).toBe(1);
  });

  describe("the repository cap", () => {
    const TEN = ["/r1", "/r2", ...Array.from({ length: 8 }, (_, i) => `/c${i}`)];
    const errorTexts = () => [...container.querySelectorAll(".ws-error__text")].map((e) => e.textContent!.trim());

    it("the eleventh takes the place of the oldest one that holds nothing", async () => {
      openRepos(TEN);
      await mountShell();
      await launchShell(); // a live session in /r1, the oldest; no work in /r2
      const region = container.querySelector(".ws-notices");
      vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
      container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
      await vi.waitFor(() => expect(group("/r3")).not.toBeNull());
      expect(useRepoTabs().tabs.value.map((t) => t.path)).toEqual([...TEN.filter((p) => p !== "/r2"), "/r3"]);
      expect(useTerminalSessions().tabsFor("/r1")).toHaveLength(1);
      expect(errorTexts()).toEqual([t("project.closedForRoom", "r2")]);
      const line = [...container.querySelectorAll(".ws-notice")];
      expect(line).toHaveLength(1);
      expect(line[0].closest("[role=status]")).toBe(region);
    });

    it("a Bot on in the main checkout of a linked worktree opened as a repository keeps it", async () => {
      const wt = "/wt/bots-only";
      sharedBotStore().enable("/bots", "fix.md", { level: "read", botHash: "a".repeat(64), actionId: "x", trigger: "ci-failed", name: "Fix" });
      try {
        // Only the worktree is open, the oldest of the ten: not /bots.
        openRepos([wt, ...TEN.slice(1)]);
        LISTINGS[wt] = [entry("/bots", "main", true), entry(wt, "x", false)];
        await mountShell();
        await vi.waitFor(() => expect(group(wt)).not.toBeNull());
        await select("/c0");
        vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
        container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
        await vi.waitFor(() => expect(group("/r3")).not.toBeNull());
        expect(useRepoTabs().tabs.value.map((t) => t.path)).toContain(wt);
        expect(useRepoTabs().tabs.value.map((t) => t.path)).not.toContain("/r2");
      } finally {
        sharedBotStore().disable("/bots", "fix.md");
        delete LISTINGS[wt];
      }
    });

    it("each of the ten holds something: the eleventh opens nothing, closes nothing, and says why", async () => {
      openRepos(TEN);
      await mountShell();
      await launchShell();
      for (const p of TEN.slice(1)) await useTerminalSessions().openTab(p, p, () => {});
      const before = useRepoTabs().tabs.value.map((t) => t.path);
      expect(before).toHaveLength(MAX_TABS);
      vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r3", registered: true, sessionOnly: null });
      container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
      await settle();
      expect(useRepoTabs().tabs.value.map((t) => t.path)).toEqual(before);
      expect(group("/r3")).toBeNull();
      expect(useTerminalSessions().tabsFor("/r1")).toHaveLength(1);
      expect(terminalClose).not.toHaveBeenCalled();
      expect(errorTexts()).toEqual([t("project.tooMany", MAX_TABS)]);
    });

    it("picking a repository already open among the ten still selects it", async () => {
      openRepos(TEN);
      await mountShell();
      await select(FEAT);
      vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r2/", registered: true, sessionOnly: null });
      container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
      await settle();
      expect(useRepoTabs().tabs.value).toHaveLength(MAX_TABS);
      expect(selectedPath()).toBe("/r2");
      expect(errorTexts()).toEqual([]);
    });
  });

  it("opening a repository whose main worktree another open repository also lists selects it in its own group", async () => {
    // A linked worktree opened as a repository lists the main one too.
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) => (cwd === FEAT ? LISTINGS["/r1"] : LISTINGS[cwd] ?? []));
    openRepos([FEAT]);
    await mountShell();
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r1", registered: true, sessionOnly: null });
    container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
    await vi.waitFor(() => expect(group("/r1")).not.toBeNull());
    await settle();
    const current = container.querySelector<HTMLElement>('.ws-row[aria-current="true"]')!;
    expect(current.dataset.path).toBe("/r1");
    expect(current.closest(".ws-group")!.getAttribute("data-repo")).toBe("/r1");
  });

  it("opening a repository already open keeps the selection when it is one of its tasks", async () => {
    await mountShell();
    await select(FEAT);
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r1", registered: true, sessionOnly: null });
    container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
    await settle();
    expect(selectedPath()).toBe(FEAT);
    await select("/r2");
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "/r1", registered: true, sessionOnly: null });
    container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
    await settle();
    expect(selectedPath()).toBe("/r1");
    expect(useRepoTabs().tabs.value.map((t) => t.path)).toEqual(["/r1", "/r2"]);
  });

  it("opening a Windows repository already open under another spelling opens no second tab", async () => {
    openRepos(["C:/w"]);
    vi.mocked(gitWorktreeList).mockImplementation(async (cwd: string) =>
      cwd === "C:/w" ? [entry("C:/w", "main", true), entry("C:/w.worktrees/x", "x", false)] : [],
    );
    await mountShell();
    await select("C:/w.worktrees/x");
    vi.mocked(repoOpenDialog).mockResolvedValueOnce({ path: "c:\\w\\", registered: true, sessionOnly: null });
    container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
    await settle();
    expect(useRepoTabs().tabs.value.map((t) => t.path)).toEqual(["C:/w"]);
    expect(selectedPath()).toBe("C:/w.worktrees/x");
  });

  it("one folder picker at a time: a second request while the first is open starts none", async () => {
    await mountShell();
    let answer!: (p: { path: string; registered: boolean; sessionOnly: null }) => void;
    vi.mocked(repoOpenDialog).mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const open = container.querySelector<HTMLElement>(".ws-sidebar__open")!;
    open.click();
    open.click();
    await settle();
    expect(repoOpenDialog).toHaveBeenCalledTimes(1);
    answer({ path: "/r3", registered: true, sessionOnly: null });
    await vi.waitFor(() => expect(group("/r3")).not.toBeNull());
    // Free again once it has answered.
    vi.mocked(repoOpenDialog).mockResolvedValueOnce(null);
    open.click();
    await settle();
    expect(repoOpenDialog).toHaveBeenCalledTimes(2);
  });

  it("cancelling the folder choice changes nothing", async () => {
    await mountShell();
    const calls = vi.mocked(gitWorktreeList).mock.calls.length;
    vi.mocked(repoOpenDialog).mockResolvedValueOnce(null);
    container.querySelector<HTMLElement>(".ws-sidebar__open")!.click();
    await settle();
    expect(useRepoTabs().tabs.value.map((t) => t.path)).toEqual(["/r1", "/r2"]);
    expect(selectedPath()).toBe("/r1");
    expect(vi.mocked(gitWorktreeList).mock.calls.length).toBe(calls);
  });

  it("in the browser, the registered folder picker shows the FolderPicker and resolves null when it is cancelled", async () => {
    await mountShell();
    const registered = vi.mocked(registerBrowserFolderPicker).mock.calls;
    const picker = registered[registered.length - 1][0];
    const picked = picker();
    await vi.waitFor(() => expect(document.querySelector(".folder-picker")).not.toBeNull(), { timeout: 5000 });
    document.querySelector<HTMLElement>(".fp-close")!.click();
    await expect(picked).resolves.toBeNull();
    await settle();
    expect(document.querySelector(".folder-picker")).toBeNull();
  });

  it("the watcher refreshes the tasks on refs and head changes, not on working-tree file changes", async () => {
    await mountShell();
    await vi.waitFor(() => expect(h.watch).not.toBeNull());
    const before = listCalls("/r1");
    h.watch!({ kinds: ["worktree"], paths: ["src/a.ts"], truncated: false });
    h.watch!({ kinds: ["index"], paths: [], truncated: false });
    await settle();
    expect(listCalls("/r1")).toBe(before);
    h.watch!({ kinds: ["refs"], paths: [".git/refs/heads/x"], truncated: false });
    await settle();
    expect(listCalls("/r1")).toBe(before + 1);
    h.watch!({ kinds: ["head"], paths: [".git/HEAD"], truncated: false });
    await settle();
    expect(listCalls("/r1")).toBe(before + 2);
  });

  it("window focus refreshes every repository", async () => {
    await mountShell();
    const r1 = listCalls("/r1");
    const r2 = listCalls("/r2");
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(listCalls("/r1")).toBe(r1 + 1);
    expect(listCalls("/r2")).toBe(r2 + 1);
  });

  it("an agent its guardrails refuse is not called a missing CLI", async () => {
    await mountShell();
    vi.mocked(terminalOpen).mockRejectedValue(new Error("guardrails-refused: the file is damaged"));
    container.querySelector<HTMLElement>('.ws-launcher [data-launch="claude"]')!.click();
    await settle();
    await vi.waitFor(() => { paint(); expect(centre().querySelectorAll(".ws-error")).toHaveLength(1); }, { timeout: 5000 });
    expect(vi.mocked(terminalOpen).mock.calls[0][1]).toMatchObject({ agent: "claude", guarded: true });
    expect(centre().querySelector(".ws-error")!.textContent).toContain(tw("guard.notStarted", t("terminal.menuClaude"), "the file is damaged"));
  });

  it("an agent that cannot start shows one error line, which can be dismissed", async () => {
    await mountShell();
    vi.mocked(terminalOpen).mockRejectedValue(new Error("spawn failed"));
    const claude = () => container.querySelector<HTMLElement>('.ws-launcher [data-launch="claude"]')!;
    claude().click();
    await settle();
    claude().click();
    await settle();
    // Under full-suite load a fixed number of turns is not enough: wait for the
    // line (frames are fake here, so each poll paints them).
    await vi.waitFor(() => { paint(); expect(centre().querySelectorAll(".ws-error")).toHaveLength(1); }, { timeout: 5000 });
    const lines = centre().querySelectorAll(".ws-error");
    expect(lines[0].textContent).toContain(t("terminal.agentOpenFailed", t("terminal.menuClaude")));
    lines[0].querySelector<HTMLElement>("button")!.click();
    await vi.waitFor(() => { paint(); expect(centre().querySelector(".ws-error")).toBeNull(); }, { timeout: 5000 });
  }, 15000);

  it("cancelling the close-repository confirmation keeps the repository and its sessions", async () => {
    await mountShell();
    await select("/r2");
    await launchShell();
    group("/r2").querySelector<HTMLElement>(`[aria-label="${tw("closeRepoNamed", "r2")}"]`)!.click();
    await settle();
    document.querySelector<HTMLElement>("[role=alertdialog] .bm-btn--ghost")!.click();
    await settle();
    expect(document.querySelector("[role=alertdialog]")).toBeNull();
    expect(group("/r2")).not.toBeNull();
    expect(useTerminalSessions().tabsFor("/r2")[0].alive).toBe(true);
    expect(terminalClose).not.toHaveBeenCalled();
  });

  it("Settings gets the selected repository, asks through the shell's confirm, and on close refreshes the settings then re-sends the git path", async () => {
    await mountShell();
    h.order = []; // the bootstrap sends the git path once at start-up
    container.querySelector<HTMLElement>(".ws-sidebar__settings")!.click();
    await vi.waitFor(() => expect(container.querySelector(".settings-stub")).not.toBeNull(), { timeout: 5000 });
    expect(container.querySelector<HTMLElement>(".settings-stub")!.dataset.cwd).toBe("/r1");
    container.querySelector<HTMLElement>(".settings-stub__ask")!.click();
    await settle();
    const dialog = document.querySelector<HTMLElement>("[role=alertdialog]")!;
    expect(dialog.textContent).toContain("Install hook?");
    dialog.querySelector<HTMLElement>(".bm-btn--primary")!.click();
    await settle();
    expect(h.order).toEqual(["asked:true"]);
    h.order = [];
    container.querySelector<HTMLElement>(".settings-stub__close")!.click();
    await settle();
    expect(container.querySelector(".settings-stub")).toBeNull();
    expect(h.order).toEqual(["refreshSettings", "setGitConfig"]);
  });

  it("unmounting stops the watcher, the focus refresh and the on-screen tracking", async () => {
    await mountShell();
    await launchShell();
    const tab = useTerminalSessions().tabsFor("/r1")[0];
    await select(FEAT);
    app!.unmount();
    app = null;
    await settle();
    expect(watchRepoStop).toHaveBeenCalled();
    const calls = vi.mocked(gitWorktreeList).mock.calls.length;
    window.dispatchEvent(new Event("focus"));
    await settle();
    expect(vi.mocked(gitWorktreeList).mock.calls.length).toBe(calls);
    // No scope is tracked as shown any more: output to the active tab is seen as on screen.
    h.outputs.get(tab.sessionId)!("late");
    expect(useTerminalSessions().tabsFor("/r1")[0].hasUnread).toBe(false);
  });

  it("a task row shows one icon per agent running in it, and names them", async () => {
    await mountShell();
    const launch = async (agent: string) => {
      container.querySelector<HTMLElement>(`.ws-launcher [data-launch="${agent}"]`)!.click();
      await vi.waitFor(() => expect(surface("/r1")?.querySelector(".tp__host")).toBeTruthy(), { timeout: 5000 });
      await settle();
    };
    await launch("claude");
    // The second agent from the surface's "+" menu.
    const { openSession } = await import("../../composables/terminalOutput");
    await openSession("/r1", "/r1", "codex");
    await openSession("/r1", "/r1", "claude");
    await settle();
    const icons = row("/r1").querySelectorAll(".ws-row__agent");
    expect(icons).toHaveLength(2);
    const text = row("/r1").textContent!;
    expect(text).toContain(t("terminal.menuClaude"));
    expect(text).toContain(t("terminal.menuCodex"));
    expect(text.indexOf(t("terminal.menuClaude"))).toBeLessThan(text.indexOf(t("terminal.menuCodex")));
    expect(text).toContain(tw("liveOther", 3));
  });

  it("an agent's icon leaves the row when its session ends, and the row's names are announced separately", async () => {
    await mountShell();
    container.querySelector<HTMLElement>('.ws-launcher [data-launch="claude"]')!.click();
    await vi.waitFor(() => expect(surface("/r1")?.querySelector(".tp__host")).toBeTruthy(), { timeout: 5000 });
    await settle();
    const { openSession } = await import("../../composables/terminalOutput");
    const codex = await openSession("/r1", "/r1", "codex");
    await settle();
    /** What assistive tech reads: the row's text without its aria-hidden parts. */
    const spoken = () => {
      const copy = row("/r1").cloneNode(true) as HTMLElement;
      copy.querySelectorAll('[aria-hidden="true"]').forEach((n) => n.remove());
      return copy.textContent!.replace(/\s+/g, " ").trim();
    };
    const list = (items: string[]) => new Intl.ListFormat("en", { style: "short", type: "unit" }).format(items);
    expect(row("/r1").querySelectorAll(".ws-row__agent")).toHaveLength(2);
    expect(spoken()).toBe(`main ${list([t("terminal.menuClaude"), t("terminal.menuCodex"), tw("liveOther", 2)])}`);
    expect(spoken()).toBe("main Claude Code, Codex, 2 live sessions");
    h.exits.get(codex.sessionId)!(0);
    await settle();
    expect(row("/r1").querySelectorAll(".ws-row__agent")).toHaveLength(1);
    expect(row("/r1").querySelector(".ws-row__live")!.textContent!.trim()).toBe("1");
    expect(spoken()).toBe("main Claude Code, 1 live session");
  });

  it("names say which repository a group button acts on, and the live count is part of the row's name", async () => {
    await mountShell();
    expect(group("/r2").querySelector(`[aria-label="${tw("newTaskIn", "r2")}"]`)).not.toBeNull();
    expect(group("/r2").querySelector(`[aria-label="${tw("closeRepoNamed", "r2")}"]`)).not.toBeNull();
    await launchShell();
    expect(row("/r1").textContent).toContain(tw("liveOne"));
    expect(container.querySelector("[role=tablist]")).toBeNull();
    expect(container.querySelector(".ws-modes")!.textContent).toContain(tw("modeSession"));
  });
});
