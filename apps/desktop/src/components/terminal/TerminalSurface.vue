<script setup lang="ts">
/**
 * The terminals of one scope: their tab strip, the "+" menu, the terminal
 * hosts, search and the right-click menu. The classic `TerminalPanel` wraps
 * it in its overlay chrome; the workspace shell mounts one per task, hidden
 * (`shown: false`) when the task is not selected.
 */
import { focusIsNowhere, focusIsVisible } from "../../utils/focusVisible";
import { ref, onBeforeUnmount, watch, nextTick, computed, onActivated, watchEffect, defineAsyncComponent } from "vue";
import {
  useTerminalSessions,
  resolveTerminalShortcut,
  type TerminalTab,
  type TerminalTabType,
} from "../../composables/useTerminalSessions";
import { useI18n } from "../../composables/useI18n";
import { useSettings } from "../../composables/useSettings";
import { attachTerminal, openSession } from "../../composables/terminalOutput";
import { clipboardReadText, clipboardWriteText, openExternalUrl } from "../../utils/backend";
import { DomTerminal, IS_MAC } from "../../utils/vt/DomTerminal";
import { tabMark } from "../../utils/agentStatus";
import { tabStatusText, tw } from "../../utils/workspaceStrings";
import { startAgentStatus, applyTitleToTab, applyOscToTab } from "../../composables/useAgentStatus";
import { waitFor } from "../../utils/waitFor";
import AiSparkle from "../AiSparkle.vue";
import AgentIcon from "../AgentIcon.vue";
import type { RunRecord } from "../../workspace/runRecords";

const props = withDefaults(
  defineProps<{
    scope: string;
    cwd: string;
    /** False while the surface is kept in the DOM but not on screen. */
    shown?: boolean;
    /** The classic panel's menu: adds "Sessions" and "New AI task". */
    classicMenu?: boolean;
    /**
     * Workspace: this surface keeps the keyboard focus on its active terminal.
     * A new tab, a tab made active (Cmd/Ctrl+1–9, a click, the tab after a
     * closed one) and the search bar closing put the focus in the active
     * terminal, while the surface is shown. The classic panel leaves it off:
     * it never moves the focus on its own.
     */
    keepFocus?: boolean;
    /** Workspace: the "+" menu offers "Run in background…" (never on the main task). */
    runs?: boolean;
    /** No "+": the tabs there are the last ones. */
    noNew?: boolean;
    /** Workspace: an agent opened here starts with its task's guardrails. */
    guarded?: boolean;
  }>(),
  { shown: true, classicMenu: false, keepFocus: false, runs: false, noNew: false, guarded: false },
);
const emit = defineEmits<{
  "launch-error": [type: TerminalTabType, err: unknown];
  "open-sessions": [];
  "new-ai-task": [];
  "tabs-mousedown": [e: MouseEvent];
  "new-run": [];
  "new-action-run": [];
  /** A file a background run changed, relative to the task: Files mode shows it. */
  "open-file": [rel: string];
  /** Continue an ended run: asks the launch form for the next instruction. */
  continue: [record: RunRecord];
}>();
// A background run's tab shows its steps, not a terminal; loaded on first use.
const RunView = defineAsyncComponent(() => import("../../workspace/RunView.vue"));
const { t } = useI18n();

const { settings } = useSettings();

const sessions = useTerminalSessions();
void startAgentStatus();
const tabs = computed(() => sessions.tabsFor(props.scope));
const activeId = computed(() => sessions.activeTabId(props.scope));
const rootRef = ref<HTMLElement | null>(null);

// ─── "+" dropdown ────────────────────────────────────────
const showDropdown = ref(false);

// Single source of truth for the outside-click listener. watchEffect adds the
// listener when showDropdown is true and removes it when false — no manual
// add/remove scattered across openDropdown and selectDropdownItem.
watchEffect((onCleanup) => {
  if (!showDropdown.value) return;
  function close() { showDropdown.value = false; }
  document.addEventListener("click", close);
  onCleanup(() => document.removeEventListener("click", close));
});

const menuRef = ref<HTMLElement | null>(null);
/** The panel is docked at the bottom: when it is short, open the menu upward. */
const menuUp = ref(false);

async function openDropdown(e: MouseEvent) {
  e.stopPropagation();
  showDropdown.value = !showDropdown.value;
  if (!showDropdown.value) return;
  menuUp.value = false;
  await nextTick();
  const menu = menuRef.value;
  if (menu && menu.getBoundingClientRect().bottom > window.innerHeight - 8) menuUp.value = true;
}

function selectDropdownItem(action: () => void) {
  showDropdown.value = false;
  action();
}

/** "+" → a new shell or agent tab in this scope; a spawn failure goes up. */
async function newTab(type: TerminalTabType = "shell") {
  try {
    await openSession(props.scope, props.cwd, type === "shell" ? undefined : type, undefined, props.guarded);
  } catch (err) {
    emit("launch-error", type, err);
  }
}

// ─── Right-click context menu ────────────────────────────
// Position is viewport-relative (clientX/clientY) — the menu is position:fixed.
const ctxMenu = ref<{ visible: boolean; x: number; y: number; tabId: number | null }>({
  visible: false, x: 0, y: 0, tabId: null,
});

