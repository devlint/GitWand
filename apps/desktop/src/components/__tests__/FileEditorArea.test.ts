// @vitest-environment jsdom
/**
 * FileEditorArea.vue — only what its props add to the classic panel's editor.
 * The editor itself (tabs, per-tab state cache, blame, Diff | File) is held by
 * FileExplorerPanel.test.ts, which mounts this component through the panel.
 *
 * `utils/backend` is mocked for its file reads and diffs, as that test does:
 * no git behaviour is under test, only the area's wiring.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import en from "../../locales/en";
import type { FileStatusInfo } from "../../composables/useLazyRepoTree";
import type { TaskChangeRef } from "../../composables/useFilePreview";

const HUNK = { header: "@@ -1 +1 @@", oldStart: 1, oldCount: 1, newStart: 1, newCount: 1, lines: [] };

vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend")>()),
  readFile: vi.fn(async () => "const a = 1;\n"),
  writeFile: vi.fn(async () => {}),
  getGitBlame: vi.fn(async () => []),
  pathExists: vi.fn(async () => false),
  workspaceRead: vi.fn(async () => {
    throw new Error("no workspace file");
  }),
  workspaceWrite: vi.fn(async () => {}),
}));

import FileEditorArea from "../FileEditorArea.vue";
import { useFileExplorer } from "../../composables/useFileExplorer";
import { writeFile } from "../../utils/backend";

const STORE = "/task";
const MODIFIED: FileStatusInfo = {
  status: "modified",
  staged: false,
  unstaged: true,
  untracked: false,
  conflicted: false,
  deletedOnDisk: false,
};
const CONFLICTED: FileStatusInfo = { ...MODIFIED, conflicted: true };
const TASK: TaskChangeRef = { mergeBase: "abc123", deleted: false };

let app: App | null = null;
let container: HTMLElement;

beforeEach(() => {
  localStorage.clear();
  useFileExplorer().disposeRepo(STORE);
});

afterEach(() => {
  app?.unmount();
  app = null;
  container?.remove();
});

async function settle(rounds = 15) {
  for (let i = 0; i < rounds; i++) {
    await nextTick();
    await new Promise((r) => setTimeout(r, 1));
  }
}

interface Opts {
  status?: FileStatusInfo | null;
  taskChange?: TaskChangeRef | null;
  withTaskChanges?: boolean;
  handoffs?: { mergeEditor: boolean; fileHistory: boolean };
}

function mountArea(opts: Opts = {}) {
  const status = opts.status === undefined ? MODIFIED : opts.status;
  const events: Array<[string, ...unknown[]]> = [];
  const loadDiff = vi.fn(async (_cwd: string, path: string) => ({ path: `${path}@since-start`, hunks: [HUNK] }));
  const getDiff = vi.fn(async (_cwd: string, path: string) => ({ path, hunks: [HUNK] }));
  const state = reactive({ status });
  let area: InstanceType<typeof FileEditorArea> | null = null;
  const Wrapper = defineComponent({
    setup: () => () =>
      h(FileEditorArea, {
        ref: (r: unknown) => {
          area = r as InstanceType<typeof FileEditorArea> | null;
        },
        storeKey: STORE,
        cwd: STORE,
        statusOf: () => state.status,
        loaders: { readFile: async () => ({ bytesBase64: "", byteLength: 0, mime: "text/plain", absent: false }), getDiff },
        ...(opts.withTaskChanges
          ? { taskChanges: { of: () => opts.taskChange ?? null, loadDiff } }
          : {}),
        ...(opts.handoffs ? { handoffs: opts.handoffs } : {}),
        onActivePath: (p: string | null) => events.push(["active-path", p]),
        onOpenMergeEditor: (p: string) => events.push(["open-merge-editor", p]),
      }),
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(Wrapper);
  app.mount(container);
  return { events, loadDiff, getDiff, state, area: () => area! };
}

const radios = () => [...container.querySelectorAll<HTMLElement>("[role=radio]")].map((b) => b.textContent?.trim());
const radio = (label: string) =>
  [...container.querySelectorAll<HTMLElement>("[role=radio]")].find((b) => b.textContent?.trim() === label)!;

describe("FileEditorArea", () => {
  it("since_start_switch_shows_for_task_changes", async () => {
    const m = mountArea({ withTaskChanges: true, taskChange: TASK });
    await m.area().openPath("a.ts", true);
    await settle();
    // A task change opens on its diff since start, through the task loader.
    expect(m.loadDiff).toHaveBeenCalledWith(STORE, "a.ts", "abc123", undefined);
    expect(radios()).toContain(en.filesView.preview.sideSinceStart);
    expect(radios()).toContain(en.filesView.preview.sideUncommitted);
    expect(radio(en.filesView.preview.sideSinceStart).getAttribute("aria-checked")).toBe("true");
    // Uncommitted is the classic working-tree diff.
    radio(en.filesView.preview.sideUncommitted).click();
    await settle();
    expect(m.getDiff).toHaveBeenCalledWith(STORE, "a.ts", false);
    expect(radio(en.filesView.preview.sideUncommitted).getAttribute("aria-checked")).toBe("true");
  });

  it("since_start_switch_is_absent_without_task_changes_or_uncommitted_changes", async () => {
    const classic = mountArea();
    await classic.area().openPath("a.ts", true);
    await settle();
    expect(radios()).not.toContain(en.filesView.preview.sideSinceStart);
    app?.unmount();
    container.remove();
    useFileExplorer().disposeRepo(STORE);
    // Committed only: nothing uncommitted to switch to.
    const committed = mountArea({ withTaskChanges: true, taskChange: TASK, status: null });
    await committed.area().openPath("a.ts", true);
    await settle();
    expect(committed.loadDiff).toHaveBeenCalled();
    expect(radios()).not.toContain(en.filesView.preview.sideSinceStart);
  });

  it("handoffs_false_hides_history_button", async () => {
    const shown = mountArea();
    await shown.area().openPath("a.ts", true);
    await settle();
    // History and open-in-editor share the class.
    expect(container.querySelectorAll(".diff-history-btn").length).toBe(2);
    app?.unmount();
    container.remove();
    useFileExplorer().disposeRepo(STORE);
    const hidden = mountArea({ handoffs: { mergeEditor: false, fileHistory: false } });
    await hidden.area().openPath("a.ts", true);
    await settle();
    expect(container.querySelectorAll(".diff-history-btn").length).toBe(1);
  });

  it("handoffs_false_hides_merge_editor_button", async () => {
    const m = mountArea({ status: CONFLICTED, handoffs: { mergeEditor: false, fileHistory: true } });
    await m.area().openPath("a.ts", true);
    await settle();
    expect(container.textContent).toContain(en.filesView.preview.conflicted);
    expect(container.textContent).not.toContain(en.filesView.preview.openMergeEditor);
  });

  it("active_path_emitted_on_tab_change", async () => {
    const m = mountArea();
    await m.area().openPath("a.ts", true);
    await settle();
    await m.area().openPath("b.ts", true);
    await settle();
    expect(m.events.filter(([n]) => n === "active-path").map(([, p]) => p)).toEqual(["a.ts", "b.ts"]);
    m.area().closeActiveTab();
    await settle();
    const paths = m.events.filter(([n]) => n === "active-path").map(([, p]) => p);
    expect(paths[paths.length - 1]).toBe("a.ts");
  });

  it("classic_save_recreates_a_file_deleted_on_disk_from_the_buffer", async () => {
    const m = mountArea();
    await m.area().openPath("a.ts", true);
    await settle();
    const tab = useFileExplorer().tabsFor(STORE)[0]!;
    useFileExplorer().updateContent(STORE, tab.id, "kept in the buffer\n");
    m.state.status = { ...MODIFIED, status: "deleted", deletedOnDisk: true };
    await settle();
    vi.mocked(writeFile).mockClear();
    [...container.querySelectorAll<HTMLButtonElement>(".fea__toolbar button")].find((b) => b.title === en.files.toolbarSave)!.click();
    await settle();
    expect(writeFile).toHaveBeenCalledWith(STORE, "a.ts", "kept in the buffer\n");
  });
});
