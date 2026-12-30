<script setup lang="ts">
import { computed, reactive, ref, toRef, watch, onBeforeUnmount, nextTick } from "vue";
import DiffViewer from "./DiffViewer.vue";
import { useFileExplorer, resolveFileExplorerShortcut, type FileTab } from "../composables/useFileExplorer";
import type { TreeWatcher, FileStatusInfo } from "../composables/useLazyRepoTree";
import { formatBytes, useFilePreview, type DiffSide, type PreviewBody, type PreviewLoaders, type PreviewTarget, type TaskChangeRef } from "../composables/useFilePreview";
import { canShowDiff, initialTabView, isDiffable, visibleTabView, type TabView } from "../composables/explorerTabView";
import type { DiffMode } from "../utils/diffMode";
import { useI18n } from "../composables/useI18n";
import { getGitBlame, readFile, type GitDiff } from "../utils/backend";
import { buildBlameModel, type BlameGutterEntry } from "../composables/useBlameGutter";
import { useCodeMirror } from "../composables/useCodeMirror";
import { peekCodeMirror } from "../utils/codemirrorLibs";
import type { EditorState as EditorStateType, Extension } from "@codemirror/state";

/**
 * FileEditorArea — the editor half of the File Explorer, without a window:
 * tabs, toolbar, CodeMirror (one view, per-tab `EditorState` cache), blame, the
 * Diff | File sides and the diff preview. It knows nothing of layouts, drag or
 * the file tree: the host (FileExplorerPanel, or Files mode) owns those and
 * drives the area through `openPath`, `statusOf` and the emits.
 *
 * The toolbar is rendered inside the area by default. A host that keeps it in
 * its own header passes that element as `toolbarTarget`: the toolbar is then
 * teleported there (no other markup moves).
 */
const props = defineProps<{
  /** Key of the tab store (`useFileExplorer`): one repo, or one task. */
  storeKey: string;
  /** Where git and the disk are read from. */
  cwd: string;
  /** The status of a path, from the host's tree or changes list (read reactively). */
  statusOf: (path: string) => FileStatusInfo | null;
  /** The size of a path in bytes, to refuse a huge untracked diff up front; 0 when unknown. */
  sizeOf?: (path: string) => number;
  /** The host's status is not up to date yet (a repo switch): no tab records its first side. */
  statusPending?: boolean;
  /**
   * Files mode: what the task changed since its merge-base. The lookup and its
   * loader come together, so a task change can always be shown.
   */
  taskChanges?: {
    of: (path: string) => TaskChangeRef | null;
    loadDiff: (cwd: string, path: string, mergeBase: string, oldPath?: string) => Promise<GitDiff>;
    /**
     * The "since start" side's label when the host's base is not where the
     * task started (Files mode listing the uncommitted changes alone, diffed
     * against HEAD); null keeps the default label.
     */
    sinceStartLabel?: () => string | null;
  };
  loaders: Pick<PreviewLoaders, "readFile" | "getDiff">;
  watcher?: TreeWatcher | null;
  /** Which hand-offs the host handles; a missing one hides its button. Both on by default. */
  handoffs?: { mergeEditor: boolean; fileHistory: boolean };
  /**
   * Files mode: a dirty tab whose file an agent rewrote is marked, and Save asks
   * first. The host supplies the question and the two short strings; absent (the
   * classic interface, which never calls `reloadCleanTabs`) nothing is marked.
   */
  diskChange?: {
    ask: (kind: "overwrite" | "reload", path: string) => Promise<boolean>;
    /** Read at render (a getter may follow the language). */
    notice: string;
    reload: string;
    /** "Reload from disk" could not read the file: the buffer was kept. */
    readFailed?: (path: string, err: unknown) => void;
    /** Save could not write the file: the buffer stays dirty. */
    saveFailed?: (path: string, err: unknown) => void;
  };
  /** The empty state's text when the host has no tree to point at; the classic hint otherwise. */
  emptyHint?: string;
  /** Files mode: leave out the edit actions that cannot act in the current view, rather than disabling them. */
  hideIdleActions?: boolean;
  /** Where to render the toolbar (the host's header); inline at the top when absent. */
  toolbarTarget?: HTMLElement | null;
}>();

const emit = defineEmits<{
  (e: "request-close-tab", tabId: number): void;
  /** DiffViewer's "open in editor". */
  (e: "open-in-editor", path: string): void;
  /** The conflicted banner: the host opens its merge editor. */
  (e: "open-merge-editor", path: string): void;
  /** DiffViewer's history button: the host opens the file history. */
  (e: "open-file-history", path: string): void;
  /** The active tab's path changed (null: no tab): the host follows with its highlight. */
  (e: "active-path", path: string | null): void;
}>();

const { t } = useI18n();
const explorer = useFileExplorer();

const cwdRef = toRef(props, "cwd");
const handoffs = computed(() => props.handoffs ?? { mergeEditor: true, fileHistory: true });

const tabs = computed(() => explorer.tabsFor(props.storeKey));
const activeId = computed(() => explorer.activeTabId(props.storeKey));
const activeTab = computed(() => tabs.value.find((t) => t.id === activeId.value) ?? null);

function onTabClick(tabId: number) {
  explorer.setActive(props.storeKey, tabId);
}

function onTabClose(tabId: number) {
  const tab = tabs.value.find((t) => t.id === tabId);
  if (tab && explorer.isDirty(tab)) {
    emit("request-close-tab", tabId);
  } else {
    explorer.closeTab(props.storeKey, tabId);
  }
}
// ── CodeMirror 6 (shared wiring, one EditorView with per-tab cached state) ──
//
// v3.11: the loader, the view and the editable/theme compartments moved into
// `useCodeMirror`. What stays here is everything that knows about *tabs*: the
// per-tab `EditorState` cache, the blame models, and the "did the active tab
// change while we awaited?" re-checks in `mountTab`. The composable
// deliberately does not own mounting end to end, so this cache can survive.
const editorHost = ref<HTMLElement | null>(null);
const docStates = new Map<number, EditorStateType>();
/**
 * Binary tabs opened on a file that was gone (the read failed because it was
 * missing): the ones `reloadCleanTabs` may read again. Marked while the file
 * is gone; cleared by the first reload once git says it is back, whatever
 * that read gives. A file back as real binary is read at most twice (the
 * status refresh can land after the first read). Accepted: a read that fails
 * after the file is back (caught mid-write) leaves the binary placeholder
 * until the tab is reopened.
 */