// Close the context menu on any outside click (same single-listener pattern as
// the "+" dropdown). watchEffect adds the listener while open, removes when shut.
watchEffect((onCleanup) => {
  if (!ctxMenu.value.visible) return;
  function close() { ctxMenu.value.visible = false; }
  document.addEventListener("click", close);
  onCleanup(() => document.removeEventListener("click", close));
});

// Paste the clipboard into a tab through its terminal, so bracketed paste is
// honoured and the text then flows through onData → sessions.write like typing.
async function pasteInto(tabId: number) {
  const tab = tabs.value.find((t) => t.id === tabId);
  if (!tab || tab.sessionId < 0) return;
  const text = await clipboardReadText();
  if (!text) return;
  const entry = terms.get(tabId);
  if (entry) entry.term.paste(text);
  else sendInput(tab, text);
}

/**
 * Pastes `text` into a tab's terminal (bracketed paste honoured), never submits
 * it and never writes to the PTY directly. Waits briefly for the terminal to be
 * mounted; false when the tab is gone, dead, has no session, never mounts, or
 * its app has not turned bracketed paste on (the text would then be submitted).
 */
async function pasteText(tabId: number, text: string): Promise<boolean> {
  const usable = () => {
    const t = tabs.value.find((x) => x.id === tabId);
    return t?.alive && t.sessionId >= 0;
  };
  if (!usable()) return false;
  const entry = await waitFor(() => terms.get(tabId), 2000);
  // Fail closed without bracketed paste: the newlines would submit lines.
  if (!entry?.term.bracketedPaste || !usable()) return false;
  entry.term.paste(text);
  entry.term.focus();
  return true;
}

defineExpose({ pasteText });

function onContextMenu(e: MouseEvent, tab: TerminalTab) {
  // Paste-on-right-click wins: paste straight into the PTY, no menu.
  if (settings.value.terminalPasteOnRightClick) {
    e.preventDefault();
    pasteInto(tab.id);
    return;
  }
  // Otherwise show the context menu (when enabled). If both are off, fall
  // through to the browser default.
  if (!settings.value.terminalContextMenu) return;
  e.preventDefault();
  ctxMenu.value = { visible: true, x: e.clientX, y: e.clientY, tabId: tab.id };
}

function closeCtxMenu() { ctxMenu.value.visible = false; }

function ctxEntry() {
  const id = ctxMenu.value.tabId;
  return id == null ? undefined : terms.get(id);
}

function ctxCopy() {
  const sel = ctxEntry()?.term.getSelection();
  if (sel) clipboardWriteText(sel);
  closeCtxMenu();
}
function ctxPaste() {
  const id = ctxMenu.value.tabId;
  if (id != null) pasteInto(id);
  closeCtxMenu();
}
function ctxClear() { ctxEntry()?.term.clear(); closeCtxMenu(); }
function ctxSelectAll() { ctxEntry()?.term.selectAll(); closeCtxMenu(); }
function ctxSearch() { openSearch(); closeCtxMenu(); }

// Terminal instances kept OUTSIDE Vue reactivity — plain Map only.
type TermEntry = {
  term: DomTerminal;
  ro: ResizeObserver;
  sessionId: number;
  /** Stops the output router streaming to this terminal. */
  detach: () => void;
};
const terms = new Map<number, TermEntry>(); // key = tab.id (local)

// Keystroke input buffer for keystrokes typed before the PTY is ready
// (i.e. while tab.sessionId is still -1). Flushed to the PTY once sessionId
// transitions from -1 to a positive value. Keyed by tab.id. Not reactive.
const pendingInput = new Map<number, string[]>();
/**
 * Per tab, the last write sent: each write waits for the one before it, so
 * input reaches the PTY in the order it was typed (under `dev:web` every write
 * is its own HTTP request, and two in flight can arrive swapped).
 */
const writeChain = new Map<number, Promise<unknown>>();

/**
 * Sends input typed into `tab`, in order. Before the PTY is up it is buffered;
 * the first send once it is up carries the whole buffer first, in one write,
 * so a key typed meanwhile can never overtake it.
 */
function sendInput(tab: TerminalTab, data: string) {
  if (tab.sessionId < 0) {
    let buf = pendingInput.get(tab.id);
    if (!buf) pendingInput.set(tab.id, (buf = []));
    buf.push(data);
    return;
  }
  const queued = pendingInput.get(tab.id);
  if (queued) {
    pendingInput.delete(tab.id);
    data = queued.join("") + data;
  }
  if (!data) return;
  const sessionId = tab.sessionId;
  const next = (writeChain.get(tab.id) ?? Promise.resolve())
    .then(() => sessions.write(sessionId, data))
    .catch((err) => console.error("[terminal] write failed:", err));
  writeChain.set(tab.id, next);
}

const hostRefs = ref<Record<number, HTMLElement | undefined>>({});
const searchInputRef = ref<HTMLInputElement | null>(null);

// Tabs whose PTY has already received the post-boot resize kick (see below).
const kicked = new Set<number>();

