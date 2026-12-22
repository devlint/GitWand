import { reactive } from "vue";
import { readFile, writeFile } from "@/utils/backend";

export interface FileTab {
  id: number;
  path: string;
  content: string;
  originalContent: string;
  /** Preview tabs (single-click) are replaced by the next preview open;
   * pinned tabs (double-click, or edited) persist alongside them. */
  pinned: boolean;
  /**
   * True when `readFile` failed to decode the file as UTF-8 text (binary
   * file). Binary tabs show a "not editable" placeholder instead of an
   * editor — see spec non-goal "no binary preview in v1".
   */
  binary: boolean;
  /**
   * True from tab creation until `readFile` resolves (successfully or not).
   * Lets consumers building on `content` (the CodeMirror mount logic) wait
   * for the real value instead of racing the synchronous placeholder this
   * composable inserts before the async read completes.
   */
  loading: boolean;
}

export type FileExplorerShortcut = "save" | "close" | { switch: number } | null;

export function resolveFileExplorerShortcut(e: KeyboardEvent, focused: boolean): FileExplorerShortcut {
  if (!focused) return null;
  const mod = e.metaKey || e.ctrlKey;
  if (!mod) return null;
  if (e.key === "s") return "save";
  if (e.key === "w") return "close";
  if (/^[1-9]$/.test(e.key)) return { switch: Number(e.key) - 1 };
  return null;
}

const tabsByRepo = reactive(new Map<string, FileTab[]>());
const activeByRepo = reactive(new Map<string, number | null>());
let nextLocalId = 1;

