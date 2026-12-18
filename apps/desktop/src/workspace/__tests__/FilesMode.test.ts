// @vitest-environment jsdom
/**
 * FilesMode — the task's changes list, the tree switch and the editor area,
 * wired together. As FileExplorerPanel.test.ts does, `utils/backend` and
 * `utils/backend-task-changes` are replaced (the Rust and parity tests hold
 * the git behaviour; here only the wiring is under test), the virtualizer is
 * a UI-library stand-in that renders every row, and DiffViewer is a stub that
 * shows which diff it got.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import en from "../../locales/en";
import type { RepoChangeEvent } from "../../utils/backend";
import type { RepoChangeKind } from "../../composables/useRepoWatcher";
import type { TaskChangedFile, TaskChanges } from "../../utils/backend-task-changes";

const HUNK = { header: "@@ -1 +1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [] };

const disk: Record<string, string> = { "a.ts": "const a = 1;\n", "s.ts": "const s = 1;\n", "other.ts": "o\n" };
const state = {
  changes: null as unknown as TaskChanges,
  status: { staged: [], unstaged: [], untracked: [], conflicted: [] } as {
    staged: Array<{ path: string; status: string }>;
    unstaged: Array<{ path: string; status: string }>;
    untracked: string[];
    conflicted: string[];
  },
};

vi.mock("../../utils/backend", async (importOriginal) => ({
  // The commit section (TaskCommitPanel) pulls the AI and review modules in:
  // the rest of the backend is the real one, outside Tauri.
  ...(await importOriginal<typeof import("../../utils/backend")>()),
  isTauri: () => false,
  detectClaudeCli: vi.fn(async () => ({ found: false, logged_in: false })),
  scanSecrets: vi.fn(async () => []),
  readGitwandrc: vi.fn(async () => ""),
  gitExec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
  gitStage: vi.fn(async () => {}),
  gitUnstage: vi.fn(async () => {}),
  readFile: vi.fn(async (_cwd: string, path: string) => {
    const c = disk[path];
    if (c === undefined) throw new Error(`no such file: ${path}`);
    return c;
  }),
  writeFile: vi.fn(async () => {}),
  listRepoDir: vi.fn(async () => ({
    entries: Object.keys(disk).map((name) => ({ name, path: name, kind: "file", ignored: false, size: 5 })),
    truncated: false,
  })),
  getGitStatus: vi.fn(async () => ({ ...state.status })),
  getGitBlame: vi.fn(async () => []),
  getGitDiff: vi.fn(async (_cwd: string, path: string, staged: boolean) => ({
    path: staged ? `${path}@index` : `${path}@worktree`,
    hunks: [HUNK],
  })),
  readFileAtRevision: vi.fn(async () => ({ bytesBase64: "", byteLength: 0, mime: "text/plain", absent: false })),
  openInEditor: vi.fn(async () => {}),
  revealInFileManager: vi.fn(async () => {}),
  clipboardWriteText: vi.fn(async () => true),
  pathExists: vi.fn(async () => false),
  workspaceRead: vi.fn(async () => {
    throw new Error("no workspace file");
  }),
  workspaceWrite: vi.fn(async () => {}),
}));
vi.mock("../../utils/backend-task-changes", () => ({
  taskChanges: vi.fn(async () => state.changes),
  taskFileDiff: vi.fn(async (_cwd: string, path: string, mergeBase: string) => ({
    path: `${path}@since-${mergeBase}`,
    hunks: [HUNK],
  })),
}));
vi.mock("@tanstack/vue-virtual", async () => {
  const { shallowRef, triggerRef } = await import("vue");
  return {
    useVirtualizer: (options: { count: number }) => {
      const inst = {
        options,
        setOptions(next: { count: number }) {
          Object.assign(inst.options, next);
          triggerRef(r);
        },
        getVirtualItems: () =>
          Array.from({ length: inst.options.count }, (_, i) => ({ index: i, key: i, start: i * 30, size: 30 })),
        getTotalSize: () => inst.options.count * 30,
        measureElement: () => {},
        scrollToIndex: () => {},
      };
      const r = shallowRef(inst);
      return r;
    },
  };
});
vi.mock("../../components/DiffViewer.vue", async () => {
  const { defineComponent, h } = await import("vue");
  return {
    default: defineComponent({
      props: { diff: Object, filePath: String, diffMode: String },
      emits: ["open-file-history", "open-in-editor", "update:diffMode"],
      setup: (p) => () => h("div", { class: "stub-diff", "data-path": (p.diff as { path?: string } | undefined)?.path ?? "" }),
    }),
  };
});

import FilesMode from "../FilesMode.vue";
import { useFileExplorer } from "../../composables/useFileExplorer";
import { WATCH_DEBOUNCE_MS } from "../../composables/useLazyRepoTree";
import { clipboardWriteText, getGitDiff, getGitStatus, listRepoDir, readFile, writeFile } from "../../utils/backend";
import { changedCount } from "../filesChrome";
import { modeCount } from "../sessionChrome";
import { statOf } from "../taskStats";
import { useLogs } from "../../composables/useLogs";
import { taskChanges, taskFileDiff } from "../../utils/backend-task-changes";
import { tw, loadWorkspaceStrings } from "../../utils/workspaceStrings";
import { useI18n } from "../../composables/useI18n";
import fr from "../../locales/workspace/fr";
import { loadCodeMirror } from "../../utils/codemirrorLibs";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";

const TASK = "/task";
const BASE = "b".repeat(40);

const row = (path: string, over: Partial<TaskChangedFile> = {}): TaskChangedFile => ({
  path,
  oldPath: null,
  status: "M",
  additions: 1,
  deletions: 0,
  binary: false,
  uncommitted: false,
  conflicted: false,
  ...over,
});
const list = (files: TaskChangedFile[], over: Partial<TaskChanges> = {}): TaskChanges => ({
  target: { ref: "main", source: "default-branch" },
  mergeBase: BASE,
  diffBase: BASE,
  files,
  truncated: false,
  uncommittedOnly: false,
  reason: null,
  ...over,
});

function fakeWatcher() {
  const handlers: Array<{ kinds: RepoChangeKind[]; handler: (ev: RepoChangeEvent) => void }> = [];
  return {
    on: (kinds: RepoChangeKind[], handler: (ev: RepoChangeEvent) => void) => {
      const h = { kinds, handler };
      handlers.push(h);
      return () => void handlers.splice(handlers.indexOf(h), 1);
    },
    emit(kind: RepoChangeKind, paths: string[] = []) {
      for (const h of [...handlers]) if (h.kinds.includes(kind)) h.handler({ kinds: [kind], paths, truncated: false });
    },
    count: () => handlers.length,
  };
}

let app: App | null = null;
let host: HTMLElement;
let editorRef: InstanceType<typeof FilesMode> | null = null;
let requested: number[] = [];
let emittedChanges: unknown[] = [];
let asked: Array<{ message: string; confirmLabel?: string }> = [];
let answer = true;
let confirmBusy = false;
/** When set, the confirm dialog stays open until it resolves. */
let hold: Promise<void> | null = null;

async function settle(rounds = 15) {
  for (let i = 0; i < rounds; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r, 1));
  }
}

type FakeWatcher = ReturnType<typeof fakeWatcher>;
/** The host's props, reactive: a test can hide the mode or hand it another watcher. */
let hostProps: { shown: boolean; watcher: FakeWatcher | null };

async function mountMode(shown = true, watcher: FakeWatcher | null = fakeWatcher()) {
  requested = [];
  emittedChanges = [];
  hostProps = reactive({ shown, watcher }) as typeof hostProps;
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp(
    defineComponent({
      setup: () => () =>
        h(FilesMode, {
          ref: (r: unknown) => {
            editorRef = r as InstanceType<typeof FilesMode> | null;
          },
          taskPath: TASK,
          shown: hostProps.shown,
          watcher: hostProps.watcher,
          onRequestCloseTab: (id: number) => requested.push(id),
          onChanges: (c: unknown) => emittedChanges.push(c),
        }),
    }),
  );
  app.provide("askConfirm", async (o: { message: string; confirmLabel?: string }) => {
    asked.push(o);
    if (hold) await hold;
    return answer;
  });
  app.provide("askConfirmBusy", () => confirmBusy);
  app.directive("tooltip", {});
  app.mount(host);
  await settle();
  return watcher!;
}
const afterDebounce = async () => {
  await new Promise((r) => setTimeout(r, WATCH_DEBOUNCE_MS + 60));
  await settle();
};