// Force the child to redraw at the real terminal size.
//
// On spawn the PTY is 80×24 (terminalOpen placeholder). A plain same-size
// resize emits no SIGWINCH, and an early fit() can measure 80×24 before the
// host element is laid out — so syncPtySize alone isn't enough for a TUI like
// claude that latches its size at boot. We trigger this once the child has
// produced its first output (it has booted and the host is laid out by then):
// re-fit, then jiggle the rows by 1 so the kernel always emits a SIGWINCH the
// child cannot miss, then snap back to the real size.
//
// The off-size must be HELD with a real timeout gap (not a rAF). On re-show the
// panel size usually equals the pre-hide size, so the two resizes are the only
// SIGWINCH the child gets. With a rAF the kernel coalesces shrink+restore into a
// net-zero change within one frame and the child (claude) ignores it — the
// terminal stays blank until a manual resize. A held delay guarantees two
// distinct SIGWINCH the child must act on.
//
// Returns whether it kicked: not when the PTY is not up yet, nor when the host
// has no size (not laid out, or its surface is hidden) — the size the terminal
// would report then is not the one on screen.
function kickResize(tab: TerminalTab): boolean {
  const entry = terms.get(tab.id);
  if (!entry || tab.sessionId < 0) return false;
  if (!entry.term.fit()) return false;
  const { cols, rows } = entry.term;
  if (!cols || !rows) return false;
  sessions.resize(tab.sessionId, cols, Math.max(1, rows - 1));
  setTimeout(() => {
    if (tab.sessionId >= 0) sessions.resize(tab.sessionId, cols, rows);
  }, 200);
  return true;
}

// Retry a fit until the host element actually has a size, then sync the PTY and
// kick a running child to redraw. Bounded retry — layout settles at an
// unpredictable frame after a remount (v-if toggle, async component, fonts), so
// a single rAF is unreliable. Stops as soon as one fit lands on a sized host.
function refitWhenSized(tabId: number, el: HTMLElement, attempt = 0) {
  const entry = terms.get(tabId);
  if (!entry) return; // tab closed mid-retry
  if (el.offsetWidth === 0 || el.offsetHeight === 0) {
    if (attempt < 20) setTimeout(() => refitWhenSized(tabId, el, attempt + 1), 100);
    return;
  }
  entry.term.fit();
  const tab = tabs.value.find((t) => t.id === tabId);
  if (tab && tab.sessionId >= 0) {
    sessions.resize(tab.sessionId, entry.term.cols, entry.term.rows);
    kickResize(tab);
  }
}

function refitAll() {
  for (const id of terms.keys()) {
    const el = hostRefs.value[id];
    if (el) refitWhenSized(id, el);
  }
}

// Guards against concurrent mountTab() invocations for the same tab. Two watch
// runs can overlap (the first awaits nextTick) and would otherwise both pass
// the `terms.has` check and mount two terminals.
const mounting = new Set<number>();

async function mountTab(tab: TerminalTab) {
  // A background run has no terminal: RunView draws it.
  if (tab.type === "run") return;
  if (terms.has(tab.id) || mounting.has(tab.id)) return;
  mounting.add(tab.id);
  try {
    await nextTick();
    const el = hostRefs.value[tab.id];
    if (!el || terms.has(tab.id)) return;

    // Built-in renderer (utils/vt): DOM rows patched per frame, no WebGL.
    const term = new DomTerminal({
      fontSize: settings.value.terminalFontSize ?? 13,
      // AI CLIs take Shift+Enter as "newline in the prompt"; shells get a plain CR.
      shiftEnterNewline: tab.type !== "shell",
      // App-level terminal shortcuts (new / close / switch tab, search) never
      // reach the PTY — Ctrl+F would otherwise also send ^F (page down in vim/less).
      customKeyHandler: (e) => resolveTerminalShortcut(e, true) === null && !isSearchChord(e),
      readClipboard: clipboardReadText,
      writeClipboard: clipboardWriteText,
      onLinkOpen: (url) => { openExternalUrl(url); },
    });
    term.open(el);

    // Fix 6 — Buffer keystrokes when the PTY is not yet ready (sessionId is -1).
    // Keystrokes typed while awaiting terminalOpen would otherwise call
    // terminalWrite(-1) which returns "session not found" and silently drops input.
    term.onData((data: string) => {
      // Setup / teardown tabs only show what the hook prints.
      if (tab.readOnly) return;
      sendInput(tab, data);
    });
    term.onTitleChange((title: string) => {
      sessions.setTitleFromShell(props.scope, tab.id, title);
      applyTitleToTab(props.scope, tab.id, title, term.replaying);
    });
    term.onProgramStatus((r) => applyOscToTab(props.scope, tab.id, r, undefined, term.replaying));

    // Copy-on-select — mirror the selection to the clipboard as soon as it is
    // made (opt-in via settings). Empty selections (a plain click clears it) are
    // ignored so the clipboard isn't wiped.
    term.onSelectionChange(() => {
      if (!settings.value.terminalCopyOnSelect) return;
      const sel = term.getSelection();
      if (sel) clipboardWriteText(sel);
    });

    const ro = new ResizeObserver(() => {
      // A host with no size (not laid out, or its surface hidden) keeps the
      // PTY at its last real size.
      if (!term.fit()) return;
      // Only sync the PTY once it actually exists. During the window before
      // terminalOpen resolves (sessionId === -1) a resize would call resize(-1),
      // which the backend rejects as "session not found" and the early layout is
      // lost. The post-open mount/refit path (refitWhenSized + the sessionId
      // watcher) syncs the real size once the PTY is ready.
      if (tab.sessionId >= 0) sessions.resize(tab.sessionId, term.cols, term.rows);
    });
    ro.observe(el);

    const entry: TermEntry = { term, ro, sessionId: tab.sessionId, detach: () => {} };
    terms.set(tab.id, entry);
    // Output reaches the terminal through the router, which first flushes what
    // it buffered while no terminal showed this tab. The first output from the
    // child means it has booted: kick the PTY size so a TUI that latched 80×24
    // at boot snaps to full — counted only once a kick really resized.
    // A hidden host (unselected task, Files mode) has no size to fit to: a
    // reattached session's replay is laid out at the size it was drawn for,
    // not at the emulator's 80×24 (a later resize does not reflow it).
    if (!term.fit() && tab.replaySize) term.resize(tab.replaySize.cols, tab.replaySize.rows);
    entry.detach = attachTerminal(tab.id, (chunk, replay) => {
      term.write(chunk, { replay });
      if (!kicked.has(tab.id) && kickResize(tab)) kicked.add(tab.id);
    });

    // The fit() above can measure 0×0 when the host is not laid out yet — this
    // happens on every remount (the panel uses v-if, so toggling it off then on
    // re-runs mountTab). A new tab is rescued by the output-driven kickResize in
    // the output sink, but an already-running session emits no new output on
    // re-show, so without an explicit refit the terminal stays blank until a
    // manual resize fires the ResizeObserver. Layout settles at an unpredictable
    // moment (async component, backdrop-filter, font load) so a single rAF is
    // flaky — retry until the host has a real size, then refit and kick the PTY
    // so a running child (TUI) redraws.
    refitWhenSized(tab.id, el);
    // A tab the user just started (launcher, "+", Cmd/Ctrl+T) is typed to next.
    // A read-only one (a new task's setup) takes only a focus nobody has: the launcher it replaces had it.
    if (props.keepFocus && props.shown && (!tab.readOnly || focusIsNowhere()) && activeId.value === tab.id && mayTakeFocus()) {
      term.focus();
    }
  } finally {
    mounting.delete(tab.id);
  }
}