export function useFileExplorer() {
  function tabsFor(repoPath: string): FileTab[] {
    if (!tabsByRepo.has(repoPath)) tabsByRepo.set(repoPath, []);
    return tabsByRepo.get(repoPath)!;
  }

  /** Whether `repoPath` has file tabs. Unlike `tabsFor`, never creates an entry. */
  function hasTabs(repoPath: string): boolean {
    return (tabsByRepo.get(repoPath)?.length ?? 0) > 0;
  }

  /** Tabs with unsaved edits, across every repository / task. */
  function unsavedCount(): number {
    let n = 0;
    for (const tabs of tabsByRepo.values()) for (const tab of tabs) if (isDirty(tab)) n++;
    return n;
  }

  /** Paths of the tabs of `repoPath` with unsaved edits. Never creates an entry. */
  function unsavedPaths(repoPath: string): string[] {
    return (tabsByRepo.get(repoPath) ?? []).filter(isDirty).map((tab) => tab.path);
  }

  /** The repositories, on screen or not, that have such tabs. */
  function unsavedRepos(): string[] {
    return [...tabsByRepo.keys()].filter((repoPath) => unsavedPaths(repoPath).length > 0);
  }

  function activeTabId(repoPath: string): number | null {
    return activeByRepo.get(repoPath) ?? null;
  }

  function setActive(repoPath: string, tabId: number) {
    activeByRepo.set(repoPath, tabId);
  }

  function isDirty(tab: FileTab): boolean {
    return tab.content !== tab.originalContent;
  }

  /**
   * Open `path` in a tab. `pin: false` (default) reuses the single
   * "preview" tab (VS Code-style, replaced by the next preview open);
   * `pin: true` creates/keeps a permanent tab.
   */
  async function openTab(repoPath: string, cwd: string, path: string, pin = false): Promise<FileTab> {
    const tabs = tabsFor(repoPath);
    const existing = tabs.find((t) => t.path === path);
    if (existing) {
      if (pin) existing.pinned = true;
      setActive(repoPath, existing.id);
      return existing;
    }

    // Reserve the tab slot synchronously, before the async readFile below.
    // This makes "does a tab exist for this path" + "create one" atomic
    // within a single synchronous turn, so a concurrent openTab() call for
    // the same path (e.g. the click+click+dblclick sequence a real
    // double-click fires, none of them awaited by Vue's template bindings)
    // finds this placeholder via the `existing` check above instead of
    // racing to insert a second tab for the same file.
    const tab: FileTab = {
      id: nextLocalId++,
      path,
      content: "",
      originalContent: "",
      pinned: pin,
      binary: false,
      loading: true,
    };

    if (!pin) {
      const previewIdx = tabs.findIndex((t) => !t.pinned);
      if (previewIdx !== -1) {
        tabs.splice(previewIdx, 1, tab);
      } else {
        tabs.push(tab);
      }
    } else {
      tabs.push(tab);
    }

    // Vue wraps plain objects inserted into a `reactive()` collection in a
    // new proxy on read-back — `tabs.push(tab)` does NOT make `tab` itself
    // reactive. Any later mutation via this raw `tab` reference (e.g.
    // `tab.loading = false` below) would silently fail to notify watchers
    // set up on the proxy that consumers (FileExplorerPanel's `activeTab`
    // computed) actually observe, since the two are different object
    // identities per Vue's reactivity model. Re-fetch the proxied instance
    // from the array and mutate through that instead.
    const proxiedTab = tabs.find((t) => t.id === tab.id)!;

    setActive(repoPath, tab.id);

    let content = "";
    let binary = false;
    try {
      content = await readFile(cwd, path);
    } catch {
      // `read_file` fails when the file isn't valid UTF-8 text (binary
      // file) — show a placeholder instead of surfacing the raw error.
      binary = true;
    }
    proxiedTab.content = content;
    proxiedTab.originalContent = content;
    proxiedTab.binary = binary;
    proxiedTab.loading = false;

    return proxiedTab;
  }

  async function saveTab(repoPath: string, cwd: string, tabId: number): Promise<void> {
    const tab = tabsFor(repoPath).find((t) => t.id === tabId);
    if (!tab || tab.binary || !isDirty(tab)) return;
    // The text written, not the buffer after the await: keystrokes typed
    // during the write are not on disk and must stay dirty.
    const written = tab.content;
    await writeFile(cwd, tab.path, written);
    tab.originalContent = written;
  }

  /**
   * v3.11.2 — re-read a clean tab from disk. The panel calls it when a tab
   * leaves its Diff side: the diff showed the file on disk, and the buffer
   * dates from when the tab opened, so the editor must not come back older
   * than the diff the user just read (and then overwrite it on save). A dirty
   * tab is never touched, a read that lands after the user typed (or after the
   * tab/repo went away) is dropped, and a failed read keeps the buffer.
   * Returns true when the buffer changed.
   *
   * `retryBinary`: a tab marked binary is read again too (its first read may
   * have failed only because the file was missing — Files mode opens files a
   * task deleted); a read that succeeds turns it into a text tab.
   *
   * `onDirty`: the user typed while the read was in flight and the buffer was
   * kept; the content read is handed over so the caller can compare it.
   */
  async function reloadTab(
    repoPath: string,
    cwd: string,
    tabId: number,
    opts: { retryBinary?: boolean; onDirty?: (disk: string) => void } = {},
  ): Promise<boolean> {
    const tab = tabsFor(repoPath).find((t) => t.id === tabId);
    if (!tab || tab.loading || isDirty(tab)) return false;
    if (tab.binary && !opts.retryBinary) return false;
    const wasBinary = tab.binary;
    const before = tab.originalContent;
    let content: string;
    try {
      content = await readFile(cwd, tab.path);
    } catch {
      return false;
    }
    if (tabsFor(repoPath).find((t) => t.id === tabId) !== tab) return false;
    if (tab.originalContent !== before || tab.binary !== wasBinary) return false;
    if (isDirty(tab)) {
      opts.onDirty?.(content); // typed during the read: the caller may compare it with `before`
      return false;
    }
    if (content === before && !wasBinary) return false;
    tab.content = content;
    tab.originalContent = content;
    tab.binary = false;
    return true;
  }

  function closeTab(repoPath: string, tabId: number) {
    const tabs = tabsFor(repoPath);
    const idx = tabs.findIndex((t) => t.id === tabId);
    if (idx === -1) return;
    tabs.splice(idx, 1);
    if (activeByRepo.get(repoPath) === tabId) {
      const next = tabs[Math.max(0, idx - 1)];
      activeByRepo.set(repoPath, next ? next.id : null);
    }
  }

  function updateContent(repoPath: string, tabId: number, content: string) {
    const tab = tabsFor(repoPath).find((t) => t.id === tabId);
    if (tab) tab.content = content;
  }

  function disposeRepo(repoPath: string) {
    tabsByRepo.delete(repoPath);
    activeByRepo.delete(repoPath);
  }

  return {
    tabsFor,
    hasTabs,
    unsavedCount,
    unsavedPaths,
    unsavedRepos,
    activeTabId,
    setActive,
    isDirty,
    openTab,
    saveTab,
    reloadTab,
    closeTab,
    updateContent,
    disposeRepo,
  };
}
