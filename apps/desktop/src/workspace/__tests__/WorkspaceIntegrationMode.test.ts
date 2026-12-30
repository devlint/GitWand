// @vitest-environment jsdom
/**
 * Integration mode in the shell: the third radio, its chord, one lazy mount
 * per task, the watcher, the terminals hidden, the permission cards, the agent
 * state handed down, Show files and Cmd+W. The harness is
 * `workspaceShellHarness.ts` (shared with `WorkspaceFilesMode.test.ts`);
 * `IntegrationMode.vue` is a stand-in (IntegrationMode.test.ts holds the real
 * one) that records its mounts, props and catch-ups; `FilesMode.vue` is the
 * shared stand-in (Show files lands there, Cmd+W must not reach it).
 */

import { describe, it, expect, vi, beforeEach } from "vitest";

const fakeIntegration = vi.hoisted(() => ({
  mounts: [] as string[],
  unmounts: [] as string[],
  /** The props of every mounted IntegrationMode, live. */
  props: {} as Record<string, { repoPath: string; branch: string; shown: boolean; watcher: unknown; agentState: unknown; takeFocus?: boolean }>,
  catchUps: [] as string[],
  unsaved: {} as Record<string, string[]>,
  writing: {} as Record<string, boolean>,
}));

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>()),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
);
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));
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
        takeFocus: Boolean,
      },
      emits: ["show-files", "show-task", "open-in-editor", "archive"],
      setup(props, { expose, emit }) {
        fakeIntegration.mounts.push(props.taskPath);
        fakeIntegration.props[props.taskPath] = props;
        onBeforeUnmount(() => fakeIntegration.unmounts.push(props.taskPath));
        expose({
          catchUp: () => fakeIntegration.catchUps.push(props.taskPath),
          unsavedFiles: () => fakeIntegration.unsaved[props.taskPath] ?? [],
          writingPr: () => fakeIntegration.writing[props.taskPath] ?? false,
          lost: () => ({ files: [], prText: fakeIntegration.writing[props.taskPath] ?? false }),
        });
        return () =>
          h("div", {
            class: "im-stub",
            "data-scope": props.taskPath,
            "data-shown": String(props.shown),
          }, [
            h("button", { class: "im-stub__files", onClick: () => emit("show-files") }),
            h("button", { class: "im-stub__task", onClick: () => emit("show-task", "/r1") }),
            h("button", { class: "im-stub__open", onClick: () => emit("open-in-editor", "src/conflict.ts") }),
            h("button", { class: "im-stub__archive", onClick: () => emit("archive") }),
          ]);
      },
    }),
  };
});

import { fakeFiles, menu, perm } from "./workspaceShellMocks";
import {
  X,
  blockRepo,
  centreText,
  choose,
  closeKey,
  container,
  entry,
  key,
  modeChord,
  mountShell,
  openButton,
  radio,
  row,
  settle,
  task,
  useShellHarness,
  world,
  type Mode,
} from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { setTaskDraftMessage, useTaskCommit } from "../useTaskCommit";
import { useRepoTabs } from "../../composables/useRepoTabs";
import { useTerminalSessions, simulateChunkForTab } from "../../composables/useTerminalSessions";
import { gitWorktreeList, openInEditor, watchRepoStart } from "../../utils/backend";
import { worktreeAgentLock } from "../../utils/backend-tasks";
import { useSettings } from "../../composables/useSettings";
import { tw } from "../../utils/workspaceStrings";
import { t } from "../../composables/useI18n";
import { useFileExplorer, type FileTab } from "../../composables/useFileExplorer";
import { switchInterface } from "../../utils/interfaceSwitchAction";
import { lostOnQuit, typedDrafts, unsavedWork } from "../../utils/unsavedWork";
import { computed, effectScope, ref } from "vue";

const draftOf = (path: string) => useTaskCommit(ref(path), { refresh: () => {}, confirm: async () => true, onError: () => {} });

useShellHarness();
beforeEach(() => {
  fakeIntegration.mounts = [];
  fakeIntegration.unmounts = [];
  fakeIntegration.props = {};
  fakeIntegration.catchUps = [];
  fakeIntegration.unsaved = {};
  fakeIntegration.writing = {};
});