function disposeEntry(id: number) {
  const entry = terms.get(id);
  entry?.detach();
  entry?.ro.disconnect();
  entry?.term.dispose();
  terms.delete(id);
  delete hostRefs.value[id];
}

// Font-size changes from Settings apply live to every open tab.
watch(
  () => settings.value.terminalFontSize,
  (px) => {
    for (const [id, entry] of terms) {
      entry.term.setFontSize(px ?? 13);
      // Hidden: the host has no size to fit to; the refit on show resizes the PTY.
      if (!props.shown) continue;
      const tab = tabs.value.find((t) => t.id === id);
      if (tab && tab.sessionId >= 0) sessions.resize(tab.sessionId, entry.term.cols, entry.term.rows);
    }
  },
);

watch(
  () => tabs.value.map((t) => `${t.id}:${t.sessionId}`).join("|"),
  async () => {
    // Mount new tabs and refresh sessionId on existing ones.
    for (const tab of tabs.value) {
      await mountTab(tab);
      const entry = terms.get(tab.id);
      if (entry && entry.sessionId !== tab.sessionId && tab.sessionId >= 0) {
        entry.sessionId = tab.sessionId;
        // Flush the keystrokes buffered while sessionId was -1, in one write
        // (unless a key typed since has already carried them).
        sendInput(tab, "");
        // Re-run refitWhenSized now that the PTY is ready. refitWhenSized guards
        // on tab.sessionId >= 0, so it skips the resize call while the PTY is
        // pending; its 20-retry window (640ms) can exhaust on a slow spawn before
        // this transition fires. Calling it here ensures the PTY always gets the
        // real terminal size, regardless of spawn latency.
        const el = hostRefs.value[tab.id];
        if (el) refitWhenSized(tab.id, el);
      }
    }
    // Dispose terminals for closed tabs.
    for (const id of [...terms.keys()]) {
      if (!tabs.value.some((t) => t.id === id)) {
        disposeEntry(id);
        kicked.delete(id);
        pendingInput.delete(id); // Fix 6 — purge input buffer for closed tabs
        writeChain.delete(id);
      }
    }
    // Host elements of tabs closed before their terminal mounted.
    for (const id of Object.keys(hostRefs.value).map(Number)) {
      if (!tabs.value.some((t) => t.id === id)) delete hostRefs.value[id];
    }
    // Fix 6 — Purge input buffer for tabs that closed before their PTY was ready.
    for (const id of pendingInput.keys()) {
      if (!tabs.value.some((t) => t.id === id)) pendingInput.delete(id);
    }
  },
  { immediate: true },
);

// KeepAlive: the classic panel is deactivated (not unmounted) when hidden, so
// terminal instances and their buffers survive a hide/show cycle. On re-show
// the host elements are re-attached at a possibly different size and need a
// repaint, so refit every mounted tab once its host is sized again.
onActivated(refitAll);

// ─── Focus ───────────────────────────────────────────────
// `terminalFocused` is one flag for the whole app: only a surface on screen
// writes it. One hidden while it holds focus gives the flag up.
let holdsFocus = false;
function onFocusIn() {
  holdsFocus = true;
  if (props.shown) sessions.terminalFocused.value = true;
}
function onFocusOut() {
  holdsFocus = false;
  if (props.shown) sessions.terminalFocused.value = false;
}