const missingTabs = new Set<number>();
const editLocked = ref(true);
// Files mode: the active file as part of what the task changed since start.
const activeTaskChange = computed(() =>
  activeTab.value ? (props.taskChanges?.of(activeTab.value.path) ?? null) : null,
);
// A task's deleted file: nothing to edit on disk. Its File side shows the
// "deleted" notice (the diff since start is the useful side).
// The host's git status says so too: it can land before the list (two
// independent refreshes), and a file past the list's cap or under an unborn
// HEAD has no row.
const activeStatus = computed(() => (activeTab.value ? props.statusOf(activeTab.value.path) : null));
const activeDeleted = computed(
  () =>
    activeTaskChange.value?.deleted === true ||
    (props.taskChanges !== undefined && activeStatus.value?.deletedOnDisk === true),
);
// A deleted file stays read-only even when the area is unlocked: saving it
// would recreate a file the task deleted (an open tab whose file the agent
// deletes keeps its buffer, see `reloadCleanTabs`). With no tab open nothing is
// editable: the toolbar then offers Edit, not Lock, and Undo is off too; the next
// tab opened there opens locked (see the per-store tab watcher below).
const editable = computed(() => !editLocked.value && !activeDeleted.value && !!activeTab.value);

const cm = useCodeMirror({ host: editorHost, editable });

/**
 * The doc-change listener for ONE tab, baked into that tab's `EditorState`.
 *
 * The tab id is captured here rather than read from `activeTab` at fire time,
 * and that distinction is the whole point. `mountTab` awaits `waitForTabLoaded`
 * and the grammar load while the PREVIOUS tab's view is still mounted and
 * editable. A keystroke (or `onUndo`) in that window fires with `activeTab`
 * already pointing at the new tab, so a listener that read it would write the
 * old tab's text into the new tab's cache and into `explorer.updateContent` —
 * and the new tab would then display, and on save write, the previous file's
 * contents. Capturing per state is what the pre-v3.11 code did; the v3.11
 * refactor briefly lost it.
 */
function updateListenerFor(tabId: number): Extension {
  const libs = peekCodeMirror()!;
  return libs.EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    docStates.set(tabId, update.state);
    explorer.updateContent(props.storeKey, tabId, update.state.doc.toString());
    // Editing shifts line numbers, so the committed blame no longer aligns:
    // drop this tab's cached model and turn blame off. Deferred to a
    // microtask to avoid dispatching a reconfigure from inside an update.
    if (blameEnabled.value) {
      blameModels.delete(tabId);
      queueMicrotask(() => {
        if (!blameEnabled.value) return;
        blameEnabled.value = false;
        applyBlame(tabId);
      });
    }
  });
}

// ── Blame gutter (opt-in, per tab) ──
// A Compartment owned by THIS component, not the composable: `useCodeMirror`
// has no business knowing what blame is, and `useBlameGutter.ts` is
// deliberately CodeMirror-free. It holds either an empty extension (blame off)
// or a gutter built from the active tab's model. Blame reflects the *committed*
// file, so editing a tab clears it (see the update listener above).
let blameCompartment: InstanceType<typeof import("@codemirror/state").Compartment> | null = null;
const blameEnabled = ref(false);
const blameModels = new Map<number, Map<number, BlameGutterEntry>>();

/** Ensure the libs are loaded and this component's blame compartment exists. */
async function ensureCodeMirrorLibs() {
  const libs = await cm.ensure();
  blameCompartment ??= new libs.Compartment();
  return libs;
}

// Build a CodeMirror gutter extension from a `finalLine → entry` blame model.
// One marker per source line; continuation lines of a same-commit run render
// blank (entry.showLabel === false) so the author shows once per block.
function blameGutterExtension(model: Map<number, BlameGutterEntry>): Extension {
  const libs = peekCodeMirror()!;
  const GM = libs.GutterMarker;
  class BlameMarker extends GM {
    constructor(public entry: BlameGutterEntry) {
      super();
    }
    eq(other: BlameMarker) {
      return other.entry.hashFull === this.entry.hashFull && other.entry.showLabel === this.entry.showLabel;
    }
    toDOM() {
      const span = document.createElement("span");
      span.className = "cm-blame-marker";
      span.textContent = this.entry.showLabel ? this.entry.label : "";
      span.title = this.entry.title;
      return span;
    }
  }
  return libs.gutter({
    class: "cm-blame-gutter",
    // Rendered in CodeMirror's separate `.cm-gutters-after` container, to the
    // right of .cm-content, instead of alongside the line-number gutter on
    // the left — appearing/resizing the blame column then never shifts the
    // code's horizontal position (see review discussion on PR #108).
    side: "after",
    lineMarker(view, blockLine) {
      const ln = view.state.doc.lineAt(blockLine.from).number;
      const entry = model.get(ln);
      return entry ? new BlameMarker(entry) : null;
    },
    lineMarkerChange: () => false,
  });
}

// Fetch + cache the blame model for a tab. Returns false on failure or if the
// user switched tabs while the (async) blame was in flight.
async function ensureBlameForTab(tab: FileTab): Promise<boolean> {
  if (blameModels.has(tab.id)) return true;
  try {
    const lines = await getGitBlame(props.cwd, tab.path);
    if (activeTab.value?.id !== tab.id) return false;
    blameModels.set(tab.id, buildBlameModel(lines));
    return true;
  } catch {
    return false;
  }
}

// Reconfigure the shared blame compartment on the live view for `tabId`:
// the tab's gutter when blame is on and a model is cached, empty otherwise.
function applyBlame(tabId: number) {
  if (!cm.view.value || !blameCompartment) return;
  const model = blameEnabled.value ? blameModels.get(tabId) : undefined;
  cm.reconfigure(blameCompartment, model ? blameGutterExtension(model) : []);
  docStates.set(tabId, cm.view.value.state);
}

