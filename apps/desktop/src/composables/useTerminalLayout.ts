/**
 * The split layout of each task's terminal tabs (workspace only). A scope
 * without an entry has one pane, which is every task until it is split. Lazy:
 * imported by the terminal surface and the workspace, never by the store.
 */
import { shallowReactive } from "vue";
import { session } from "../utils/terminalTabRecord";
import { setNextActive, useTerminalSessions } from "./useTerminalSessions";
import {
  fromSaved, measure, moveToPane, paneOfTab, panesOf, placeBeside, reconcile, setRatio, singlePane, splitOff, toSaved,
  type Drop, type Layout, type SavedNode, type SplitDir,
} from "./terminalLayout";

export const TERMINAL_LAYOUTS_KEY = "gitwand-terminal-layouts";

const layouts = shallowReactive(new Map<string, Layout>());
let loaded = false;
let saveQueued = false;

const idsOf = (scope: string) => {
  const s = useTerminalSessions();
  return s.hasTabs(scope) ? s.tabsFor(scope).map((t) => t.id) : [];
};

// The active tab closed: the next one is in its pane, or in the pane that took its room.
setNextActive((scope, tabIds) => {
  const l = layouts.get(scope);
  const next = l ? reconcile(l, tabIds, null) : null;
  return next ? (panesOf(next.root).find((p) => p.id === next.focus)?.shown ?? null) : null;
});

function store(scope: string, next: Layout | null): void {
  // One pane needs no layout: it is every tab, in the task's order.
  if (next === null || next.root.kind === "pane") layouts.delete(scope);
  else if (layouts.get(scope) !== next) layouts.set(scope, next);
  save();
}

/** Once per burst, and only after the restore: a half-restored page keeps the old record. */
function save(): void {
  const s = useTerminalSessions();
  if (saveQueued || !loaded) return;
  saveQueued = true;
  queueMicrotask(() => {
    saveQueued = false;
    const scopes: Record<string, SavedNode> = {};
    for (const [scope, l] of layouts) {
      const sessions = new Map(s.tabsFor(scope).map((t) => [t.id, t.sessionId]));
      scopes[scope] = toSaved(l.root, (tab) => {
        const id = sessions.get(tab) ?? -1;
        return id >= 0 ? id : null;
      });
    }
    try {
      session()?.setItem(TERMINAL_LAYOUTS_KEY, JSON.stringify({ v: 1, scopes }));
    } catch {
      // Quota or no storage: one pane after a reload.
    }
  });
}

/** Reads the layouts of the page before a reload, once its tabs are back. */
function load(): void {
  const s = useTerminalSessions();
  if (loaded || !s.restored.value) return;
  loaded = true;
  let saved: unknown;
  try {
    const r = JSON.parse(session()?.getItem(TERMINAL_LAYOUTS_KEY) ?? "null");
    saved = r?.v === 1 ? r.scopes : null;
  } catch {
    return;
  }
  if (!saved || typeof saved !== "object") return;
  for (const [scope, node] of Object.entries(saved)) {
    if (layouts.has(scope) || !s.hasTabs(scope)) continue;
    const tabs = s.tabsFor(scope);
    const l = fromSaved(node, (id) => tabs.find((t) => t.sessionId === id)?.id ?? null);
    if (l) store(scope, reconcile(l, idsOf(scope), s.activeTabId(scope)));
  }
}

export function useTerminalLayout() {
  const s = useTerminalSessions();

  /** The task's layout; null while it has one pane. */
  function layoutOf(scope: string): Layout | null {
    return layouts.get(scope) ?? null;
  }

  /** Follows the tabs that opened, closed or became active; also reads the saved layouts once. */
  function sync(scope: string): void {
    load();
    const l = layouts.get(scope);
    if (!l) return save();
    const ids = idsOf(scope);
    const active = s.activeTabId(scope);
    const next = reconcile(l, ids, active);
    store(scope, next);
    // The active tab has just left: its pane's next one, even when that pane is now the only one.
    if (next && active !== null && !ids.includes(active)) {
      const shown = panesOf(next.root).find((p) => p.id === next.focus)?.shown;
      if (shown !== undefined) s.setActive(scope, shown);
    }
  }

  /** `tab` into a new pane beside the one it is in; `keep`: what that one goes back to. False when refused. */
  function split(scope: string, tab: number, dir: SplitDir, keep?: number | null): boolean {
    const ids = idsOf(scope);
    const from = layouts.get(scope) ?? singlePane(ids, s.activeTabId(scope) ?? tab);
    const next = splitOff(from, tab, dir, keep);
    if (next === from) return false;
    store(scope, next);
    s.setActive(scope, tab);
    return true;
  }

  function moveTo(scope: string, tab: number, pane: number): void {
    const l = layouts.get(scope);
    if (!l) return;
    store(scope, moveToPane(l, tab, pane, idsOf(scope)));
    s.setActive(scope, tab);
  }

  /** The layout with `tab` dropped beside a pane; null when refused, or when the panes would not all fit in `room`. */
  function beside(scope: string, tab: number, d: Extract<Drop, { side: unknown }>, room: { w: number; h: number }): Layout | null {
    const from = layouts.get(scope) ?? singlePane(idsOf(scope), s.activeTabId(scope) ?? tab);
    const next = placeBeside(from, tab, d.pane ?? from.focus, d.side);
    return next !== from && measure(next.root, room.w, room.h) ? next : null;
  }

  function canDropBeside(scope: string, tab: number, d: Extract<Drop, { side: unknown }>, room: { w: number; h: number }): boolean {
    return beside(scope, tab, d, room) !== null;
  }

  /** A dragged tab let go of on `d`: it moves there and becomes the active one. */
  function drop(scope: string, tab: number, d: Drop, room: { w: number; h: number }): void {
    const ids = idsOf(scope);
    if (!ids.includes(tab)) return;
    if ("side" in d) {
      const next = beside(scope, tab, d, room);
      if (next) store(scope, next);
    } else {
      const own = d.pane === null ? null : panesOf(layouts.get(scope)?.root ?? singlePane(ids, tab).root).find((p) => p.id === d.pane);
      // Last in a pane: right after its last tab in the task's order, which every pane follows.
      const last = own?.tabs.filter((t) => t !== tab).pop();
      const others = ids.filter((t) => t !== tab);
      s.moveTab(scope, tab, d.before ?? (last === undefined ? null : (others[others.indexOf(last) + 1] ?? null)));
      sync(scope);
      const l = layouts.get(scope);
      if (l && d.pane !== null && paneOfTab(l, tab)?.id !== d.pane) store(scope, moveToPane(l, tab, d.pane, idsOf(scope)));
    }
    s.setActive(scope, tab);
  }

  function resize(scope: string, splitId: number, ratio: number): void {
    const l = layouts.get(scope);
    if (l) store(scope, setRatio(l, splitId, ratio));
  }

  /** Back to one pane, the active tab shown. */
  function join(scope: string): void {
    store(scope, null);
  }

  /** The tabs in the order the strips show them: what Cmd/Ctrl+1–9 counts. */
  function orderOf(scope: string): readonly number[] {
    const l = layouts.get(scope);
    return l ? panesOf(l.root).flatMap((p) => p.tabs) : idsOf(scope);
  }

  return { layoutOf, sync, split, moveTo, canDropBeside, drop, resize, join, orderOf };
}

/** Tests only: a new page. */
export function __resetLayoutForTests(): void {
  layouts.clear();
  loaded = false;
  saveQueued = false;
}