/**
 * Whether the surface may move the keyboard focus to a terminal: not over a
 * modal, and not away from a text field in use (anywhere: a field of the
 * shell, or this surface's rename and search fields). A terminal's own input
 * is not such a field. Nor away from a control that marks itself
 * `data-keeps-focus` (the host's own roving-focus group, e.g. a mode bar).
 */
function mayTakeFocus(): boolean {
  if (document.querySelector("[role=dialog], [role=alertdialog]")) return false;
  const el = document.activeElement as HTMLElement | null;
  // Only a keyboard-reached focus is kept: a mouse click on the group's button
  // (it takes the focus on Windows / Linux) leaves the terminal free to type to.
  if (el?.closest("[data-keeps-focus]") && focusIsVisible(el)) return false;
  if (!el || el.classList.contains("gw-vt-input")) return true;
  return !(el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable);
}

/** keepFocus: the active terminal takes the focus, after the DOM update. */
function focusActive() {
  if (!props.keepFocus) return;
  void nextTick(() => {
    if (!props.shown || !mayTakeFocus()) return;
    const id = activeId.value;
    if (id !== null) terms.get(id)?.term.focus();
  });
}

// keepFocus: a tab made active (Cmd/Ctrl+1–9, a click, the next one after a
// close) is typed to next. A tab not mounted yet is focused by mountTab.
watch(activeId, focusActive);

// `shown` only ever changes in the workspace (the classic panel always shows
// its surface): a surface hidden with the focus gives it up, so no keystroke
// reaches a hidden terminal; a surface shown takes it for its active tab.
watch(
  () => props.shown,
  (shown) => {
    if (shown) {
      refitAll();
      // After the DOM update: a host under `display: none` cannot be focused.
      void nextTick(() => {
        if (!props.shown || !mayTakeFocus()) return;
        const id = activeId.value;
        if (id !== null) terms.get(id)?.term.focus();
      });
      return;
    }
    if (holdsFocus) {
      sessions.terminalFocused.value = false;
      const el = document.activeElement as HTMLElement | null;
      if (el && rootRef.value?.contains(el)) el.blur();
    }
  },
);

// Inline search bar state — one shared bar, operates on the active tab's SearchAddon.
const activeIsRun = computed(() => tabs.value.find((t) => t.id === activeId.value)?.type === "run");
const searchVisible = ref(false);
const searchQuery = ref("");
const searchHasResult = ref(true);

/** Shortcut shown in the search button's tooltip (see onKeyDown). */
const searchShortcut = IS_MAC ? "⌘F" : "Ctrl+F";
/** The same shortcut for assistive tech (aria-keyshortcuts syntax). */
const searchKeyShortcuts = IS_MAC ? "Meta+F" : "Control+F";

function openSearch() {
  if (activeIsRun.value) return;
  searchVisible.value = true;
  nextTick(() => searchInputRef.value?.focus());
}

function closeSearch() {
  searchVisible.value = false;
  searchQuery.value = "";
  // keepFocus: back to the terminal the search was in. The field goes away
  // with the bar; blur it first so it does not count as a field in use.
  if (props.keepFocus) {
    searchInputRef.value?.blur();
    focusActive();
  }
}

function doSearch(direction: "next" | "prev") {
  const active = tabs.value.find(t => t.id === activeId.value);
  if (!active) return;
  const entry = terms.get(active.id);
  if (!entry || !searchQuery.value) return;
  const opts = { regex: false, caseSensitive: false };
  const found =
    direction === "next"
      ? entry.term.findNext(searchQuery.value, opts)
      : entry.term.findPrevious(searchQuery.value, opts);
  searchHasResult.value = found !== false;
}