const rows = () => [...host.querySelectorAll<HTMLElement>("[role=option]")];
/** A radio's own text: an `aria-hidden` part (the Changes segment's count) is not its name. */
const ownText = (el: HTMLElement) => {
  const c = el.cloneNode(true) as HTMLElement;
  c.querySelectorAll("[aria-hidden=true]").forEach((x) => x.remove());
  return c.textContent?.trim();
};
const radio = (label: string) => [...host.querySelectorAll<HTMLElement>("[role=radio]")].find((b) => ownText(b) === label)!;
const tabs = () => useFileExplorer().tabsFor(TASK);
const diffPaths = () => [...host.querySelectorAll<HTMLElement>(".stub-diff")].map((d) => d.dataset.path);
const editButton = () =>
  [...host.querySelectorAll<HTMLButtonElement>(".fea__toolbar button")].find((b) => b.title === en.files.toolbarEdit)!;

async function openFromList(path: string) {
  rows().find((r) => r.dataset.path === path)!.click();
  await settle();
}

beforeEach(() => {
  localStorage.clear();
  useFileExplorer().disposeRepo(TASK);
  disk["a.ts"] = "const a = 1;\n";
  state.changes = list([row("a.ts")]);
  state.status = { staged: [], unstaged: [{ path: "a.ts", status: "modified" }], untracked: [], conflicted: [] };
  vi.mocked(getGitDiff).mockClear();
  vi.mocked(taskFileDiff).mockClear();
  vi.mocked(taskChanges).mockClear();
  vi.mocked(getGitStatus).mockClear();
  vi.mocked(writeFile).mockClear();
  asked = [];
  answer = true;
  confirmBusy = false;
  hold = null;
});

afterEach(() => {
  app?.unmount();
  app = null;
  editorRef = null;
  host?.remove();
});