async function toggleBlame() {
  if (!activeTab.value || activeTab.value.binary) return;
  blameEnabled.value = !blameEnabled.value;
  if (blameEnabled.value) {
    const ok = await ensureBlameForTab(activeTab.value);
    if (!ok) {
      blameEnabled.value = false;
      return;
    }
  }
  if (activeTab.value) applyBlame(activeTab.value.id);
}

function waitForTabLoaded(tab: FileTab): Promise<void> {
  if (!tab.loading) return Promise.resolve();
  return new Promise((resolve) => {
    const stop = watch(
      () => tab.loading,
      (loading) => {
        if (!loading) {
          stop();
          resolve();
        }
      },
    );
  });
}

async function mountTab(tab: FileTab) {
  if (tab.binary) {
    // Binary files get a placeholder (see FileTab.binary) — tear down any
    // mounted editor so a previously-open text tab's view doesn't linger.
    cm.destroy();
    return;
  }

  await ensureCodeMirrorLibs();
  if (activeTab.value?.id !== tab.id) return; // a newer tab switch happened while libs were loading

  if (tab.loading) {
    await waitForTabLoaded(tab);
    if (activeTab.value?.id !== tab.id) return; // a newer tab switch happened while we waited for content
    if (tab.binary) {
      // The read resolved to a binary file while we were waiting — re-check
      // and bail the same way the top-of-function binary guard does.
      cm.destroy();
      return;
    }
  }

  await nextTick();
  if (!editorHost.value) return;
  if (activeTab.value?.id !== tab.id) return; // re-check after nextTick too

  let state = docStates.get(tab.id);
  if (!state) {
    state = await cm.buildState(tab.content, tab.path, [
      blameCompartment!.of([]),
      updateListenerFor(tab.id),
    ]);
    if (activeTab.value?.id !== tab.id) return; // a newer tab switch happened while the grammar was loading — don't touch the shared view/docStates with a stale tab's state
    docStates.set(tab.id, state);
  }

  // `mount` re-asserts the lock and the theme, so a cached state built before
  // the last toggle still comes back consistent with the rest of the panel.
  cm.mount(state);
  docStates.set(tab.id, cm.view.value!.state);

  // Re-assert blame for this tab: if blame is on, load its model (once) and
  // show the gutter; otherwise applyBlame clears any gutter carried over from
  // a previously-shown state.
  if (blameEnabled.value && !tab.binary) {
    await ensureBlameForTab(tab);
    if (activeTab.value?.id !== tab.id) return;
  }
  applyBlame(tab.id);
}

function toggleLock() {
  // `editable` is a computed over `editLocked` and `useCodeMirror` watches it,
  // so the live view reconfigures itself. We only re-cache the resulting state
  // so this tab's cached copy does not carry the stale lock.
  editLocked.value = !editLocked.value;
  const tab = activeTab.value;
  if (tab && cm.view.value) docStates.set(tab.id, cm.view.value.state);
}

function onUndo() {
  const libs = peekCodeMirror();
  // Gated on the lock, not on deletion: on a file the task deleted, undoing the
  // user's edits is the way back to a clean tab (undo cannot save). With no
  // active tab the view holds a tab that is not shown (closed, or another
  // store's): nothing to undo. The toolbar's Undo is disabled then too.
  if (editLocked.value || !activeTab.value || editorPending.value || !cm.view.value || !libs) return;
  libs.undo(cm.view.value); // dispatches internally; the existing updateListener
  // (see updateListenerFor) picks up the resulting docChanged transaction
  // and syncs it into useFileExplorer's tab.content, same as any keystroke.
}

function onToolbarSave() {
  if (!activeTab.value || activeTab.value.binary || activeDeleted.value || editorPending.value) return;
  void saveActive();
}

/**
 * Tabs with unsaved edits whose file was rewritten on disk since they were
 * loaded (Files mode): Save asks first, a notice offers the disk version.
 */
const diskChanged = reactive(new Set<number>());
const changedOnDisk = computed(() => {
  const tab = activeTab.value;
  // A deleted file shows its own notice only: "changed" is moot.
  return !!tab && diskChanged.has(tab.id) && explorer.isDirty(tab) && !fileGone(tab.path);
});
/**
 * Per-tab sequence of the reads that may mark it: a read applies only if no
 * newer one started since (overlapping `reloadCleanTabs` runs can land out of order).
 */
const markSeq = new Map<number, number>();
const startMarkRead = (tab: FileTab): number => {
  markSeq.set(tab.id, (markSeq.get(tab.id) ?? 0) + 1);
  return markSeq.get(tab.id)!;
};

/**
 * A tab's saves run one after the other: a second press waits for the first's
 * question and write, so its disk read never races that write (nor lands between
 * the write and the baseline moving). Presses made while one waits join it (it
 * saves the buffer as it is when it runs), and a refused question drops it: the
 * user answered for them too.
 */
const saveChain = new Map<number, Promise<void>>();
const saveWaiting = new Map<number, Promise<void>>();
function saveActive(): Promise<void> {
  const tab = activeTab.value;
  if (!tab) return Promise.resolve();
  const waiting = saveWaiting.get(tab.id);
  if (waiting) return waiting;
  const run: Promise<void> = (saveChain.get(tab.id) ?? Promise.resolve()).then(() => {
    if (saveWaiting.get(tab.id) !== run) return;
    saveWaiting.delete(tab.id);
    return saveTab(tab);
  });
  saveWaiting.set(tab.id, run);
  saveChain.set(tab.id, run);
  void run.then(() => {
    if (saveChain.get(tab.id) === run) saveChain.delete(tab.id);
  });
  return run;
}