/** ⌘F / Ctrl+F — opens the terminal search (see onKeyDown). */
function isSearchChord(e: KeyboardEvent): boolean {
  return (e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f";
}

function onKeyDown(e: KeyboardEvent) {
  if (isSearchChord(e)) {
    e.preventDefault();
    openSearch();
  }
  if (e.key === "Escape" && searchVisible.value) {
    closeSearch();
  }
}

// Inline rename.
const editingId = ref<number | null>(null);
const editValue = ref("");
function startRename(tab: TerminalTab) {
  editingId.value = tab.id;
  editValue.value = tab.title;
}
function commitRename(tab: TerminalTab) {
  if (editValue.value.trim()) {
    sessions.renameTab(props.scope, tab.id, editValue.value.trim());
  }
  editingId.value = null;
}

function selectTab(tab: TerminalTab) {
  sessions.setActive(props.scope, tab.id);
  sessions.markRead(props.scope, tab.id);
}

onBeforeUnmount(() => {
  for (const id of [...terms.keys()]) disposeEntry(id);
  // Removing a focused node does not reliably fire focusout (WebKit): a
  // surface unmounted while it holds focus gives the flag up itself.
  if (holdsFocus && props.shown) sessions.terminalFocused.value = false;
  // No manual removeEventListener for the dropdown — watchEffect cleans it up
  // automatically when the component unmounts.
});
</script>

<template>
  <div ref="rootRef" class="tp-surface" @focusin="onFocusIn" @focusout="onFocusOut" @keydown="onKeyDown">
    <!-- Tab bar — the classic panel moves on a drag of its empty space -->
    <div class="tp__tabs" @mousedown="emit('tabs-mousedown', $event)">
      <button
        v-for="tab in tabs"
        :key="tab.id"
        class="tp__tab"
        :class="{ 'tp__tab--active': tab.id === activeId, 'tp__tab--exited': tab.status === 'exited' }"
        @click="selectTab(tab)"
        @dblclick="startRename(tab)"
      >
        <input
          v-if="editingId === tab.id"
          v-model="editValue"
          class="tp__rename"
          @keyup.enter="commitRename(tab)"
          @blur="commitRename(tab)"
        />
        <span v-else class="tp__tab-label">
          <svg v-if="tab.type === 'shell' || tab.type === 'setup'" class="tp__tab-icon tp__tab-icon--shell" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>
          </svg>
          <AgentIcon v-else class="tp__tab-icon" :agent="tab.type === 'run' ? (tab.agentSeen ?? 'claude') : tab.type" />
          <svg v-if="tab.type === 'run'" class="tp__tab-run" width="9" height="9" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>
          <span
            v-if="tabMark(tab.status)"
            class="tp__status"
            :class="'tp__status--' + tabMark(tab.status)"
            role="img"
            :aria-label="tabStatusText(tab)"
            v-tooltip="tabStatusText(tab)"
          />
          {{ tab.title }}
          <span v-if="tab.hasUnread && tab.id !== activeId" class="tp__unread" />
        </span>
        <span
          class="tp__close"
          role="button"
          :aria-label="t('terminal.closeTab')"
          @click.stop="sessions.closeTab(props.scope, tab.id)"
        >×</span>
      </button>

      <div v-if="!noNew" class="tp__new-wrap">
        <button
          class="tp__new"
          v-tooltip="t('terminal.newTab')"
          :aria-label="t('terminal.newTab')"
          aria-haspopup="menu"
          :aria-expanded="showDropdown"
          @click="openDropdown"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
            <line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>
          </svg>
        </button>
        <div
          v-if="showDropdown"
          ref="menuRef"
          class="gw-menu tp__menu"
          :class="{ 'tp__menu--up': menuUp }"
          role="menu"
          @click.stop
        >
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => newTab())">
            <svg class="tp__menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>
            </svg>
            {{ t('terminal.menuShell') }}
          </button>
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => newTab('claude'))">
            <AgentIcon class="tp__menu-icon" agent="claude" />
            {{ t('terminal.menuClaude') }}
          </button>
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => newTab('codex'))">
            <AgentIcon class="tp__menu-icon" agent="codex" />
            {{ t('terminal.menuCodex') }}
          </button>
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => newTab('opencode'))">
            <AgentIcon class="tp__menu-icon" agent="opencode" />
            {{ t('terminal.menuOpenCode') }}
          </button>
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => newTab('antigravity'))">
            <AgentIcon class="tp__menu-icon" agent="antigravity" />
            {{ t('terminal.menuAntigravity') }}
          </button>
          <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => newTab('vibe'))">
            <AgentIcon class="tp__menu-icon" agent="vibe" />
            {{ t('terminal.menuVibe') }}
          </button>
          <template v-if="runs">
            <div class="gw-menu__separator" role="separator"></div>
            <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new-run'))">
              <svg class="tp__menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polygon points="6 4 20 12 6 20 6 4"/>
              </svg>
              {{ tw('run.menuItem') }}
            </button>
            <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('new-action-run'))">
              <svg class="tp__menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M13 2 4 14h7l-1 8 9-12h-7z"/>
              </svg>
              {{ tw('action.menuItem') }}
            </button>
          </template>
          <template v-if="classicMenu">
            <div class="gw-menu__separator" role="separator"></div>
            <button class="gw-menu__item tp__menu-item" role="menuitem" @click="selectDropdownItem(() => emit('open-sessions'))">
              <svg class="tp__menu-icon" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/>
                <circle cx="4.5" cy="6" r="1"/><circle cx="4.5" cy="12" r="1"/><circle cx="4.5" cy="18" r="1"/>
              </svg>
              {{ t('terminal.menuSessions') }}
            </button>
            <div class="gw-menu__separator" role="separator"></div>
            <button class="gw-menu__item tp__menu-item tp__menu-item--ai" role="menuitem" @click="selectDropdownItem(() => emit('new-ai-task'))">
              <AiSparkle class="tp__menu-icon" :size="14" :animated="false" />
              {{ t('terminal.menuNewAiTask') }}
            </button>
          </template>
        </div>
      </div>
      <slot name="tabs-end" />
    </div>

    <!-- Terminal host elements — one per tab, visibility toggled via v-show -->
    <div class="tp__body">
      <!-- Search bar — shown when searchVisible is true -->
      <div v-if="searchVisible" class="tp__search">
        <input
          ref="searchInputRef"
          class="tp__search-input"
          :placeholder="t('terminal.searchPlaceholder')"
          v-model="searchQuery"
          @input="doSearch('next')"
          @keyup.enter="doSearch('next')"
          @keyup.shift.enter="doSearch('prev')"
        />
        <button class="tp__search-btn" @click="doSearch('prev')" v-tooltip="t('terminal.searchPrev')" :aria-label="t('terminal.searchPrev')">↑</button>
        <button class="tp__search-btn" @click="doSearch('next')" v-tooltip="t('terminal.searchNext')" :aria-label="t('terminal.searchNext')">↓</button>
        <span v-if="!searchHasResult" class="tp__search-noresult">{{ t('terminal.searchNoResult') }}</span>
        <button class="tp__search-close" @click="closeSearch" v-tooltip="t('terminal.searchClose')" :aria-label="t('terminal.searchClose')">×</button>
      </div>
      <div class="tp__hosts">
        <template v-for="tab in tabs" :key="tab.id">
          <div v-if="tab.type === 'run'" v-show="tab.id === activeId" class="tp__host tp__host--run">
            <RunView
              :scope="props.scope"
              :tab="tab"
              :shown="props.shown && tab.id === activeId"
              @open-file="emit('open-file', $event)"
              @continue="emit('continue', $event)"
            />
          </div>
          <div
            v-else
            class="tp__host"
            :ref="(el) => { if (el) hostRefs[tab.id] = el as HTMLElement; }"
            v-show="tab.id === activeId"
            @contextmenu="onContextMenu($event, tab)"
          />
        </template>
        <!-- No open tabs → keep the dark terminal surface with a hint. -->
        <div v-if="!tabs.length" class="tp__empty">
          {{ t('terminal.emptyHint') }}
        </div>

        <!-- Floating search affordance — bottom-right, semi-transparent until
             hovered. Hidden while the search bar is already open. -->
        <button
          v-if="tabs.length && !searchVisible && !activeIsRun"
          class="tp__search-fab"
          v-tooltip="t('terminal.searchOpen', searchShortcut)"
          :aria-label="t('terminal.ctxSearch')"
          :aria-keyshortcuts="searchKeyShortcuts"
          @click="openSearch"
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="10" cy="10" r="7"/><line x1="20" y1="20" x2="14.95" y2="14.95"/>
          </svg>
        </button>
      </div>
    </div>

    <!-- Right-click context menu — teleported to <body> because the classic
         panel uses backdrop-filter, which establishes a containing block that
         would trap position:fixed (clientX/clientY are viewport-relative). -->
    <Teleport to="body">
      <div
        v-if="ctxMenu.visible"
        class="tp__ctx"
        :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
        @click.stop
        @contextmenu.prevent
      >
        <button class="tp__ctx-item" @click="ctxCopy">{{ t('terminal.ctxCopy') }}</button>
        <button class="tp__ctx-item" @click="ctxPaste">{{ t('terminal.ctxPaste') }}</button>
        <button class="tp__ctx-item" @click="ctxClear">{{ t('terminal.ctxClear') }}</button>
        <button class="tp__ctx-item" @click="ctxSelectAll">{{ t('terminal.ctxSelectAll') }}</button>
        <button class="tp__ctx-item" @click="ctxSearch">{{ t('terminal.ctxSearch') }}</button>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.tp-surface {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
}