describe("FilesMode", () => {
  it("a_copy_path_that_reports_false_is_logged", async () => {
    vi.mocked(clipboardWriteText).mockResolvedValueOnce(false);
    await mountMode();
    radio(tw("filesModeAllFiles")).click();
    await settle();
    host.querySelector<HTMLElement>("[role=treeitem]")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    await settle();
    [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((b) => b.textContent?.trim() === en.filesView.ctxCopyPath)!.click();
    await settle();
    const logs = useLogs().entries.value;
    expect(logs[logs.length - 1]).toMatchObject({
      level: "error",
      message: en.filesView.copyPathFailed.replace("{0}", "a.ts").replace("{1}", ""),
    });
  });

  it("emits_its_loaded_changes_once", async () => {
    await mountMode();
    expect(emittedChanges).toEqual([state.changes]);
  });

  it("lists_the_changes_and_opens_a_row_on_its_diff_since_start", async () => {
    await mountMode();
    expect(rows().map((r) => r.dataset.path)).toEqual(["a.ts"]);
    await openFromList("a.ts");
    expect(taskFileDiff).toHaveBeenCalledWith(TASK, "a.ts", BASE, undefined);
    expect(diffPaths()).toEqual([`a.ts@since-${BASE}`]);
    expect(radio(en.filesView.preview.sideSinceStart).getAttribute("aria-checked")).toBe("true");
  });

  it("uncommitted_only_rows_open_since_start_against_head", async () => {
    const head = "c".repeat(40);
    state.changes = list([row("a.ts", { uncommitted: true })], { target: null, mergeBase: null, diffBase: head, uncommittedOnly: true, reason: "detached" });
    await mountMode();
    await openFromList("a.ts");
    expect(taskFileDiff).toHaveBeenCalledWith(TASK, "a.ts", head, undefined);
  });

  it("unborn_head_and_files_outside_the_list_use_the_classic_diff", async () => {
    state.changes = list([row("a.ts", { uncommitted: true })], { target: null, mergeBase: null, diffBase: null, uncommittedOnly: true, reason: "no-target" });
    state.status.unstaged.push({ path: "other.ts", status: "modified" });
    await mountMode();
    await openFromList("a.ts");
    expect(taskFileDiff).not.toHaveBeenCalled();
    expect(getGitDiff).toHaveBeenCalledWith(TASK, "a.ts", false);
    // A file only the tree knows (All files) has no row either.
    state.changes = list([row("a.ts")]);
    radio(tw("filesModeAllFiles")).click();
    await settle();
    const item = [...host.querySelectorAll<HTMLElement>("[role=treeitem]")].find((i) => i.textContent?.includes("other.ts"))!;
    item.click();
    await settle();
    expect(getGitDiff).toHaveBeenCalledWith(TASK, "other.ts", false);
    expect(taskFileDiff).not.toHaveBeenCalledWith(TASK, "other.ts", expect.anything(), undefined);
  });

  it("agent_write_to_dirty_tab_keeps_buffer_and_refuses_diff", async () => {
    const watcher = await mountMode();
    await openFromList("a.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    const tab = tabs()[0]!;
    useFileExplorer().updateContent(TASK, tab.id, "my unsaved edit\n");
    await settle();
    // The agent writes the same file.
    disk["a.ts"] = "written by the agent\n";
    watcher.emit("worktree", ["a.ts"]);
    await new Promise((r) => setTimeout(r, WATCH_DEBOUNCE_MS + 60));
    await settle();
    expect(tab.content).toBe("my unsaved edit\n");
    expect(useFileExplorer().isDirty(tab)).toBe(true);
    // The diff reads the disk: refused until the buffer is saved.
    const diffRadio = radio(en.filesView.viewDiff);
    expect(diffRadio.getAttribute("aria-disabled")).toBe("true");
    expect(diffRadio.title).toBe(en.filesView.diffNeedsSave);
    diffRadio.click();
    await settle();
    expect(radio(en.filesView.viewFile).getAttribute("aria-checked")).toBe("true");
    expect(editorRef!.dirtyCount()).toBe(1);
  });

  it("clean_tab_reloads_after_agent_write", async () => {
    const watcher = await mountMode();
    await openFromList("a.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    const tab = tabs()[0]!;
    expect(tab.content).toBe("const a = 1;\n");
    disk["a.ts"] = "written by the agent\n";
    watcher.emit("worktree", ["a.ts"]);
    await new Promise((r) => setTimeout(r, WATCH_DEBOUNCE_MS + 60));
    await settle();
    expect(tab.content).toBe("written by the agent\n");
    expect(useFileExplorer().isDirty(tab)).toBe(false);
  });

  it("switch_to_all_files_keeps_open_tabs", async () => {
    await mountMode();
    await openFromList("a.ts");
    radio(tw("filesModeAllFiles")).click();
    await settle();
    expect(host.querySelector("[role=tree]")).not.toBeNull();
    expect(host.querySelector<HTMLElement>(".cl")!.style.display).toBe("none");
    expect(tabs().map((t) => t.path)).toEqual(["a.ts"]);
    expect(host.querySelectorAll(".fe__tab")).toHaveLength(1);
    radio(tw("filesModeChanges")).click();
    await settle();
    expect(rows()).toHaveLength(1);
    expect(host.querySelectorAll(".fe__tab")).toHaveLength(1);
  });

  it("deleted_file_opens_on_diff_and_cannot_be_edited", async () => {
    state.changes = list([row("gone.ts", { status: "D", uncommitted: true })]);
    state.status = { staged: [], unstaged: [{ path: "gone.ts", status: "deleted" }], untracked: [], conflicted: [] };
    await mountMode();
    await openFromList("gone.ts");
    // It opens on its diff since start.
    expect(diffPaths()).toEqual([`gone.ts@since-${BASE}`]);
    expect(editButton()).toBeUndefined();
    // The File side shows the deleted placeholder, and no Edit.
    radio(en.filesView.viewFile).click();
    await settle();
    expect(host.textContent).toContain(en.filesView.preview.gone);
    expect(host.textContent).not.toContain(en.files.binaryPlaceholder);
    expect(editButton()).toBeUndefined();
  });

  it("deleted_file_committed_only_also_opens_on_diff", async () => {
    state.changes = list([row("gone.ts", { status: "D" })]);
    state.status = { staged: [], unstaged: [], untracked: [], conflicted: [] };
    await mountMode();
    await openFromList("gone.ts");
    expect(diffPaths()).toEqual([`gone.ts@since-${BASE}`]);
    expect(editButton()).toBeUndefined();
  });

  it("staged_only_file_uncommitted_side_is_index", async () => {
    state.changes = list([row("s.ts", { uncommitted: true })]);
    state.status = { staged: [{ path: "s.ts", status: "modified" }], unstaged: [], untracked: [], conflicted: [] };
    await mountMode();
    await openFromList("s.ts");
    radio(en.filesView.preview.sideUncommitted).click();
    await settle();
    expect(getGitDiff).toHaveBeenCalledWith(TASK, "s.ts", true);
    expect(diffPaths()).toEqual(["s.ts@index"]);
  });

  it("conflicted_file_points_to_the_classic_interface", async () => {
    state.changes = list([row("a.ts", { conflicted: true, uncommitted: true })]);
    state.status = { staged: [], unstaged: [], untracked: [], conflicted: ["a.ts"] };
    await mountMode();
    await openFromList("a.ts");
    expect(host.textContent).toContain(en.filesView.preview.conflicted);
    expect(host.textContent).toContain(tw("filesModeResolveInClassic"));
    // No merge editor, no history from here.
    expect(host.textContent).not.toContain(en.filesView.preview.openMergeEditor);
  });

  it("closeActiveTab_is_false_without_a_tab_and_dirtyCount_counts_unsaved_tabs", async () => {
    await mountMode();
    expect(editorRef!.closeActiveTab()).toBe(false);
    expect(editorRef!.dirtyCount()).toBe(0);
    await openFromList("a.ts");
    expect(editorRef!.closeActiveTab()).toBe(true);
    await settle();
    expect(tabs()).toHaveLength(0);
  });

  it("a_dirty_tab_asks_the_host_to_close_and_forceCloseTab_closes_it_for_good", async () => {
    await mountMode();
    await openFromList("a.ts");
    const tab = tabs()[0]!;
    useFileExplorer().updateContent(TASK, tab.id, "unsaved\n");
    await settle();
    expect(editorRef!.closeActiveTab()).toBe(true);
    await settle();
    // Not closed: the host is asked (it confirms, then forces).
    expect(tabs()).toHaveLength(1);
    expect(requested).toEqual([tab.id]);
    expect(editorRef!.tabPath(tab.id)).toBe("a.ts");
    expect(editorRef!.tabPath(999)).toBe("");
    editorRef!.forceCloseTab(tab.id);
    await settle();
    expect(tabs()).toHaveLength(0);
    // A tab that is gone: nothing to do.
    editorRef!.forceCloseTab(tab.id);
  });

  it("catchUp_reads_everything_again_while_shown_and_not_while_hidden", async () => {
    await mountMode();
    vi.mocked(getGitStatus).mockClear();
    editorRef!.catchUp();
    await afterDebounce();
    expect(getGitStatus).toHaveBeenCalledTimes(1);
    hostProps.shown = false;
    await settle();
    vi.mocked(getGitStatus).mockClear();
    editorRef!.catchUp();
    await afterDebounce();
    expect(getGitStatus).not.toHaveBeenCalled();
  });

  it("unmounting_lets_go_of_the_tabs_of_a_task_that_left", async () => {
    await mountMode();
    await openFromList("a.ts");
    expect(tabs()).toHaveLength(1);
    app!.unmount();
    app = null;
    expect(tabs()).toHaveLength(0);
  });

  it("hidden_mode_ignores_watcher_and_focus_then_catches_up_on_show", async () => {
    const watcher = await mountMode(false);
    expect(taskChanges).toHaveBeenCalledTimes(1);
    vi.mocked(taskChanges).mockClear();
    vi.mocked(getGitStatus).mockClear();
    // Another task's events (the watcher follows the task on screen) and focus.
    watcher.emit("worktree", ["a.ts"]);
    watcher.emit("refs");
    window.dispatchEvent(new Event("focus"));
    await afterDebounce();
    expect(taskChanges).not.toHaveBeenCalled();
    expect(getGitStatus).not.toHaveBeenCalled();
    // Shown again: everything is read once more.
    hostProps.shown = true;
    await afterDebounce();
    expect(taskChanges).toHaveBeenCalledTimes(1);
    expect(getGitStatus).toHaveBeenCalledTimes(1);
  });

  it("a_watcher_handed_after_mount_is_followed", async () => {
    await mountMode(true, null);
    const watcher = fakeWatcher();
    hostProps.watcher = watcher;
    await settle();
    expect(watcher.count()).toBeGreaterThan(0);
    vi.mocked(taskChanges).mockClear();
    watcher.emit("refs");
    await afterDebounce();
    expect(taskChanges).toHaveBeenCalledTimes(1);
    // Replaced: the first one is let go.
    const next = fakeWatcher();
    hostProps.watcher = next;
    await settle();
    expect(watcher.count()).toBe(0);
    expect(next.count()).toBeGreaterThan(0);
  });

  it("an_agent_write_reloads_only_the_tabs_it_touched", async () => {
    const watcher = await mountMode();
    await openFromList("a.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    const tab = tabs()[0]!;
    disk["a.ts"] = "written by the agent\n";
    watcher.emit("worktree", ["other.ts"]);
    await afterDebounce();
    expect(tab.content).toBe("const a = 1;\n");
    watcher.emit("worktree", ["a.ts"]);
    await afterDebounce();
    expect(tab.content).toBe("written by the agent\n");
  });

  it("a_tab_whose_file_the_task_deletes_is_read_only_and_not_saved", async () => {
    const watcher = await mountMode();
    await openFromList("a.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    editButton().click();
    await settle();
    const tab = tabs()[0]!;
    useFileExplorer().updateContent(TASK, tab.id, "typed before the delete\n");
    // The agent deletes the file: its row becomes D.
    delete disk["a.ts"];
    state.changes = list([row("a.ts", { status: "D", uncommitted: true })]);
    state.status = { staged: [], unstaged: [{ path: "a.ts", status: "deleted" }], untracked: [], conflicted: [] };
    watcher.emit("worktree", ["a.ts"]);
    watcher.emit("index");
    await afterDebounce();
    if (radio(en.filesView.viewFile).getAttribute("aria-checked") !== "true") {
      radio(en.filesView.viewFile).click();
      await settle();
    }
    expect(host.textContent).toContain(en.filesView.preview.gone);
    // Undo stays available: it is the way back to a clean tab, and cannot save.
    const undo = [...host.querySelectorAll<HTMLButtonElement>(".fea__toolbar button")].find((b) => b.title === en.files.toolbarUndo)!;
    expect(undo.disabled).toBe(false);
    expect(editButton()).toBeUndefined();
    const save = [...host.querySelectorAll<HTMLButtonElement>(".fea__toolbar button")].find((b) => b.title === en.files.toolbarSave);
    expect(save).toBeUndefined();
    host.querySelector<HTMLElement>(".fm")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, ctrlKey: true, bubbles: true }));
    await settle();
    expect(writeFile).not.toHaveBeenCalled();
    expect(tab.content).toBe("typed before the delete\n");
  });

  it("a_deleted_file_the_agent_restores_becomes_editable_text", async () => {
    state.changes = list([row("gone.ts", { status: "D", uncommitted: true })]);
    state.status = { staged: [], unstaged: [{ path: "gone.ts", status: "deleted" }], untracked: [], conflicted: [] };
    const watcher = await mountMode();
    await openFromList("gone.ts");
    expect(tabs()[0]!.binary).toBe(true);
    // The agent puts it back, identical to the base: the row and the status go.
    disk["gone.ts"] = "back again\n";
    state.changes = list([]);
    state.status = { staged: [], unstaged: [], untracked: [], conflicted: [] };
    watcher.emit("worktree", ["gone.ts"]);
    watcher.emit("index");
    await afterDebounce();
    const tab = tabs()[0]!;
    expect(tab.binary).toBe(false);
    expect(tab.content).toBe("back again\n");
    expect(host.textContent).not.toContain(en.files.binaryPlaceholder);
    expect(editButton().disabled).toBe(false);
    delete disk["gone.ts"];
  });

  it("a_file_git_status_reports_deleted_is_read_only_without_a_row", async () => {
    // Past the list's cap, or before the list's refresh lands: no row, but
    // git status already says the file is gone.
    state.changes = list([]);
    await mountMode();
    radio(tw("filesModeAllFiles")).click();
    await settle();
    [...host.querySelectorAll<HTMLElement>("[role=treeitem]")].find((i) => i.textContent?.includes("a.ts"))!.click();
    await settle();
    if (radio(en.filesView.viewFile)?.getAttribute("aria-checked") !== "true") {
      radio(en.filesView.viewFile)?.click();
      await settle();
    }
    editButton().click();
    await settle();
    const tab = tabs()[0]!;
    useFileExplorer().updateContent(TASK, tab.id, "edited\n");
    state.status = { staged: [], unstaged: [{ path: "a.ts", status: "deleted" }], untracked: [], conflicted: [] };
    await editorRef!.$nextTick();
    hostProps.watcher!.emit("index");
    await afterDebounce();
    // Unlocked before, read-only now: no Edit (nor Lock) to offer.
    expect(editButton()).toBeUndefined();
    host.querySelector<HTMLElement>(".fm")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, ctrlKey: true, bubbles: true }));
    await settle();
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("a_batch_naming_a_folder_reloads_the_tabs_under_it", async () => {
    disk["src/x.ts"] = "x = 1\n";
    state.changes = list([row("src/x.ts")]);
    state.status = { staged: [], unstaged: [{ path: "src/x.ts", status: "modified" }], untracked: [], conflicted: [] };
    const watcher = await mountMode();
    await openFromList("src/x.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    disk["src/x.ts"] = "x = 2\n";
    watcher.emit("worktree", ["src/"]);
    await afterDebounce();
    expect(tabs()[0]!.content).toBe("x = 2\n");
    delete disk["src/x.ts"];
  });

  it("hiding_gives_up_the_keyboard_focus_held_inside_and_keeps_a_focus_outside", async () => {
    await mountMode();
    await openFromList("a.ts");
    const inside = host.querySelector<HTMLElement>(".fm__seg-btn")!;
    inside.focus();
    expect(document.activeElement).toBe(inside);
    hostProps.shown = false;
    await nextTick();
    // Before the next flush ends: the host's focus-on-show runs after it.
    expect(host.querySelector(".fm")!.contains(document.activeElement)).toBe(false);
    hostProps.shown = true;
    await settle();
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    outside.focus();
    hostProps.shown = false;
    await settle();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("the_root_names_its_task_for_the_host", async () => {
    await mountMode();
    expect(host.querySelector<HTMLElement>(".fm")!.dataset.scope).toBe(TASK);
  });

  it("tabPath_is_empty_for_a_gone_tab_and_the_host_is_not_asked", async () => {
    await mountMode();
    expect(editorRef!.tabPath(12345)).toBe("");
  });

  it("a_reload_scheduled_before_hiding_does_not_run_while_hidden", async () => {
    const watcher = await mountMode();
    vi.mocked(taskChanges).mockClear();
    watcher.emit("refs");
    hostProps.shown = false;
    await afterDebounce();
    expect(taskChanges).not.toHaveBeenCalled();
  });

  it("a_real_binary_tab_is_never_read_again", async () => {
    disk["logo.png"] = "";
    state.changes = list([row("logo.png", { binary: true })]);
    state.status = { staged: [], unstaged: [{ path: "logo.png", status: "modified" }], untracked: [], conflicted: [] };
    vi.mocked(readFile).mockImplementation(async (_cwd: string, path: string) => {
      if (path === "logo.png") throw new Error("stream did not contain valid UTF-8");
      const c = disk[path];
      if (c === undefined) throw new Error(`no such file: ${path}`);
      return c;
    });
    try {
      const watcher = await mountMode();
      await openFromList("logo.png");
      expect(tabs()[0]!.binary).toBe(true);
      vi.mocked(readFile).mockClear();
      watcher.emit("worktree", ["logo.png"]);
      await afterDebounce();
      hostProps.shown = false;
      await settle();
      hostProps.shown = true;
      await afterDebounce();
      expect(vi.mocked(readFile).mock.calls.filter(([, p]) => p === "logo.png")).toEqual([]);
    } finally {
      vi.mocked(readFile).mockImplementation(async (_cwd: string, path: string) => {
        const c = disk[path];
        if (c === undefined) throw new Error(`no such file: ${path}`);
        return c;
      });
      delete disk["logo.png"];
    }
  });

  it("a_real_binary_the_task_deletes_then_restores_is_read_once", async () => {
    const binaryRead = async (_cwd: string, path: string) => {
      if (path === "video.mp4") {
        if (!("video.mp4" in disk)) throw new Error("No such file or directory");
        throw new Error("stream did not contain valid UTF-8");
      }
      const c = disk[path];
      if (c === undefined) throw new Error(`no such file: ${path}`);
      return c;
    };
    vi.mocked(readFile).mockImplementation(binaryRead);
    state.changes = list([row("video.mp4", { status: "D", binary: true, uncommitted: true })]);
    state.status = { staged: [], unstaged: [{ path: "video.mp4", status: "deleted" }], untracked: [], conflicted: [] };
    try {
      const watcher = await mountMode();
      await openFromList("video.mp4");
      expect(tabs()[0]!.binary).toBe(true);
      // Restored, as the same binary: nothing left in the list or the status.
      disk["video.mp4"] = "";
      state.changes = list([]);
      state.status = { staged: [], unstaged: [], untracked: [], conflicted: [] };
      watcher.emit("index");
      await afterDebounce();
      vi.mocked(readFile).mockClear();
      watcher.emit("worktree", ["video.mp4"]);
      await afterDebounce();
      for (let i = 0; i < 2; i++) {
        hostProps.shown = false;
        await settle();
        hostProps.shown = true;
        await afterDebounce();
      }
      expect(vi.mocked(readFile).mock.calls.filter(([, p]) => p === "video.mp4")).toHaveLength(1);
      expect(tabs()[0]!.binary).toBe(true);
    } finally {
      vi.mocked(readFile).mockImplementation(async (_cwd: string, path: string) => {
        const c = disk[path];
        if (c === undefined) throw new Error(`no such file: ${path}`);
        return c;
      });
      delete disk["video.mp4"];
    }
  });

  it("a_reloaded_tab_keeps_its_cursor_line_and_column", async () => {
    disk["a.ts"] = "one\ntwo\nthree\n";
    const watcher = await mountMode();
    await openFromList("a.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    const libs = await loadCodeMirror();
    const view = () => libs.EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    // Cursor on line 2, column 2.
    view().dispatch({ selection: { anchor: view().state.doc.line(2).from + 2 } });
    // The agent inserts a line at the end and rewrites line 1 longer.
    disk["a.ts"] = "one one one\ntwo\nthree\nfour\n";
    watcher.emit("worktree", ["a.ts"]);
    await afterDebounce();
    expect(view().state.doc.toString()).toBe("one one one\ntwo\nthree\nfour\n");
    const head = view().state.selection.main.head;
    const line = view().state.doc.lineAt(head);
    expect([line.number, head - line.from]).toEqual([2, 2]);
  });

  it("uncommitted_only_side_is_since_last_commit", async () => {
    const head = "c".repeat(40);
    state.changes = list([row("a.ts", { uncommitted: true })], { target: null, mergeBase: null, diffBase: head, uncommittedOnly: true, reason: "detached" });
    await mountMode();
    await openFromList("a.ts");
    expect(radio(tw("filesModeSideSinceHead")).getAttribute("aria-checked")).toBe("true");
    expect(radio(en.filesView.preview.sideSinceStart)).toBeUndefined();
  });

  it("hidden_mode_is_not_displayed", async () => {
    await mountMode(false);
    expect(host.querySelector<HTMLElement>(".fm")!.style.display).toBe("none");
  });
  describe("changed on disk", () => {
    // The "changed on disk" notice is the one with a Reload button (the deleted notice has none).
    const notice = () =>
      [...host.querySelectorAll(".fe__notice")].find((n) => n.querySelector("button"))?.textContent ?? "";
    const saveButton = () =>
      [...host.querySelectorAll<HTMLButtonElement>(".fea__toolbar button")].find((b) => b.title === en.files.toolbarSave)!;
    let lastWatcher: FakeWatcher;
    async function dirtyThenAgentWrites(agent: string) {
      const watcher = (lastWatcher = await mountMode());
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      const tab = tabs()[0]!;
      useFileExplorer().updateContent(TASK, tab.id, "my unsaved edit\n");
      await settle();
      disk["a.ts"] = agent;
      watcher.emit("worktree", ["a.ts"]);
      await afterDebounce();
      return tab;
    }

    it("a_dirty_tab_the_agent_rewrote_shows_a_notice_and_save_asks", async () => {
      const tab = await dirtyThenAgentWrites("written by the agent\n");
      expect(notice()).toContain(tw("filesModeDiskNotice"));
      // Cancel: nothing written, the buffer stays dirty.
      answer = false;
      saveButton().click();
      await settle();
      expect(asked.map((a) => a.message)).toEqual([tw("filesModeOverwriteMsg", "a.ts")]);
      expect(asked[0].confirmLabel).toBe(tw("filesModeOverwrite"));
      expect(writeFile).not.toHaveBeenCalled();
      expect(tab.content).toBe("my unsaved edit\n");
      expect(notice()).toContain(tw("filesModeDiskNotice"));
      // Overwrite: written, the mark clears.
      answer = true;
      saveButton().click();
      await settle();
      expect(writeFile).toHaveBeenCalledWith(TASK, "a.ts", "my unsaved edit\n");
      expect(notice()).not.toContain(tw("filesModeDiskNotice"));
    });

    it("reload_from_disk_discards_the_buffer_after_a_confirm", async () => {
      const tab = await dirtyThenAgentWrites("written by the agent\n");
      const reload = [...host.querySelectorAll<HTMLButtonElement>(".fe__notice button")][0]!;
      answer = false;
      reload.click();
      await settle();
      expect(tab.content).toBe("my unsaved edit\n");
      answer = true;
      reload.click();
      await settle();
      expect(tab.content).toBe("written by the agent\n");
      expect(useFileExplorer().isDirty(tab)).toBe(false);
      expect(notice()).not.toContain(tw("filesModeDiskNotice"));
    });

    it("an_agent_write_identical_to_the_loaded_content_shows_nothing", async () => {
      await dirtyThenAgentWrites("const a = 1;\n");
      expect(notice()).not.toContain(tw("filesModeDiskNotice"));
      saveButton().click();
      await settle();
      expect(asked).toEqual([]);
      expect(writeFile).toHaveBeenCalled();
    });

    it("a_clean_tab_still_reloads_silently", async () => {
      const watcher = await mountMode();
      await openFromList("a.ts");
      disk["a.ts"] = "written by the agent\n";
      watcher.emit("worktree", ["a.ts"]);
      await afterDebounce();
      expect(tabs()[0]!.content).toBe("written by the agent\n");
      expect(notice()).not.toContain(tw("filesModeDiskNotice"));
      expect(asked).toEqual([]);
    });

    it("the_notice_and_reload_button_follow_the_language", async () => {
      await dirtyThenAgentWrites("written by the agent\n");
      try {
        useI18n().setLocale("fr");
        await loadWorkspaceStrings("fr");
        await settle();
        expect(notice()).toContain(fr.filesModeDiskNotice);
        const btn = [...host.querySelectorAll<HTMLButtonElement>(".fe__notice button")][0]!;
        expect(btn.textContent).toContain(fr.filesModeReload);
      } finally {
        useI18n().setLocale("en");
      }
    });

    it("a_keystroke_typed_during_the_clean_reload_read_does_not_hide_the_agent_write", async () => {
      const watcher = await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      const tab = tabs()[0]!;
      let land!: (v: string) => void;
      vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => { land = r; }));
      watcher.emit("worktree", ["a.ts"]);
      await new Promise((r) => setTimeout(r, WATCH_DEBOUNCE_MS + 60));
      useFileExplorer().updateContent(TASK, tab.id, "typed during the read\n");
      disk["a.ts"] = "written by the agent\n"; // Save reads the disk itself
      land("written by the agent\n");
      await settle();
      expect(notice()).toContain(tw("filesModeDiskNotice"));
      saveButton().click();
      await settle();
      expect(asked.map((a) => a.message)).toEqual([tw("filesModeOverwriteMsg", "a.ts")]);
    });

    it("a_marked_tab_the_user_undoes_back_to_the_loaded_text_is_reloaded_from_disk", async () => {
      const tab = await dirtyThenAgentWrites("written by the agent\n");
      expect(notice()).toContain(tw("filesModeDiskNotice"));
      useFileExplorer().updateContent(TASK, tab.id, tab.originalContent);
      await settle();
      expect(tab.content).toBe("written by the agent\n");
      expect(useFileExplorer().isDirty(tab)).toBe(false);
      expect(notice()).toBe("");
      expect(asked).toEqual([]);
    });

    it("overlapping_reads_apply_in_start_order_not_arrival_order", async () => {
      const watcher = await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      const tab = tabs()[0]!;
      useFileExplorer().updateContent(TASK, tab.id, "my unsaved edit\n");
      await settle();
      const lands: Array<(v: string) => void> = [];
      for (let i = 0; i < 2; i++) vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => lands.push(r)));
      watcher.emit("worktree", ["a.ts"]);
      await new Promise((r) => setTimeout(r, WATCH_DEBOUNCE_MS + 60));
      watcher.emit("worktree", ["a.ts"]);
      await new Promise((r) => setTimeout(r, WATCH_DEBOUNCE_MS + 60));
      expect(lands).toHaveLength(2);
      lands[1]!("written by the agent\n"); // the newer read lands first: marks
      await settle();
      expect(notice()).toContain(tw("filesModeDiskNotice"));
      lands[0]!("const a = 1;\n"); // the older one (the original text) lands last: dropped
      await settle();
      expect(notice()).toContain(tw("filesModeDiskNotice"));
    });

    it("save_does_not_ask_over_a_confirm_that_is_already_open", async () => {
      await dirtyThenAgentWrites("written by the agent\n");
      confirmBusy = true;
      saveButton().click();
      await settle();
      expect(asked).toEqual([]);
      expect(writeFile).not.toHaveBeenCalled();
      expect(notice()).toContain(tw("filesModeDiskNotice"));
    });

    it("a_failed_reload_read_keeps_the_buffer_and_logs_it", async () => {
      const tab = await dirtyThenAgentWrites("written by the agent\n");
      vi.mocked(readFile).mockRejectedValueOnce(new Error("boom"));
      [...host.querySelectorAll<HTMLButtonElement>(".fe__notice button")][0]!.click();
      await settle();
      expect(tab.content).toBe("my unsaved edit\n");
      const logs = useLogs().entries.value;
      expect(logs[logs.length - 1]).toMatchObject({
        level: "error",
        message: tw("filesModeReloadFailed", "a.ts", "boom"),
      });
    });

    it("a_deleted_file_shows_only_the_deleted_notice", async () => {
      await dirtyThenAgentWrites("written by the agent\n");
      state.changes = list([row("a.ts", { status: "D" })]);
      lastWatcher.emit("worktree", ["a.ts"]);
      await afterDebounce();
      const notices = [...host.querySelectorAll(".fe__notice")].map((n) => n.textContent ?? "");
      expect(notices.some((n) => n.includes(en.filesView.preview.gone))).toBe(true);
      expect(notices.some((n) => n.includes(tw("filesModeDiskNotice")))).toBe(false);
    });

    const saveKey = () =>
      host.querySelector<HTMLElement>(".fm")!.dispatchEvent(new KeyboardEvent("keydown", { key: "s", metaKey: true, ctrlKey: true, bubbles: true }));
    const view = async () => {
      const libs = await loadCodeMirror();
      return libs.EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    };

    it("cmd_s_on_a_marked_tab_asks_the_overwrite_question", async () => {
      await dirtyThenAgentWrites("written by the agent\n");
      answer = false;
      saveKey();
      await settle();
      expect(asked.map((a) => a.message)).toEqual([tw("filesModeOverwriteMsg", "a.ts")]);
      expect(writeFile).not.toHaveBeenCalled();
    });

    it("reload_from_disk_keeps_the_cursor_line_and_column", async () => {
      disk["a.ts"] = "one\ntwo\nthree\n";
      const watcher = await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      const v = await view();
      v.dispatch({ changes: { from: 0, to: 3, insert: "uno" } }); // dirty
      v.dispatch({ selection: { anchor: v.state.doc.line(2).from + 2 } });
      await settle();
      disk["a.ts"] = "one one one\ntwo\nthree\nfour\n";
      watcher.emit("worktree", ["a.ts"]);
      await afterDebounce();
      expect(notice()).toContain(tw("filesModeDiskNotice"));
      [...host.querySelectorAll<HTMLButtonElement>(".fe__notice button")][0]!.click();
      await settle();
      const now = await view();
      expect(now.state.doc.toString()).toBe("one one one\ntwo\nthree\nfour\n");
      const head = now.state.selection.main.head;
      const line = now.state.doc.lineAt(head);
      expect([line.number, head - line.from]).toEqual([2, 2]);
    });

    it("undo_to_clean_through_the_editor_view_reloads_the_disk_version", async () => {
      const tab = await dirtyThenAgentWrites("written by the agent\n");
      const v = await view();
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: tab.originalContent } });
      await settle();
      expect(tab.content).toBe("written by the agent\n");
      expect(notice()).toBe("");
    });

    it("a_save_that_waits_on_the_overwrite_dialog_does_not_recreate_a_file_deleted_meanwhile", async () => {
      await dirtyThenAgentWrites("written by the agent\n");
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      saveButton().click();
      await settle();
      expect(asked).toHaveLength(1);
      state.changes = list([row("a.ts", { status: "D" })]);
      lastWatcher.emit("worktree", ["a.ts"]);
      await afterDebounce();
      release();
      await settle();
      expect(writeFile).not.toHaveBeenCalled();
    });

    it("a_save_queued_behind_the_dialog_does_not_ask_again_about_a_file_deleted_meanwhile", async () => {
      await dirtyThenAgentWrites("written by the agent\n");
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      saveButton().click();
      await settle();
      saveButton().click(); // waits behind the open question
      await settle();
      state.changes = list([row("a.ts", { status: "D" })]);
      lastWatcher.emit("worktree", ["a.ts"]);
      await afterDebounce();
      release(); // answered: overwrite, but the file is gone
      await settle();
      expect(asked).toHaveLength(1);
      expect(writeFile).not.toHaveBeenCalled();
    });

    it("a_save_inside_the_watcher_debounce_still_asks_when_the_disk_differs", async () => {
      await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      useFileExplorer().updateContent(TASK, tabs()[0]!.id, "my unsaved edit\n");
      await settle();
      disk["a.ts"] = "written by the agent\n"; // no watcher event yet: no mark
      answer = false;
      saveButton().click();
      await settle();
      expect(asked.map((a) => a.message)).toEqual([tw("filesModeOverwriteMsg", "a.ts")]);
      expect(writeFile).not.toHaveBeenCalled();
    });

    it("an_unreadable_file_at_save_time_does_not_block_the_save", async () => {
      await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      useFileExplorer().updateContent(TASK, tabs()[0]!.id, "my unsaved edit\n");
      await settle();
      vi.mocked(readFile).mockRejectedValueOnce(new Error("boom"));
      saveButton().click();
      await settle();
      expect(asked).toEqual([]);
      expect(writeFile).toHaveBeenCalledWith(TASK, "a.ts", "my unsaved edit\n");
    });

    it("an_undone_marked_tab_keeps_its_mark_when_the_disk_read_fails", async () => {
      const tab = await dirtyThenAgentWrites("written by the agent\n");
      vi.mocked(readFile).mockRejectedValueOnce(new Error("boom")).mockRejectedValueOnce(new Error("boom"));
      useFileExplorer().updateContent(TASK, tab.id, tab.originalContent);
      await settle();
      expect(tab.content).toBe("const a = 1;\n");
      useFileExplorer().updateContent(TASK, tab.id, "typed again\n");
      await settle();
      expect(notice()).toContain(tw("filesModeDiskNotice"));
    });

    it("an_undone_tab_that_turns_dirty_again_before_its_turn_keeps_its_mark", async () => {
      const watcher = (lastWatcher = await mountMode());
      const ex = useFileExplorer();
      const a = await ex.openTab(TASK, TASK, "a.ts", true);
      disk["s.ts"] = "const s = 1;\n";
      const s2 = await ex.openTab(TASK, TASK, "s.ts", true);
      await settle();
      ex.updateContent(TASK, a.id, "edit a\n");
      ex.updateContent(TASK, s2.id, "edit s\n");
      await settle();
      disk["a.ts"] = "agent a\n";
      disk["s.ts"] = "agent s\n";
      watcher.emit("worktree", ["a.ts", "s.ts"]);
      await afterDebounce();
      let land!: (v: string) => void;
      vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => (land = r)));
      ex.updateContent(TASK, a.id, a.originalContent);
      ex.updateContent(TASK, s2.id, s2.originalContent);
      await settle();
      ex.updateContent(TASK, s2.id, "typed again\n"); // before its turn in the loop
      land("agent a\n");
      await settle();
      ex.setActive(TASK, s2.id);
      await settle();
      expect(notice()).toContain(tw("filesModeDiskNotice"));
      answer = false;
      saveButton().click();
      await settle();
      expect(asked.map((x) => x.message)).toEqual([tw("filesModeOverwriteMsg", "s.ts")]);
    });

    it("a_save_whose_read_is_superseded_by_a_watcher_read_still_asks_before_overwriting", async () => {
      const watcher = await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      useFileExplorer().updateContent(TASK, tabs()[0]!.id, "my unsaved edit\n");
      await settle();
      disk["a.ts"] = "written by the agent\n";
      const lands: Array<(v: string) => void> = [];
      for (let i = 0; i < 2; i++) vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => lands.push(r)));
      answer = false;
      saveButton().click(); // Save's read (held), inside the watcher debounce
      await settle();
      watcher.emit("worktree", ["a.ts"]);
      await new Promise((r) => setTimeout(r, WATCH_DEBOUNCE_MS + 60));
      expect(lands).toHaveLength(2); // the watcher's read now supersedes Save's
      lands[0]!("written by the agent\n"); // Save's read lands first
      await settle();
      expect(asked.map((a) => a.message)).toEqual([tw("filesModeOverwriteMsg", "a.ts")]);
      expect(writeFile).not.toHaveBeenCalled();
      lands[1]!("written by the agent\n");
      await settle();
      expect(writeFile).not.toHaveBeenCalled();
    });

    it("a_second_save_during_the_first_write_does_not_ask_about_the_users_own_write", async () => {
      await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      useFileExplorer().updateContent(TASK, tabs()[0]!.id, "my unsaved edit\n");
      await settle();
      let written!: () => void;
      vi.mocked(writeFile).mockImplementationOnce(() => new Promise<void>((r) => (written = r)));
      saveButton().click(); // press 1: disk unchanged, its write is held
      await settle();
      expect(writeFile).toHaveBeenCalledTimes(1);
      let lands!: (v: string) => void;
      vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => (lands = r)));
      useFileExplorer().updateContent(TASK, tabs()[0]!.id, "my unsaved edit, and more\n");
      await settle();
      saveButton().click(); // press 2, inside the write: it waits, then reads (held)
      await settle();
      disk["a.ts"] = "my unsaved edit\n";
      written(); // press 1's write lands, the tab's baseline moves on
      await settle();
      lands("my unsaved edit\n"); // press 2 reads the user's own write
      await settle();
      expect(asked).toEqual([]);
      expect(writeFile).toHaveBeenCalledTimes(2);
      expect(writeFile).toHaveBeenLastCalledWith(TASK, "a.ts", "my unsaved edit, and more\n");
    });

    it("a_second_save_waits_for_the_first_write_and_asks_about_an_agent_write_that_landed_after_it", async () => {
      await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      useFileExplorer().updateContent(TASK, tabs()[0]!.id, "my unsaved edit\n");
      await settle();
      let written!: () => void;
      vi.mocked(writeFile).mockImplementationOnce(() => new Promise<void>((r) => (written = r)));
      saveButton().click(); // press 1: its write is held
      await settle();
      useFileExplorer().updateContent(TASK, tabs()[0]!.id, "more edits\n");
      await settle();
      answer = false;
      saveButton().click(); // press 2, inside the write
      await settle();
      disk["a.ts"] = "written by the agent\n"; // lands after press 1's write, before press 2's read
      written();
      await settle();
      expect(asked.map((a) => a.message)).toEqual([tw("filesModeOverwriteMsg", "a.ts")]);
      expect(writeFile).toHaveBeenCalledTimes(1);
    });

    it("a_second_save_pressed_while_the_first_question_is_open_waits_and_does_not_ask_again", async () => {
      await dirtyThenAgentWrites("written by the agent\n");
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      saveButton().click();
      await settle();
      saveButton().click(); // the first question is still open
      await settle();
      expect(asked).toHaveLength(1);
      expect(writeFile).not.toHaveBeenCalled();
      release(); // answered: overwrite
      await settle();
      expect(asked).toHaveLength(1);
      expect(writeFile).toHaveBeenCalledTimes(1);
    });

    it("saves_pressed_while_the_first_question_is_open_are_dropped_when_it_is_refused", async () => {
      await dirtyThenAgentWrites("written by the agent\n");
      let release!: () => void;
      hold = new Promise<void>((r) => (release = r));
      answer = false;
      saveButton().click();
      await settle();
      saveButton().click(); // the first question is still open
      saveButton().click();
      await settle();
      release(); // answered: keep my buffer, do not overwrite
      await settle();
      expect(asked).toHaveLength(1); // not asked again for the waiting presses
      expect(writeFile).not.toHaveBeenCalled();
      hold = null;
      saveButton().click(); // a later press asks again
      await settle();
      expect(asked).toHaveLength(2);
    });

    it("reload_from_disk_keeps_keystrokes_typed_during_its_read", async () => {
      const tab = await dirtyThenAgentWrites("written by the agent\n");
      let land!: (v: string) => void;
      vi.mocked(readFile).mockImplementationOnce(() => new Promise<string>((r) => (land = r)));
      [...host.querySelectorAll<HTMLButtonElement>(".fe__notice button")][0]!.click();
      await settle();
      useFileExplorer().updateContent(TASK, tab.id, "typed during the read\n");
      land("written by the agent\n");
      await settle();
      expect(tab.content).toBe("typed during the read\n");
      expect(notice()).toContain(tw("filesModeDiskNotice"));
    });

    it("a_failed_write_is_logged_not_an_unhandled_rejection", async () => {
      await mountMode();
      await openFromList("a.ts");
      radio(en.filesView.viewFile).click();
      await settle();
      useFileExplorer().updateContent(TASK, tabs()[0]!.id, "my unsaved edit\n");
      await settle();
      vi.mocked(writeFile).mockRejectedValueOnce(new Error("disk full"));
      saveButton().click();
      await settle();
      const logs = useLogs().entries.value;
      expect(logs[logs.length - 1]).toMatchObject({ level: "error", message: tw("filesModeSaveFailed", "a.ts", "disk full") });
    });
  });

  it("the_empty_state_points_to_the_list_in_changes_and_to_the_tree_in_all_files", async () => {
    await mountMode();
    const empty = () => host.querySelector(".fe__empty")?.textContent?.trim();
    expect(empty()).toBe(tw("filesModeEmptyChanges"));
    radio(tw("filesModeAllFiles")).click();
    await settle();
    expect(empty()).toBe(en.files.emptyHint);
  });

  it("the_empty_state_does_not_point_to_an_empty_list", async () => {
    state.changes = list([]);
    await mountMode();
    expect(host.querySelector(".fe__empty")?.textContent?.trim()).toBe(en.files.emptyHint);
  });

  it("edit_is_hidden_with_no_file_open_and_enabled_with_one", async () => {
    await mountMode();
    expect(editButton()).toBeUndefined();
    await openFromList("a.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    expect(editButton().disabled).toBe(false);
  });

  it("closing_the_last_tab_unlocked_hides_the_edit_actions_and_reopens_locked", async () => {
    await mountMode();
    await openFromList("a.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    editButton().click(); // unlocked: the button now reads Lock
    await settle();
    expect(editButton()).toBeUndefined();
    expect(editorRef!.closeActiveTab()).toBe(true);
    await settle();
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".fea__toolbar button")];
    expect(editButton()).toBeUndefined();
    expect(buttons.find((b) => b.title === en.files.toolbarUndo)).toBeUndefined();
    // The next file opens locked.
    await openFromList("a.ts");
    radio(en.filesView.viewFile).click();
    await settle();
    expect(editButton()?.disabled).toBe(false);
    expect(host.querySelector(".cm-content")?.getAttribute("contenteditable")).toBe("false");
    const after = [...host.querySelectorAll<HTMLButtonElement>(".fea__toolbar button")];
    expect(after.find((b) => b.title === en.files.toolbarUndo), "locked: no undo").toBeUndefined();
  });

  it("the_changes_segment_counts_the_changed_files_once_read", async () => {
    state.changes = list([row("a.ts"), row("b.ts"), row("c.ts")]);
    await mountMode();
    const count = radio(tw("filesModeChanges")).querySelector(".fm__seg-count")!;
    expect(count.textContent).toBe("3");
    expect(count.getAttribute("aria-hidden")).toBe("true");
  });

  it("no_counter_while_unknown_at_0_or_truncated", async () => {
    vi.mocked(taskChanges).mockRejectedValue(new Error("git failed"));
    try {
      await mountMode();
      expect(host.querySelector(".fm__seg-count")).toBeNull();
    } finally {
      vi.mocked(taskChanges).mockImplementation(async () => state.changes);
      app?.unmount();
      host.remove();
    }
    state.changes = list([]);
    await mountMode();
    expect(host.querySelector(".fm__seg-count")).toBeNull();
    app?.unmount();
    host.remove();
    state.changes = list([row("a.ts"), row("b.ts")], { truncated: true });
    await mountMode();
    expect(host.querySelector(".fm__seg-count")).toBeNull();
  });

  it("the_segment_count_equals_the_mode_paths", () => {
    for (const c of [
      list([row("a.ts"), row("b.png", { binary: true, additions: 0, deletions: 0 })]),
      list([]),
      list([row("a.ts")], { truncated: true }),
    ]) {
      expect(changedCount(c)).toBe(modeCount(statOf(c)));
    }
  });

  it("whole_repository_is_a_small_link", async () => {
    vi.mocked(listRepoDir).mockResolvedValueOnce({
      entries: [{ name: "src", path: "src", kind: "dir", ignored: false, size: 0 }],
      truncated: false,
    });
    await mountMode();
    radio(tw("filesModeAllFiles")).click();
    await settle();
    const folder = [...host.querySelectorAll<HTMLElement>("[role=treeitem]")].find((i) => i.textContent?.includes("src"))!;
    folder.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true }));
    await settle();
    [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find((b) => b.textContent?.trim() === en.filesView.ctxScopeHere)!.click();
    await settle();
    const whole = host.querySelector<HTMLButtonElement>(".fm__scope button")!;
    expect(whole.textContent?.trim()).toBe(en.scope.wholeRepo);
    expect([...whole.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--link", "ws-btn--sm"]));
    expect(whole.classList.contains("btn--ghost")).toBe(false);
  });

  describe("commit section", () => {
    const panel = () => host.querySelector<HTMLElement>(".fm__left .tcp");
    const head = () => host.querySelector<HTMLButtonElement>(".tcp__head")!;

    it("sits_in_the_left_pane_under_the_list_with_the_file_count", async () => {
      state.status = {
        staged: [{ path: "s.ts", status: "modified" }],
        unstaged: [{ path: "a.ts", status: "modified" }],
        untracked: ["n.ts"],
        conflicted: [],
      };
      await mountMode();
      const left = host.querySelector<HTMLElement>(".fm__left")!;
      expect(panel()).not.toBeNull();
      // After the list: at the bottom of the pane.
      expect(left.lastElementChild!.contains(panel())).toBe(true);
      expect(host.querySelector(".tcp__count")!.textContent).toBe(tw("filesModeCountOther", 3));
    });

    it("keeps_its_fold_across_changes_and_all_files", async () => {
      await mountMode();
      expect(host.querySelector(".tcp__body")).not.toBeNull();
      head().click();
      await settle();
      expect(host.querySelector(".tcp__body")).toBeNull();
      radio(tw("filesModeAllFiles")).click();
      await settle();
      expect(host.querySelector(".tcp__body")).toBeNull();
      radio(tw("filesModeChanges")).click();
      await settle();
      expect(host.querySelector(".tcp__body")).toBeNull();
      expect(head().getAttribute("aria-expanded")).toBe("false");
      head().click();
      await settle();
      expect(host.querySelector(".tcp__body")).not.toBeNull();
    });

    it("a_row_click_opens_the_file_in_the_editor", async () => {
      await mountMode();
      host.querySelector<HTMLElement>(".tcp__row[data-path='a.ts'] .tcp__open")!.click();
      await settle();
      expect(tabs().map((t) => t.path)).toEqual(["a.ts"]);
    });

    it("the_editor_shortcuts_do_not_fire_from_the_commit_message", async () => {
      await mountMode();
      await openFromList("a.ts");
      expect(tabs()).toHaveLength(1);
      const summary = host.querySelector<HTMLInputElement>(".tcp__summary")!;
      summary.dispatchEvent(new KeyboardEvent("keydown", { key: "w", metaKey: true, ctrlKey: true, bubbles: true }));
      await settle();
      expect(tabs()).toHaveLength(1);
      host.querySelector<HTMLElement>(".fm")!.dispatchEvent(new KeyboardEvent("keydown", { key: "w", metaKey: true, ctrlKey: true, bubbles: true }));
      await settle();
      expect(tabs()).toHaveLength(0);
    });
  });
});