/** Save `tab`; a failed write is reported (host callback, else the console), never an unhandled rejection. */
async function saveTab(tab: FileTab): Promise<void> {
  // A press queued behind another save may find the file deleted meanwhile.
  if (!tabs.value.includes(tab) || fileGone(tab.path)) return;
  const repo = props.storeKey;
  const cwd = props.cwd;
  const dc = props.diskChange;
  try {
    if (dc && explorer.isDirty(tab)) {
      // The mark lags the watcher's debounce: read the disk now and compare it with
      // what the tab was loaded from. An unreadable file (gone, or not text) leaves
      // the mark as it was and does not refuse: the known-deleted guards already ran,
      // and the write is what the user asked for.
      // The read's own verdict counts even when a newer read (the watcher's, a second
      // press) superseded it and dropped its mark: never overwrite unasked.
      if (((await markIfChangedOnDisk(cwd, tab)) || diskChanged.has(tab.id)) && !(await dc.ask("overwrite", tab.path))) {
        saveWaiting.delete(tab.id);
        return;
      }
      // The question (or the read) took time: the tab (tabs.value is the current
      // repo's) or the file may be gone.
      if (!tabs.value.includes(tab) || fileGone(tab.path)) return;
    }
    await explorer.saveTab(repo, cwd, tab.id);
    diskChanged.delete(tab.id);
  } catch (err) {
    if (dc?.saveFailed) dc.saveFailed(tab.path, err);
    else console.error(err);
  }
}

/** Throw the buffer away for what is on disk (after the host's question). */
async function reloadFromDisk(): Promise<void> {
  const tab = activeTab.value;
  if (!tab || !props.diskChange || !(await props.diskChange.ask("reload", tab.path))) return;
  const confirmed = tab.content;
  let content: string;
  try {
    content = await readFile(props.cwd, tab.path);
  } catch (err) {
    props.diskChange.readFailed?.(tab.path, err);
    return; // the buffer and the mark stay
  }
  // Keystrokes typed during the read are not thrown away: the mark stays, Reload can be pressed again.
  if (!tabs.value.includes(tab) || tab.content !== confirmed) return;
  tab.content = content;
  tab.originalContent = content;
  diskChanged.delete(tab.id);
  docStates.delete(tab.id);
  blameModels.delete(tab.id);
  await remountKeepingView(tab);
}

// ── Diff | File (v3.11.2) ──
// A tab on a changed file opens on its inline diff; the toolbar toggle
// switches to the editor and back. What a tab shows is
// `resolveTabView(stored side, status)`. The side is stored the first time the
// panel shows the tab, so a file that becomes changed while open does not
// flip its tab. The diff reads the disk, which is why a dirty buffer cannot
// switch to it (canShowDiff).
// Keyed by repo + tab id: the panel stays mounted across a repo switch, and a
// tab's side must survive leaving and coming back to its repo.
const viewKey = (id: number) => `${props.storeKey}::${id}`;
const tabViews = reactive(new Map<string, TabView>());
// `statusPending` is the host's: right after a repo switch its status still
// belongs to the previous repo, and deciding a tab's first side then would
// record "file" for a file changed only in the new repo. Until the status
// arrives, no side is recorded and the tab resolves from the live status.
const statusPending = computed(() => props.statusPending === true);
const activeDiffable = computed(() => isDiffable(activeStatus.value, activeTaskChange.value));
const showDiff = computed(
  () =>
    activeTab.value !== null &&
    visibleTabView(
      tabViews.get(viewKey(activeTab.value.id)),
      activeStatus.value,
      explorer.isDirty(activeTab.value),
      activeTaskChange.value,
    ) === "diff",
);

/**
 * Which edit actions the toolbar shows. In the classic window every button
 * stays, disabled when it does nothing. In Files mode (`hideIdleActions`),
 * a button that cannot act in the current view is left out instead: with no
 * file or in Diff, none of them; Save and Undo only while unlocked (Save also
 * for a buffer still dirty after a lock, never for a deleted file); nothing for
 * a binary file but Edit; no Edit for a deleted file.
 */
const toolbarHosted = computed(() => props.hideIdleActions === true);
const editActionsShown = computed(
  () => !toolbarHosted.value || (activeTab.value !== null && !showDiff.value),
);
const showEditBtn = computed(() => !toolbarHosted.value || (editActionsShown.value && !activeDeleted.value));
const showSaveBtn = computed(
  () =>
    !toolbarHosted.value ||
    (editActionsShown.value &&
      !activeTab.value!.binary &&
      !activeDeleted.value &&
      (editable.value || explorer.isDirty(activeTab.value!))),
);
// Unlocked, not `editable`: Undo is how a buffer typed into before the file was
// deleted gets back to clean, and it cannot save.
const showUndoBtn = computed(
  () => !toolbarHosted.value || (editActionsShown.value && !editLocked.value && !activeTab.value!.binary),
);
const showBlameBtn = computed(() => !toolbarHosted.value || (editActionsShown.value && !activeTab.value!.binary));
const diffBlocked = computed(
  () => activeTab.value !== null && !canShowDiff(activeStatus.value, explorer.isDirty(activeTab.value), activeTaskChange.value),
);

const previewTarget = computed<PreviewTarget | null>(() => {
  const tab = activeTab.value;
  const status = activeStatus.value;
  const taskChange = activeTaskChange.value;
  // A task change has a diff since start even when nothing is uncommitted.
  if (!tab || (!status && !taskChange) || !showDiff.value) return null;
  // `size` lets planPreview refuse a huge untracked file before diffing it at
  // all. The tree row carries it; a file whose folder is not loaded has no
  // row, and keeps 0 — then git_diff's own 5 MB cap (plain and untracked
  // --no-index output alike) still bounds what crosses IPC.
  const size = props.sizeOf?.(tab.path) ?? 0;
  return { kind: "file", path: tab.path, size, symlink: false, status, ...(taskChange ? { taskChange } : {}) };
});
// Request-id race guard and stale-while-revalidate watcher reload come with
// useFilePreview: a response for an earlier tab, side or repo is dropped.
const preview = useFilePreview({
  cwd: cwdRef,
  target: previewTarget,
  // The since-start loader comes with the lookup (one prop): a task change is
  // never previewed without a way to load it, so useFilePreview's
  // missing-loader fallback cannot trigger from here. `loaders` and `watcher`
  // are read once, at setup, like the constants the panel used to pass.
  loaders: {
    ...props.loaders,
    getSinceStart: (cwd, path, mergeBase, oldPath) => props.taskChanges!.loadDiff(cwd, path, mergeBase, oldPath),
  },
  watcher: props.watcher ?? null,
});
const diffBody = preview.body;
const diffSide = preview.side;
/**
 * The side switches on screen: Since start | Uncommitted for a task change that
 * also differs in the index or working tree, and Working tree | Index for a
 * file both staged and unstaged.
 */