.tp__tabs {
  display: flex;
  gap: 2px;
  /* Stretch, not center: the + button takes the tabs' full height so it sits
     flush on the terminal surface like a tab does. */
  align-items: stretch;
  padding: 1px 6px 0px;
  margin-bottom: 0px;
  flex-shrink: 0;
}

.tp__tab {
  display: flex;
  gap: 6px;
  align-items: center;
  padding: 7px 10px;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
  background: var(--bg-base, var(--color-bg));
  opacity: 0.7;
  border: none;
  cursor: pointer;
  color: inherit;
  font-size: var(--font-size-sm);
}

.tp__tab--active {
  background: var(--bg-base, var(--color-bg));
  opacity: 1 !important;
}

.tp__close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  border-radius: var(--radius-sm);
  font-size: 12px;
  opacity: 0.5;
  flex-shrink: 0;
}

.tp__close:hover {
  opacity: 1;
  background: var(--color-bg-hover);
}

.tp__new {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: none;
  cursor: pointer;
  padding: 0 16px;
  border-radius: var(--radius-sm) var(--radius-sm) 0 0;
  color: inherit;
  background: var(--bg-base, var(--color-bg));
  opacity: 0.7;
}

.tp__new:hover,
.tp__tab:hover {
  background: var(--bg-base, var(--color-bg));
  opacity: 0.8;
}

.tp__body {
  flex: 1;
  display: flex;
  flex-direction: column;
  min-height: 0;
}

.tp__hosts {
  flex: 1;
  position: relative;
  overflow: hidden;
  min-height: 0;

}

.tp__host {
  position: absolute;
  inset: 0px 6px 7px;
  /* Small top gap so the first line doesn't touch the tab bar. The terminal
     fits its rows to the remaining height (DomTerminal.fit). */
  padding: 6px 7px 0;
  /* Same surface as the active tab, so tab and terminal read as one sheet. */
  background-color: var(--bg-base, var(--color-bg));
  border-radius: 0px var(--radius-sm) var(--radius-sm) var(--radius-sm);
}
/* A background run draws itself edge to edge (RunView has its own padding). */
.tp__host--run {
  padding: 0;
  overflow: hidden;
}
.tp__tab-run {
  flex-shrink: 0;
  margin-left: -3px;
  opacity: 0.7;
}