const MODES_SHOWN: Mode[] = ["session", "files", "integration"];
const selectedMode = () => MODES_SHOWN.find((m) => radio(m).getAttribute("aria-checked") === "true");
const stubs = () => [...container.querySelectorAll<HTMLElement>(".im-stub")];
/** The worktree removal dialog the archive opens, for X ("fix"). */
const removeDialog = () =>
  document.querySelector<HTMLElement>(`[role=alertdialog][aria-label="${t("worktree.removeTitle", "fix")}"]`);
const stubShown = (path: string) => container.querySelector<HTMLElement>(`.im-stub[data-scope="${path}"]`)?.dataset.shown;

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

  it("integration: the catch-up is owed to the end of a watch restart: none while it is held, exactly one when it settles", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const last = <T,>(a: T[]) => a[a.length - 1];
    await vi.waitFor(() => expect(last(vi.mocked(watchRepoStart).mock.calls.map((c) => c[0]))).toBe("/r1"), { timeout: 5000 });
    // The restart for the task's folder is held: `restarting` stays true.
    let release!: () => void;
    const held = new Promise<number>((res) => { release = () => res(1); });
    vi.mocked(watchRepoStart).mockImplementation(() => held);
    try {
      await choose("integration");
      await vi.waitFor(() => expect(last(vi.mocked(watchRepoStart).mock.calls.map((c) => c[0]))).toBe(X), { timeout: 5000 });
      await settle();
      expect(fakeIntegration.catchUps).toEqual([]);
      release();
      await vi.waitFor(() => expect(fakeIntegration.catchUps).toEqual([X]), { timeout: 3500 });
      await settle();
      expect(fakeIntegration.catchUps).toEqual([X]); // once, not twice
    } finally {
      release();
      vi.mocked(watchRepoStart).mockImplementation(async () => 1);
    }
  }, 15000);

  it("a restart that ends while Files is shown catches Files up, not Integration", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    // Integration was visited, so its (hidden) stub is mounted and could be wrongly caught up.
    await choose("integration");
    await settle();
    expect(fakeIntegration.mounts).toContain(X);
    await choose("session");
    await settle();
    fakeIntegration.catchUps.length = 0;
    fakeFiles.catchUps.length = 0;
    const last = <T,>(a: T[]) => a[a.length - 1];
    await vi.waitFor(() => expect(last(vi.mocked(watchRepoStart).mock.calls.map((c) => c[0]))).toBe("/r1"), { timeout: 5000 });
    let release!: () => void;
    const held = new Promise<number>((res) => { release = () => res(1); });
    vi.mocked(watchRepoStart).mockImplementation(() => held);
    try {
      await choose("files");
      await vi.waitFor(() => expect(last(vi.mocked(watchRepoStart).mock.calls.map((c) => c[0]))).toBe(X), { timeout: 5000 });
      release();
      await vi.waitFor(() => expect(fakeFiles.catchUps).toEqual([X]), { timeout: 3500 });
      await settle();
      expect(fakeIntegration.catchUps).toEqual([]);
    } finally {
      release();
      vi.mocked(watchRepoStart).mockImplementation(async () => 1);
    }
  }, 15000);

  it("a restart that ends while Session is shown catches neither mode up", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const last = <T,>(a: T[]) => a[a.length - 1];
    await vi.waitFor(() => expect(last(vi.mocked(watchRepoStart).mock.calls.map((c) => c[0]))).toBe("/r1"), { timeout: 5000 });
    let release!: () => void;
    const held = new Promise<number>((res) => { release = () => res(1); });
    vi.mocked(watchRepoStart).mockImplementation(() => held);
    try {
      await choose("integration");
      await vi.waitFor(() => expect(last(vi.mocked(watchRepoStart).mock.calls.map((c) => c[0]))).toBe(X), { timeout: 5000 });
      await choose("session");
      await settle();
      release();
      await settle();
      await new Promise((r) => setTimeout(r, 300));
      expect(fakeIntegration.catchUps).toEqual([]);
      expect(fakeFiles.catchUps).toEqual([]);
    } finally {
      release();
      vi.mocked(watchRepoStart).mockImplementation(async () => 1);
    }
  }, 15000);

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
    await vi.waitFor(() => expect(perm.emit).not.toBeNull(), { timeout: 5000 });
    perm.emit!({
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
    // Session: in the terminal frame (every tab's cards show there).
    expect(container.querySelectorAll(".ws-frame-perms .ws-perm")).toHaveLength(1);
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

  it("show-task goes to the other task, in Integration, which is asked to take the focus", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    const link = container.querySelector<HTMLElement>(`.im-stub[data-scope="${X}"] .im-stub__task`)!;
    link.focus();
    link.click();
    link.blur(); // its view is hidden
    await settle();
    expect(stubShown("/r1")).toBe("true");
    expect(fakeIntegration.props["/r1"].takeFocus).toBe(true);
    expect(fakeIntegration.props[X].takeFocus).toBe(false);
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

  it("archive from Integration runs the archiver for that task", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    container.querySelector<HTMLElement>(`.im-stub[data-scope="${X}"] .im-stub__archive`)!.click();
    await settle();
    // X is an owned task: the archiver lifts its agent lock before the removal dialog.
    expect(worktreeAgentLock).toHaveBeenCalledWith("/r1", X, false);
    expect(worktreeAgentLock).toHaveBeenCalledTimes(1);
    // ...and the removal it started is that task's: the dialog names its worktree.
    await vi.waitFor(() => expect(removeDialog()).not.toBeNull(), { timeout: 5000 });
  });

  it("decisions on screen only count in the question asked before Settings forgets the repository", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    const work = unsavedWork()!;
    expect(work.folders()).toEqual([]);
    fakeIntegration.unsaved = { [X]: ["b.txt", "c.txt"] };
    expect(work.folders()).toEqual([X]);
    const explorer = useFileExplorer();
    explorer.tabsFor(X).push({ id: 9001, path: "a.txt", content: "mine", originalContent: "a" } as FileTab);
    try {
      const answer = work.mayForget([X], "/r1");
      const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
      await vi.waitFor(() => expect(dialog()).not.toBeNull());
      // The two decided conflicts and the open tab.
      expect(dialog()!.textContent).toContain(tw("unsaved.other", 3));
      dialog()!.querySelector<HTMLElement>(".bm-btn--ghost")!.click();
      expect(await answer).toBeNull();
    } finally {
      explorer.disposeRepo(X);
    }
  });

  it("a pull request being written: Forget and closing the repository ask about it, decisions on screen too", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    fakeIntegration.writing = { [X]: true };
    const work = unsavedWork()!;
    expect(work.folders()).toEqual([X]);
    const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
    const no = async () => {
      dialog()!.querySelector<HTMLElement>(".bm-btn--ghost")!.click();
      await vi.waitFor(() => expect(dialog()).toBeNull());
    };
    const answer = work.mayForget([X], "/r1");
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()!.textContent).toContain(tw("unsaved.prText"));
    expect(dialog()!.textContent).not.toContain(tw("unsaved.other", 0));
    await no();
    expect(await answer).toBeNull();

    const close = () => container.querySelector<HTMLElement>(`[aria-label="${tw("closeRepoNamed", "r1")}"]`)!.click();
    close();
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()!.textContent).toContain(tw("unsaved.prText"));
    await no();
    expect(useRepoTabs().tabs.value.map((r) => r.path)).toContain("/r1");

    fakeIntegration.writing = {};
    fakeIntegration.unsaved = { [X]: ["b.txt"] };
    close();
    await vi.waitFor(() => expect(dialog()).not.toBeNull());
    expect(dialog()!.textContent).toContain(tw("unsaved.one"));
    expect(dialog()!.textContent).not.toContain(tw("unsaved.prText"));
    await no();
  });

  it("a mode mounted after the quit report started is in it", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    const scope = effectScope();
    const seen = scope.run(() => computed(() => lostOnQuit()))!;
    expect(seen.value.prText).toBe(false);
    fakeIntegration.writing = { [X]: true };
    await choose("integration");
    expect(seen.value.prText).toBe(true);
    scope.stop();
  });

  it("the commit message of a worktree gone from the list no longer counts, and comes back with it; a list that fails or comes back empty tells nothing", async () => {
    await mountShell();
    setTaskDraftMessage(X, "", "");
    draftOf(X).summary.value = "half written";
    expect(typedDrafts()).toBe(1);
    const relist = async () => {
      await useTasks().refresh("/r1");
      await settle();
    };
    const all = world.listings["/r1"];
    world.listings["/r1"] = [];
    await relist();
    expect(typedDrafts()).toBe(1);
    vi.mocked(gitWorktreeList).mockRejectedValueOnce(new Error("locked"));
    await relist();
    expect(typedDrafts()).toBe(1);
    world.listings["/r1"] = [all[0]];
    await relist();
    expect(typedDrafts()).toBe(0);
    // The disk is plugged back in.
    world.listings["/r1"] = all;
    await relist();
    expect(typedDrafts()).toBe(1);
    expect(draftOf(X).summary.value).toBe("half written");
  });

  it("changing interface, reloading and archiving ask about the conflicts and the pull request text too", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    fakeIntegration.unsaved = { [X]: ["b.txt"] };
    fakeIntegration.writing = { [X]: true };
    const dialog = () => document.querySelector<HTMLElement>("[role=alertdialog]");
    const ways: [string, () => void][] = [
      ["classic", () => container.querySelector<HTMLElement>('[data-interface="classic"]')!.click()],
      ["reload", () => menu.actions!.reloadWindow()],
      ["archive", () => container.querySelector<HTMLElement>(`.im-stub[data-scope="${X}"] .im-stub__archive`)!.click()],
    ];
    for (const [name, go] of ways) {
      go();
      await vi.waitFor(() => expect(dialog(), name).not.toBeNull());
      expect(dialog()!.textContent, name).toContain(tw("unsaved.one"));
      expect(dialog()!.textContent, name).toContain(tw("unsaved.prText"));
      dialog()!.querySelector<HTMLElement>(".bm-btn--ghost")!.click();
      await vi.waitFor(() => expect(dialog(), name).toBeNull());
    }
    expect(switchInterface).not.toHaveBeenCalled();
    expect(worktreeAgentLock).not.toHaveBeenCalled();
  });

  it("the repository not available: the reason and Open… take the mode's place, and it is shown again once opened", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    await blockRepo("/r1", true);
    expect(stubShown(X)).toBe("false");
    expect(centreText()).toContain(t("repoAccess.notOpened"));
    expect(openButton()).not.toBeNull();
    await blockRepo("/r1", false);
    expect(stubShown(X)).toBe("true");
    expect(openButton()).toBeNull();
    expect(fakeIntegration.mounts).toEqual([X]);
  });

  it("the same with a text being written: it stays on screen under the reason, and is read again once opened", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    fakeIntegration.writing = { [X]: true };
    await blockRepo("/r1", true);
    expect(stubShown(X)).toBe("true");
    expect(centreText()).toContain(t("repoAccess.notOpened"));
    expect(openButton()).not.toBeNull();
    fakeIntegration.catchUps = [];
    await blockRepo("/r1", false);
    expect(openButton()).toBeNull();
    expect(fakeIntegration.catchUps).toEqual([X]);
  });

  it("a task leaving the list unmounts its IntegrationMode", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    await choose("integration");
    expect(fakeIntegration.mounts).toEqual([X]);
    world.listings["/r1"] = [entry("/r1", "main", true)];
    world.registry = [task("t0", "/r1")];
    world.owned = [];
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(stubs()).toHaveLength(0), { timeout: 5000 });
    expect(fakeIntegration.unmounts).toEqual([X]);
    // Back at the same path: Session, nothing mounted.
    world.listings["/r1"] = [entry("/r1", "main", true), entry(X, "task/fix", false)];
    world.registry = [task("t0", "/r1"), task("t2", X)];
    world.owned = [X];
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

  it("a worktree listed under two repositories asks the repository it was selected under", async () => {
    world.listings["/r2"] = [entry("/r2", "dev", true), entry(X, "task/fix", false)];
    useRepoTabs().openTab("/r2");
    await mountShell();
    await vi.waitFor(() => expect(container.querySelector(`.ws-group[data-repo="/r2"] .ws-row[data-path="${X}"]`)).not.toBeNull(), {
      timeout: 5000,
    });
    // Under /r2, the second listing: the PR is asked of /r2, not of /r1 listed first.
    useTasks().select(X, { repoPath: "/r2" });
    await settle();
    await choose("integration");
    expect(fakeIntegration.props[X].repoPath).toBe("/r2");
    expect(fakeIntegration.props[X].branch).toBe("task/fix");
    useTasks().select(X, { repoPath: "/r1" });
    await settle();
    expect(fakeIntegration.props[X].repoPath).toBe("/r1");
  });
});