const sideSwitches = computed(() => {
  if (!showDiff.value) return [];
  const option = (side: DiffSide, label: string, checked: boolean) => ({ side, label, checked });
  const groups: Array<Array<ReturnType<typeof option>>> = [];
  if (activeTaskChange.value !== null && activeStatus.value !== null) {
    groups.push([
      option("since-start", props.taskChanges?.sinceStartLabel?.() ?? t('filesView.preview.sideSinceStart'), diffSide.value === "since-start"),
      option("worktree", t('filesView.preview.sideUncommitted'), diffSide.value !== "since-start"),
    ]);
  }
  const plan = preview.plan.value;
  if (plan?.kind === "diff" && plan.canSwitch) {
    groups.push([
      option("worktree", t('filesView.preview.sideWorktree'), diffSide.value === "worktree"),
      option("index", t('filesView.preview.sideIndex'), diffSide.value === "index"),
    ]);
  }
  return groups;
});
/** DiffViewer's own inline / side-by-side toggle; the panel starts inline. */
const diffMode = ref<DiffMode>("inline");

// Record a tab's side the first time it is shown. When its file stops having
// a diff to show (committed, discarded, deleted on disk), store File, so the
// next change does not flip the tab back to the diff under the cursor.
watch(
  () => [activeTab.value?.id ?? null, props.storeKey, statusPending.value, isDiffable(activeStatus.value, activeTaskChange.value)] as const,
  ([id, , pending, diffable]) => {
    if (id === null || pending) return;
    const k = viewKey(id);
    const stored = tabViews.get(k);
    if (stored === undefined) tabViews.set(k, initialTabView(activeStatus.value, activeTaskChange.value));
    else if (stored === "diff" && !diffable) void setView("file");
  },
  { immediate: true },
);

// Latest side request per tab: a File request whose read is still pending is
// void once the user asked for either side again (Diff then File, say).
const viewRequests = new Map<string, number>();
let viewRequestSeq = 0;
// Per tab (viewKey), the number of leaving-Diff re-reads in flight. While one
// is pending for the active tab, its buffer may predate the disk file: the
// editor stays hidden and Lock/Edit, Undo, Blame, Save and ⌘S are off.
const reloadPending = reactive(new Map<string, number>());
const editorPending = computed(() => activeTab.value !== null && reloadPending.has(viewKey(activeTab.value.id)));

async function setView(view: TabView): Promise<void> {
  const tab = activeTab.value;
  if (!tab) return;
  const repo = props.storeKey;
  const cwd = props.cwd;
  const k = viewKey(tab.id);
  const request = ++viewRequestSeq;
  viewRequests.set(k, request);
  if (view === "diff") {
    if (canShowDiff(activeStatus.value, explorer.isDirty(tab), activeTaskChange.value)) tabViews.set(k, "diff");
    return;
  }
  if (tabViews.get(k) !== "diff") {
    tabViews.set(k, "file");
    if (props.storeKey === repo && activeTab.value?.id === tab.id) await mountTab(tab);
    return;
  }
  // Leaving Diff. The diff showed the file on disk; the buffer dates from when
  // the tab opened. Keep the diff on screen while a clean buffer is re-read:
  // revealing the editor first would let an edit (or Undo) land on the old
  // text, make the reload decline as dirty, and a save would then overwrite
  // the newer disk file. The cached editor state and blame built from the old
  // text are dropped for THAT tab, whichever is active by the time the read
  // lands. The diff is not always there to cover the read: when the watcher
  // falls back because the file has no diff any more, the tab already resolves
  // to File. `reloadPending` hides the editor and disables its actions until
  // the read lands, whichever way we got here.
  reloadPending.set(k, (reloadPending.get(k) ?? 0) + 1);
  try {
    if (await explorer.reloadTab(repo, cwd, tab.id)) {
      docStates.delete(tab.id);
      blameModels.delete(tab.id);
    }
    // Do not override a side the user chose, or a repo switched, in the meantime.
    if (props.storeKey !== repo || tabViews.get(k) !== "diff" || viewRequests.get(k) !== request) return;
    tabViews.set(k, "file");
    if (activeTab.value?.id === tab.id) await mountTab(tab);
  } finally {
    const left = (reloadPending.get(k) ?? 1) - 1;
    if (left > 0) reloadPending.set(k, left);
    else reloadPending.delete(k);
  }
}

function diffPlaceholder(body: Extract<PreviewBody, { kind: "placeholder" }>): string {
  return body.reason === "too-large"
    ? t("filesView.preview.tooLarge", formatBytes(body.size))
    : t("filesView.preview.noTextDiff");
}

watch(activeTab, (tab) => {
  if (tab) mountTab(tab);
});

// A marked tab the user undid back to its loaded text is clean again: it shows
// the pre-agent text with no signal. It has no edits to lose: read the disk
// version, silently, and clear the mark.
watch(
  () => tabs.value.filter((t) => diskChanged.has(t.id) && !explorer.isDirty(t)).map((t) => t.id),
  async (ids) => {
    const repo = props.storeKey;
    const cwd = props.cwd;
    for (const id of ids) {
      const tab = tabs.value.find((t) => t.id === id);
      if (!tab || !diskChanged.has(id) || explorer.isDirty(tab)) continue;
      // The mark goes only once the disk version is in (reloadCleanTab) or the disk
      // equals the loaded text; a failed read or a tab dirty again keeps it.
      const changed = await reloadCleanTab(repo, cwd, tab, false);
      if (!changed && tabs.value.includes(tab) && !explorer.isDirty(tab)) await markIfChangedOnDisk(cwd, tab);
    }
  },
);

watch(
  () => tabs.value.map((t) => t.id),
  (ids, oldIds) => {
    for (const id of oldIds ?? []) {
      if (!ids.includes(id)) {
        docStates.delete(id);
        blameModels.delete(id);
        missingTabs.delete(id);
        diskChanged.delete(id);
        markSeq.delete(id);
        saveChain.delete(id);
        saveWaiting.delete(id);
      }
    }
  },
);