/* Floating search affordance — bottom-right of the terminal surface. Semi-
   transparent at rest, fully opaque on hover. */
.tp__search-fab {
  position: absolute;
  right: 16px;
  top: 10px;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: 1px solid var(--color-border-strong);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--color-bg-tertiary) 80%, transparent);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  color: var(--color-text);
  cursor: pointer;
  opacity: 0.45;
  transition: opacity 0.15s, background 0.15s;
}

.tp__search-fab:hover {
  opacity: 1;
  background: var(--color-bg-tertiary);
}

.tp__empty {
  position: absolute;
  inset: 0px 6px 7px;
  display: flex;
  align-items: center;
  justify-content: center;
  /* Same surface as a terminal tab (.tp__host), in both themes. */
  background-color: var(--bg-base, var(--color-bg));
  border-radius: 0px var(--radius-sm) var(--radius-sm) var(--radius-sm);
  color: var(--color-text-muted);
  font-size: var(--font-size-xl);
  user-select: none;
}

.terminal {
  padding: 5px;
}

.tp__rename {
  width: 90px;
  background: transparent;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  color: inherit;
  font-size: inherit;
  padding: 0 4px;
}

.tp__new-wrap {
  position: relative;
  display: flex;
}

/* "+" menu — look from the shared .gw-menu / .gw-menu__item (main.css),
   the same as the tab bar's "+" menu (RepoTabStrip). */
.tp__menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 100;
  min-width: 200px;
}

.tp__menu--up {
  top: auto;
  bottom: calc(100% + 4px);
}

/* Left icon slot — one 14px column for every item. */
.tp__menu-icon {
  flex-shrink: 0;
  width: 14px;
  height: 14px;
  color: var(--color-text-muted);
}

.tp__menu-item:hover svg.tp__menu-icon {
  color: var(--color-accent);
}

/* AI entry: the AI colour, like every other AI action (see AiSparkle). */
.tp__menu-item--ai,
.tp__menu-item--ai .tp__menu-icon {
  color: var(--color-ai);
}

.tp__menu-item--ai:hover {
  background: var(--color-ai-soft);
}

.tp__menu-item--ai:hover,
.tp__menu-item--ai:hover .tp__menu-icon {
  color: var(--color-ai-hover);
}

/* Right-click context menu — teleported to <body>, positioned at the cursor. */
.tp__ctx {
  position: fixed;
  background: var(--bg-elevated, var(--color-bg-secondary));
  border: 1px solid var(--border, var(--color-border));
  border-radius: var(--radius-sm);
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.15);
  z-index: 1000;
  min-width: 140px;
  padding: 2px 0;
}

.tp__ctx-item {
  display: block;
  width: 100%;
  padding: 6px 12px;
  text-align: left;
  background: none;
  border: none;
  cursor: pointer;
  font-size: 14px;
  color: var(--text, var(--color-text));
  white-space: nowrap;
}

.tp__ctx-item:hover {
  background: var(--hover, var(--color-hover));
}

.tp__search {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 8px;
  border-bottom: 1px solid var(--border, var(--color-border));
  flex-shrink: 0;
  background: var(--bg-elevated, var(--color-bg-secondary));
}

.tp__search-input {
  flex: 1;
  min-width: 0;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-sm);
  background: var(--bg-base, var(--color-bg));
  color: inherit;
  font-size: var(--font-size-sm);
  padding: 2px 6px;
}

.tp__search-btn {
  border: none;
  background: transparent;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  color: inherit;
  font-size: var(--font-size-sm);
}

.tp__search-btn:hover {
  background: var(--color-bg-hover);
}

.tp__search-noresult {
  font-size: var(--font-size-xs, 11px);
  color: var(--color-danger, #e05c5c);
}

.tp__search-close {
  border: none;
  background: transparent;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: var(--radius-sm);
  color: inherit;
  font-size: 14px;
  opacity: 0.5;
}

.tp__search-close:hover {
  opacity: 1;
  background: var(--color-bg-hover);
}

.tp__tab-label {
  display: flex;
  align-items: center;
  gap: 6px;
}

.tp__tab-icon {
  flex-shrink: 0;
}

.tp__tab-icon--shell {
  opacity: 0.6;
}

.tp__status {
  display: inline-block;
  width: 8px;
  height: 8px;
  flex-shrink: 0;
  box-sizing: border-box;
}
/* Shapes differ as well as colours: the meaning is not carried by colour alone. */
.tp__status--working {
  border-radius: 50%;
  background: var(--color-text-subtle);
  animation: tp-status-pulse 1.4s ease-in-out infinite;
}
.tp__status--blocked {
  background: var(--color-accent);
  transform: rotate(45deg);
}
.tp__status--yourTurn {
  border-radius: 50%;
  border: 2px solid var(--color-accent);
  opacity: 0.8;
}
.tp__status--exited {
  width: 6px;
  height: 2px;
  background: var(--color-text-subtle);
}
.tp__tab--exited {
  color: var(--color-text-subtle);
}
@keyframes tp-status-pulse {
  50% { opacity: 0.3; }
}
@media (prefers-reduced-motion: reduce) {
  .tp__status--working { animation: none; }
}

.tp__unread {
  display: inline-block;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-accent);
  flex-shrink: 0;
}
</style>