describe("look", () => {
  const sfc = readFileSync(resolve(__dirname, "../FilesMode.vue"), "utf8");
  const css = strip(/<style scoped>([\s\S]*?)<\/style>/.exec(sfc)?.[1] ?? "");
  afterEach(() => {
    delete disk["src/a.ts"];
    delete disk["lib/b.ts"];
    useFileExplorer().disposeRepo("/task2");
  });
  const has = (sel: string, decl: string) => ruleBodies(css, sel).replace(/\s+/g, " ").includes(decl);

  it("the_resizer_keyboard_mark_is_the_solid_accent_and_hover_keeps_the_soft_tint", () => {
    // The soft tint is about 1.1:1 on the inset; the accent is pinned at 3:1 in the contrast test.
    expect(has(".fm__resize:focus-visible", "background: var(--ws-accent)")).toBe(true);
    expect(has(".fm__resize:focus-visible", "outline: none")).toBe(true);
    expect(has(".fm__resize:hover", "background: var(--ws-accent-soft)")).toBe(true);
    expect(ruleBodies(css, ".fm__resize:focus-visible")).not.toContain("--ws-accent-soft");
  });

  it("the_toolbar_sits_in_the_header_row_after_the_path", async () => {
    disk["src/a.ts"] = "x\n";
    state.changes = list([row("src/a.ts")]);
    await mountMode();
    await openFromList("src/a.ts");
    const head = host.querySelector(".fm__head")!;
    const toolbar = head.querySelector(".fea__toolbar")!;
    const path = head.querySelector<HTMLElement>(".fm__path")!;
    expect(toolbar).toBeTruthy();
    expect(path.textContent).toBe("src/a.ts");
    expect(path.title).toBe("src/a.ts");
    expect(path.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("with_no_file_open_the_header_holds_the_toolbar_alone", async () => {
    await mountMode();
    const head = host.querySelector(".fm__head")!;
    expect(head.querySelector(".fm__path")).toBeNull();
    expect(head.querySelector(".fea__toolbar")).toBeTruthy();
    expect(head.querySelectorAll(".fea__toolbar button")).toHaveLength(0);
  });

  it("the_toolbar_shows_only_the_actions_that_can_act", async () => {
    await mountMode();
    await openFromList("a.ts");
    const titles = () => [...host.querySelectorAll<HTMLButtonElement>(".fea__toolbar .fe__action-btn")].map((b) => b.title);
    // In Diff: none of the edit actions.
    if (radio(en.filesView.viewDiff).getAttribute("aria-checked") === "true") {
      expect(titles()).toEqual([]);
    }
    radio(en.filesView.viewFile).click();
    await settle();
    // Locked: Edit and Blame.
    expect(titles()).toEqual([en.files.toolbarEdit, en.files.toolbarBlame]);
    editButton().click();
    await settle();
    // Unlocked: Lock, Save, Undo, Blame.
    expect(titles()).toEqual([en.files.toolbarLock, en.files.toolbarSave, en.files.toolbarUndo, en.files.toolbarBlame]);
  });

  it("each_task_toolbar_stays_in_its_own_header", async () => {
    disk["src/a.ts"] = "x\n";
    disk["lib/b.ts"] = "y\n";
    state.changes = list([row("src/a.ts"), row("lib/b.ts")]);
    useFileExplorer().disposeRepo("/task2");
    host = document.createElement("div");
    document.body.appendChild(host);
    const w = fakeWatcher();
    app = createApp(
      defineComponent({
        setup: () => () => [
          h(FilesMode, { taskPath: TASK, shown: true, watcher: w }),
          h(FilesMode, { taskPath: "/task2", shown: true, watcher: w }),
        ],
      }),
    );
    app.provide("askConfirm", async () => true);
    app.provide("askConfirmBusy", () => false);
    app.mount(host);
    await settle();
    const roots = [...host.querySelectorAll<HTMLElement>(".fm")];
    expect(roots).toHaveLength(2);
    const open = async (root: HTMLElement, path: string) => {
      [...root.querySelectorAll<HTMLElement>("[role=option]")].find((r) => r.dataset.path === path)!.click();
      await settle();
    };
    await open(roots[0], "src/a.ts");
    await open(roots[1], "lib/b.ts");
    const heads = roots.map((r) => r.querySelector(".fm__head")!);
    expect(heads.map((x) => x.querySelectorAll(".fea__toolbar").length)).toEqual([1, 1]);
    expect(heads.map((x) => x.querySelector(".fm__path")?.textContent)).toEqual(["src/a.ts", "lib/b.ts"]);
  });

  it("the_segmented_control_is_a_track_with_a_counted_segment", () => {
    expect(has(".fm__seg", "background: var(--ws-track)")).toBe(true);
    expect(has(".fm__seg", "border-radius: 9px")).toBe(true);
    expect(has(".fm__seg-btn", "border-radius: var(--ws-radius-sm)")).toBe(true);
    expect(has('.fm__seg-btn[aria-checked="true"]', "background: var(--ws-seg-on-bg)")).toBe(true);
    expect(has(".fm__seg-count", "border-radius: 5px")).toBe(true);
    expect(has(".fm__seg-count", "background: var(--ws-seg-count-bg)")).toBe(true);
    expect(has('.fm__seg-btn[aria-checked="true"] .fm__seg-count', "color: var(--ws-text)")).toBe(true);
    expect(ruleBodies(css, ".fm__seg") + ruleBodies(css, ".fm__seg-btn")).not.toMatch(/--color-/);
  });

  it("no_attribution_strip", async () => {
    await mountMode();
    await openFromList("a.ts");
    expect(host.querySelector(".fm__attr")).toBeNull();
    expect(host.textContent).not.toMatch(/written by|Undo this change/i);
  });

  it("the_insets_carry_the_workspace_look", () => {
    expect(has(".fm__left", "background: var(--ws-inset)")).toBe(true);
    expect(has(".fm__left", "border-radius: var(--ws-radius-frame) 0 0 var(--ws-radius-frame)")).toBe(true);
    expect(has(".fm__right", "background: var(--ws-inset)")).toBe(true);
    expect(has(".fm__right", "border-radius: 0 var(--ws-radius-frame) var(--ws-radius-frame) 0")).toBe(true);
    expect(has(".fm", "padding: 4px 20px 20px")).toBe(true);
    expect(has(".fm__head", "justify-content: flex-end")).toBe(true);
    // The path keeps a floor, so the toolbar wraps before the name is squeezed; the folder gives way first.
    expect(has(".fm__path", "flex: 1 1 160px")).toBe(true);
    expect(has(".fm__path", "min-width: 120px")).toBe(true);
    expect(has(".fm__head", "flex-wrap: wrap")).toBe(true);
    expect(has(".fm__path-name", "flex-shrink: 0")).toBe(true);
    expect(has(".fm__path-name", "max-width: 100%")).toBe(true);
    expect(has(".fm__path-name", "text-overflow: ellipsis")).toBe(true);
    expect(has(".fm__path-dir", "min-width: 0")).toBe(true);
    expect(has(".fm__path-dir", "text-overflow: ellipsis")).toBe(true);
    expect(css).not.toMatch(/margin-left: auto/);
    expect(css).not.toMatch(/--radius-pill|9999px|transition|animation/);
  });
});