// A side is dropped only when its tab is closed in its own store: ids are
// compared within one storeKey, never across a switch.
watch(
  () => [props.storeKey, tabs.value.map((t) => t.id)] as const,
  ([repo, ids], [oldRepo, oldIds]) => {
    if (repo !== oldRepo) return;
    for (const id of oldIds) if (!ids.includes(id)) tabViews.delete(`${repo}::${id}`);
    // A store with no tab shows a disabled Edit (`editable` needs a tab), so the
    // first tab opened into it opens locked, as Edit said: whether the store was
    // emptied by a close or was already empty when the area switched to it.
    // Accepted: the lock is the area's, so after the last tab of one repo closes
    // unlocked, switching to another repo shows that repo's tabs unlocked. A tab
    // opened in the same flush as a switch is not seen here; no caller does that
    // (a tab opens on a click).
    if (ids.length > 0 && oldIds.length === 0) editLocked.value = true;
  },
);

onBeforeUnmount(() => {
  cm.destroy();
});

/** The host forwards its keydown here: it may be focused outside the area (a tree). */
function onKeyDown(e: KeyboardEvent) {
  const shortcut = resolveFileExplorerShortcut(e, true);
  if (!shortcut || !activeTab.value) return;
  if (shortcut === "save") {
    e.preventDefault();
    if (!activeTab.value.binary && !activeDeleted.value && !editorPending.value) void saveActive();
  } else if (shortcut === "close") {
    e.preventDefault();
    onTabClose(activeTab.value.id);
  } else if (typeof shortcut === "object") {
    const target = tabs.value[shortcut.switch];
    if (target) onTabClick(target.id);
  }
}
watch(
  () => activeTab.value?.path ?? null,
  (path) => emit("active-path", path),
);

/**
 * Re-read clean tabs from disk, after something else wrote files (the agent
 * in Files mode): the tabs on `paths` (repo-relative), or all of them when
 * `paths` is null. A dirty tab is never touched (`reloadTab` refuses it), a
 * read that lands after the user typed is dropped, and a failed read keeps
 * the buffer. A buffer that changed loses its cached editor state and blame;
 * the active one keeps its cursor and scroll position.
 */
async function reloadCleanTabs(paths: ReadonlySet<string> | null = null): Promise<void> {
  const repo = props.storeKey;
  const cwd = props.cwd;
  for (const tab of [...tabs.value]) {
    if (tab.loading) continue;
    if (paths && !touches(paths, tab.path)) continue;
    // A binary tab is read again only if its file was missing (the task had
    // deleted it, it may be back): a real binary file is never re-read, it
    // may be hundreds of megabytes.
    if (tab.binary && fileGone(tab.path)) missingTabs.add(tab.id);
    if (tab.binary && !missingTabs.has(tab.id)) continue;
    if (explorer.isDirty(tab)) {
      if (props.diskChange) await markIfChangedOnDisk(cwd, tab);
      continue;
    }
    await reloadCleanTab(repo, cwd, tab, true);
    if (props.storeKey !== repo) return;
  }
}

/**
 * Re-read one clean tab; when it changed, drop its cached editor state and blame
 * and (if active) remount it keeping the cursor and scroll. The user may type
 * during the read: the buffer is then kept, and when the file differs from what
 * the tab was loaded from, it is marked (Files mode) so Save asks.
 */
async function reloadCleanTab(repo: string, cwd: string, tab: FileTab, retryBinary: boolean): Promise<boolean> {
  const before = tab.originalContent;
  const seq = startMarkRead(tab);
  const changed = await explorer.reloadTab(repo, cwd, tab.id, {
    retryBinary,
    onDirty: (disk) => {
      if (props.diskChange && tabs.value.includes(tab) && markSeq.get(tab.id) === seq && disk !== before) {
        diskChanged.add(tab.id);
      }
    },
  });
  // Back on disk (or read): one retry was enough. A file that came back as
  // real binary is not read again.
  if (changed || !fileGone(tab.path)) missingTabs.delete(tab.id);
  if (changed) diskChanged.delete(tab.id); // the disk version is in: nothing left to mark
  if (!changed || props.storeKey !== repo) return changed;
  docStates.delete(tab.id);
  blameModels.delete(tab.id);
  await remountKeepingView(tab);
  return changed;
}

/** Remount the active tab keeping the cursor (as line and column: lines may have been added above) and the scroll position. */
async function remountKeepingView(tab: FileTab): Promise<void> {
  if (activeTab.value?.id !== tab.id) return;
  const view = cm.view.value;
  const at = (pos: number) => {
    const line = view!.state.doc.lineAt(pos);
    return { line: line.number, col: pos - line.from };
  };
  const sel = view ? { anchor: at(view.state.selection.main.anchor), head: at(view.state.selection.main.head) } : null;
  const scrollTop = view ? view.scrollDOM.scrollTop : 0;
  await mountTab(tab);
  const now = cm.view.value;
  if (!now || !sel || activeTab.value?.id !== tab.id) return;
  const back = ({ line, col }: { line: number; col: number }) => {
    const l = now.state.doc.line(Math.min(line, now.state.doc.lines));
    return l.from + Math.min(col, l.length);
  };
  now.dispatch({ selection: { anchor: back(sel.anchor), head: back(sel.head) } });
  now.scrollDOM.scrollTop = scrollTop;
  docStates.set(tab.id, now.state);
}

/**
 * A dirty tab: is the file on disk no longer what the tab was loaded from? Returns
 * this read's own verdict, whether or not a newer read let it apply the mark. A
 * baseline that moved during the read (a save or reload landed) makes it moot: false.
 */
async function markIfChangedOnDisk(cwd: string, tab: FileTab): Promise<boolean> {
  const before = tab.originalContent;
  const seq = startMarkRead(tab);
  // Gone or unreadable (null): the mark and the buffer stay as they are.
  const disk = await readFile(cwd, tab.path).catch(() => null);
  if (disk === null || tab.originalContent !== before) return false;
  const differs = disk !== before;
  if (tabs.value.includes(tab) && markSeq.get(tab.id) === seq) {
    if (differs) diskChanged.add(tab.id);
    else diskChanged.delete(tab.id);
  }
  return differs;
}

/** Files mode only, like `activeDeleted`: the classic explorer may save a deleted file back. */
function fileGone(path: string): boolean {
  return props.taskChanges?.of(path)?.deleted === true || (props.taskChanges !== undefined && props.statusOf(path)?.deletedOnDisk === true);
}
watch(
  () => (activeTab.value?.binary && activeDeleted.value ? activeTab.value.id : null),
  (id) => {
    if (id !== null) missingTabs.add(id);
  },
  { immediate: true },
);

/** `path` was written: named itself, or under a folder the batch names. */
function touches(paths: ReadonlySet<string>, path: string): boolean {
  if (paths.has(path)) return true;
  for (const raw of paths) {
    const dir = raw.replace(/\/+$/, "");
    if (dir && path.startsWith(`${dir}/`)) return true;
  }
  return false;
}

defineExpose({
  /** Open `path` as a tab (pinned: a double click); a preview tab is replaced by the next one. */
  async openPath(path: string, pinned: boolean): Promise<void> {
    await explorer.openTab(props.storeKey, props.cwd, path, pinned);
  },
  /** Close the active tab, asking first when it is dirty (`request-close-tab`). */
  closeActiveTab(): void {
    if (activeTab.value) onTabClose(activeTab.value.id);
  },
  focus(): void {
    cm.view.value?.focus();
  },
  /** The host forwards its keydown: save, close and switch tab. */
  onKeyDown,
  reloadCleanTabs,
});
</script>

<template>
  <div class="fe__editor-pane">
    <Teleport :to="toolbarTarget ?? null" :disabled="!toolbarTarget">
      <div class="fea__toolbar" :class="{ 'fea__toolbar--hosted': toolbarTarget }">
        <button
          v-if="showEditBtn"
          class="fe__action-btn"
          :class="{ 'fe__action-btn--active': editable }"
          :disabled="!activeTab || showDiff || editorPending || activeDeleted"
          :title="editable ? t('files.toolbarLock') : t('files.toolbarEdit')"
          @click="toggleLock"
        >
          <svg v-if="!editable" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="5" y="11" width="14" height="10" rx="2"/>
            <path d="M8 11V7a4 4 0 0 1 8 0v4"/>
          </svg>
          <svg v-else width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <rect x="5" y="11" width="14" height="10" rx="2"/>
            <path d="M8 11V7a4 4 0 0 1 7.75-1.5"/>
          </svg>
          <span>{{ editable ? t("files.toolbarLock") : t("files.toolbarEdit") }}</span>
        </button>
        <button
          v-if="showSaveBtn"
          class="fe__action-btn"
          :disabled="!activeTab || activeTab.binary || activeDeleted || !explorer.isDirty(activeTab) || editorPending"
          :title="t('files.toolbarSave')"
          @click="onToolbarSave"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
            <polyline points="17 21 17 13 7 13 7 21"/>
            <polyline points="7 3 7 8 15 8"/>
          </svg>
          <span>{{ t("files.toolbarSave") }}</span>
        </button>
        <span v-if="(showEditBtn || showSaveBtn) && (showUndoBtn || showBlameBtn)" class="fe__header-divider" aria-hidden="true" />
        <button v-if="showUndoBtn" class="fe__action-btn" :disabled="editLocked || !activeTab || showDiff || editorPending || activeTab.binary" :title="t('files.toolbarUndo')" @click="onUndo">
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M3 7v6h6"/>
            <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13"/>
          </svg>
          <span>{{ t("files.toolbarUndo") }}</span>
        </button>
        <button
          v-if="showBlameBtn"
          class="fe__action-btn"
          :class="{ 'fe__action-btn--active': blameEnabled }"
          :disabled="!activeTab || activeTab.binary || explorer.isDirty(activeTab) || showDiff || editorPending"
          :title="t('files.toolbarBlame')"
          @click="toggleBlame"
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="4"/>
            <line x1="1.5" y1="12" x2="8" y2="12"/>
            <line x1="16" y1="12" x2="22.5" y2="12"/>
          </svg>
          <span>{{ t("files.toolbarBlame") }}</span>
        </button>
        <template v-if="activeTab && activeDiffable">
          <span v-if="showEditBtn || showSaveBtn || showUndoBtn || showBlameBtn" class="fe__header-divider" aria-hidden="true" />
          <div class="fe__seg" role="radiogroup" :aria-label="t('filesView.viewLabel')">
            <button
              type="button"
              role="radio"
              class="fe__seg-btn"
              :aria-checked="showDiff"
              :aria-disabled="diffBlocked ? 'true' : undefined"
              :title="diffBlocked ? t('filesView.diffNeedsSave') : undefined"
              @click="setView('diff')"
            >{{ t('filesView.viewDiff') }}</button>
            <button
              type="button"
              role="radio"
              class="fe__seg-btn"
              :aria-checked="!showDiff"
              @click="setView('file')"
            >{{ t('filesView.viewFile') }}</button>
          </div>
          <div
            v-for="group in sideSwitches"
            :key="group[0].side"
            class="fe__seg"
            role="radiogroup"
            :aria-label="t('filesView.preview.sideLabel')"
          >
            <button
              v-for="o in group"
              :key="o.label"
              type="button"
              role="radio"
              class="fe__seg-btn"
              :aria-checked="o.checked"
              @click="diffSide = o.side"
            >{{ o.label }}</button>
          </div>
        </template>
      </div>
    </Teleport>
    <div v-if="tabs.length" class="fe__tabs">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        class="fe__tab"
        :class="{ 'fe__tab--active': tab.id === activeId, 'fe__tab--preview': !tab.pinned }"
        @click="onTabClick(tab.id)"
      >
        <span class="fe__tab-name">{{ tab.path.split('/').pop() }}</span>
        <span v-if="explorer.isDirty(tab)" class="fe__tab-dot" />
        <span class="fe__tab-close" @click.stop="onTabClose(tab.id)">✕</span>
      </button>
    </div>
    <p v-if="activeTab && (activeStatus?.deletedOnDisk || activeDeleted)" class="fe__notice" role="status">{{ t('filesView.preview.gone') }}</p>
    <p v-if="changedOnDisk && !showDiff && diskChange" class="fe__notice">
      <span role="status">{{ diskChange.notice }}</span>
      <button type="button" class="fe__action-btn" @click="reloadFromDisk">{{ diskChange.reload }}</button>
    </p>
    <div v-show="activeTab && !activeTab.binary && !showDiff && !editorPending" class="fe__content" ref="editorHost"></div>
    <p v-if="activeTab && !showDiff && editorPending" class="fe__empty" aria-busy="true">{{ t('filesView.loading') }}</p>
    <div v-if="activeTab && activeTab.binary && !showDiff && !activeDeleted" class="fe__empty">{{ t("files.binaryPlaceholder") }}</div>
    <div v-if="activeTab && showDiff" class="fe__diff">
      <p v-if="diffBody.kind === 'idle' || diffBody.kind === 'loading'" class="fe__empty" aria-busy="true">{{ t('filesView.loading') }}</p>
      <div v-else-if="diffBody.kind === 'error'" class="fe__empty fe__empty--stack fe__empty--error" role="alert">
        <span>{{ t('filesView.preview.error', diffBody.message) }}</span>
        <button type="button" class="fe__action-btn" @click="preview.retry()">{{ t('filesView.retry') }}</button>
      </div>
      <div v-else-if="diffBody.kind === 'conflicted'" class="fe__empty fe__empty--stack">
        <span>{{ t('filesView.preview.conflicted') }}</span>
        <!-- Files mode adds what to do instead of the merge-editor button. -->
        <slot name="conflicted" :path="activeTab.path" />
        <button
          v-if="handoffs.mergeEditor"
          type="button"
          class="fe__action-btn fe__action-btn--active"
          @click="emit('open-merge-editor', activeTab.path)"
        >{{ t('filesView.preview.openMergeEditor') }}</button>
      </div>
      <p v-else-if="diffBody.kind === 'placeholder'" class="fe__empty">{{ diffPlaceholder(diffBody) }}</p>
      <DiffViewer
        v-else-if="diffBody.kind === 'diff'"
        v-model:diff-mode="diffMode"
        :diff="diffBody.diff"
        :file-path="activeTab.path"
        :file-history="handoffs.fileHistory"
        @open-in-editor="(p: string) => emit('open-in-editor', p)"
        @open-file-history="(p: string) => emit('open-file-history', p)"
      />
    </div>
    <div v-if="!activeTab" class="fe__empty">{{ emptyHint ?? t("files.emptyHint") }}</div>
  </div>
</template>

<style scoped>
.fea__toolbar {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
  flex-wrap: wrap;
}

/* In the host's header the wrapper adds no box: its buttons are the header actions' own. */
.fea__toolbar--hosted {
  display: contents;
}

.fe__editor-pane {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.fe__tabs {
  display: flex;
  overflow-x: auto;
  border-bottom: 1px solid var(--color-border);
  flex-shrink: 0;
}

.fe__tab {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-right: 1px solid var(--color-border);
  color: var(--color-text-muted);
  white-space: nowrap;
}

.fe__tab--active {
  color: var(--color-text);
  background: var(--color-bg-tertiary);
}

.fe__tab--preview {
  font-style: italic;
}

.fe__tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-accent);
}

.fe__notice {
  margin: 0;
  padding: var(--space-2) var(--space-5);
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  border-bottom: 1px solid var(--color-border);
}

.fe__content {
  flex: 1;
  overflow: auto;
}

.fe__content :deep(.cm-editor) {
  height: 100%;
}

/* Blame gutter (opt-in) — rendered via CodeMirror's `side: "after"` gutter
   slot (.cm-gutters-after), to the right of .cm-content rather than beside
   the line-number gutter on the left, so showing/resizing it never shifts
   the code's horizontal position (PR #108 review). Shows `author · date`
   once per same-commit run; full details on hover (title).

   These were hard-coded to oneDark's own palette (#282c34 / #7d8799 /
   #21252b) because the editor used to be oneDark whatever the app theme was,
   so the `--color-*` tokens rendered a light gutter on a dark editor in light
   mode. v3.11 makes the editor follow the app theme, so the tokens are now the
   correct answer and the hard-coding is what would be wrong. */
.fe__content :deep(.cm-blame-gutter) {
  background-color: var(--color-bg-secondary);
  border-left: 1px solid var(--color-border);
  color: var(--color-text-muted);
  font-size: 11px;
}
.fe__content :deep(.cm-blame-marker) {
  display: inline-block;
  overflow: hidden;
  max-width: 190px;
  padding: 0 var(--space-2);
  white-space: nowrap;
  text-overflow: ellipsis;
  cursor: default;
}

.fe__empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-text-muted);
}

.fe__empty--stack {
  flex-direction: column;
  gap: var(--space-2);
}

.fe__empty--error {
  color: var(--color-danger);
}

.fe__diff {
  flex: 1;
  min-height: 0;
  overflow: auto;
  display: flex;
  flex-direction: column;
}

.fe__seg {
  display: inline-flex;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.fe__seg-btn {
  padding: var(--space-1) var(--space-3);
  font-size: var(--font-size-xs);
  color: var(--color-text-muted);
  background: transparent;
  white-space: nowrap;
}

.fe__seg-btn[aria-checked="true"] {
  color: var(--color-text);
  background: var(--color-bg-tertiary);
}

.fe__seg-btn[aria-disabled="true"] {
  opacity: 0.4;
  cursor: default;
}
</style>

<!-- Shared with the host's header (its scope button, its divider): not scoped, declared once. -->
<style>
.fe__header-divider {
  width: 1px;
  height: 16px;
  flex-shrink: 0;
  background: var(--color-border);
  margin: 0 var(--space-1);
}

.fe__action-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-3);
  border-radius: var(--radius-sm);
  color: var(--color-text-muted);
  font-size: var(--font-size-xs);
  background: var(--color-bg-tertiary);
  white-space: nowrap;
}

.fe__action-btn:hover:not(:disabled) {
  color: var(--color-text);
}

.fe__action-btn:disabled {
  opacity: 0.4;
  cursor: default;
}

.fe__action-btn--active {
  color: var(--color-accent);
}
</style>
