/**
 * Where a task's terminal tabs are drawn: a tree of panes (1 to 4), each with
 * its own tabs and its shown one. Pure and immutable: every function returns a
 * layout, the same object when nothing changed. State in useTerminalLayout.ts.
 */
export const MAX_PANES = 4;
/** The smallest pane worth reading, its tab strip included. */
export const PANE_MIN_W = 280;
export const PANE_MIN_H = 140;
/** Between two panes: the separator. */
export const PANE_GAP = 8;

/** `row`: side by side; `col`: one above the other. */
export type SplitDir = "row" | "col";
export interface Pane {
  kind: "pane";
  id: number;
  /** Tab ids, in the task's tab order. */
  tabs: readonly number[];
  shown: number;
}
export interface Split {
  kind: "split";
  id: number;
  dir: SplitDir;
  /** The part of the room `a` takes. */
  ratio: number;
  a: LayoutNode;
  b: LayoutNode;
}
export type LayoutNode = Pane | Split;
export interface Layout {
  root: LayoutNode;
  /** The pane a new tab opens in: the active tab's. */
  focus: number;
  nextId: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface PaneFrame extends Rect {
  pane: Pane;
}
export interface SeparatorFrame extends Rect {
  id: number;
  dir: SplitDir;
  /** The ratio drawn, and the range the panes' minimum sizes leave. */
  ratio: number;
  min: number;
  max: number;
  /** The start and length, along `dir`, of what the ratio divides. */
  start: number;
  length: number;
}
export interface Frame {
  panes: PaneFrame[];
  separators: SeparatorFrame[];
}

export function singlePane(tabs: readonly number[], shown: number): Layout {
  return { root: { kind: "pane", id: 1, tabs, shown }, focus: 1, nextId: 2 };
}

/** The panes in reading order: left to right, top to bottom, depth first. */
export function panesOf(node: LayoutNode): Pane[] {
  return node.kind === "pane" ? [node] : [...panesOf(node.a), ...panesOf(node.b)];
}

export function paneOfTab(l: Layout, tab: number): Pane | null {
  return panesOf(l.root).find((p) => p.tabs.includes(tab)) ?? null;
}

/** Applies `f` to every pane; a pane it empties leaves, its neighbour takes the room. */
function mapPanes(node: LayoutNode, f: (p: Pane) => Pane): LayoutNode | null {
  if (node.kind === "pane") {
    const p = f(node);
    return p.tabs.length === 0 ? null : p;
  }
  const a = mapPanes(node.a, f);
  const b = mapPanes(node.b, f);
  if (a === null || b === null) return a ?? b;
  return a === node.a && b === node.b ? node : { ...node, a, b };
}

const same = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** The pane with other tabs: when its shown tab left, the one that took its place, else the last. */
function withTabs(p: Pane, tabs: readonly number[]): Pane {
  if (same(p.tabs, tabs)) return p;
  if (tabs.includes(p.shown) || tabs.length === 0) return { ...p, tabs };
  const at = p.tabs.indexOf(p.shown);
  return { ...p, tabs, shown: tabs[Math.min(Math.max(at, 0), tabs.length - 1)] };
}

function withFocus(l: Layout, root: LayoutNode, focus: number): Layout {
  const id = panesOf(root).some((p) => p.id === focus) ? focus : panesOf(root)[0].id;
  return root === l.root && id === l.focus ? l : { ...l, root, focus: id };
}

/**
 * The layout for the tabs that exist now: closed ones leave (with their pane
 * once empty), unknown ones join the focused pane, the active one is shown in
 * its pane, which takes the focus. Null when no tab is left.
 */
export function reconcile(l: Layout, tabs: readonly number[], active: number | null): Layout | null {
  // The focused pane leaving hands the focus to a neighbour: the nearest pane before it.
  const before = panesOf(l.root);
  const kept = mapPanes(l.root, (p) => withTabs(p, p.tabs.filter((t) => tabs.includes(t))));
  if (kept === null) return tabs.length === 0 ? null : singlePane([...tabs], active !== null && tabs.includes(active) ? active : tabs[tabs.length - 1]);
  let focus = l.focus;
  const alive = panesOf(kept);
  if (!alive.some((p) => p.id === focus)) {
    const at = before.findIndex((p) => p.id === focus);
    const near = [...before.slice(0, Math.max(at, 0)).reverse(), ...before.slice(at + 1)];
    focus = (near.find((p) => alive.some((q) => q.id === p.id)) ?? alive[0]).id;
  }
  const known = new Set(alive.flatMap((p) => p.tabs));
  const extra = tabs.filter((t) => !known.has(t));
  // Every pane keeps the task's tab order.
  const inOrder = (ids: readonly number[]) => tabs.filter((t) => ids.includes(t));
  let root = mapPanes(kept, (p) => withTabs(p, inOrder(p.id === focus ? [...p.tabs, ...extra] : p.tabs)))!;
  const home = active === null ? undefined : panesOf(root).find((p) => p.tabs.includes(active));
  if (home) {
    focus = home.id;
    if (home.shown !== active) root = mapPanes(root, (p) => (p.id === home.id ? { ...p, shown: active! } : p))!;
  }
  return withFocus(l, root, focus);
}

function replace(node: LayoutNode, id: number, by: (p: Pane) => LayoutNode): LayoutNode {
  if (node.kind === "pane") return node.id === id ? by(node) : node;
  return { ...node, a: replace(node.a, id, by), b: replace(node.b, id, by) };
}

/** Where a pane goes beside another one. */
export type Side = "left" | "right" | "top" | "bottom";

/**
 * Takes `tab` out of its pane into a new one beside pane `target`, its own or
 * another. `keep`: what its old pane shows then. Nothing when that leaves the
 * panes as they are (a tab alone, beside itself), or makes a fifth one.
 */
export function placeBeside(l: Layout, tab: number, target: number, side: Side, keep?: number | null): Layout {
  const from = paneOfTab(l, tab);
  const panes = panesOf(l.root);
  if (!from || !panes.some((p) => p.id === target)) return l;
  const leaves = from.tabs.length === 1;
  if (leaves ? from.id === target : panes.length >= MAX_PANES) return l;
  const rest = mapPanes(l.root, (p) => {
    if (p.id !== from.id) return p;
    const left = withTabs(p, p.tabs.filter((t) => t !== tab));
    return keep != null && left.tabs.includes(keep) ? { ...left, shown: keep } : left;
  })!;
  const id = l.nextId;
  const fresh: Pane = { kind: "pane", id, tabs: [tab], shown: tab };
  const first = side === "left" || side === "top";
  const root = replace(rest, target, (p) => ({
    kind: "split",
    id: id + 1,
    dir: side === "left" || side === "right" ? "row" : "col",
    ratio: 0.5,
    a: first ? fresh : p,
    b: first ? p : fresh,
  }));
  return { root, focus: id, nextId: id + 2 };
}

/** Takes `tab` out of its pane into a new one after it. `keep`: the tab the old pane showed before `tab` was opened in it. */
export function splitOff(l: Layout, tab: number, dir: SplitDir, keep?: number | null): Layout {
  const from = paneOfTab(l, tab);
  return from ? placeBeside(l, tab, from.id, dir === "row" ? "right" : "bottom", keep) : l;
}

/** Moves `tab` into pane `to`, shown there; `order`: the task's tab order. */
export function moveToPane(l: Layout, tab: number, to: number, order: readonly number[]): Layout {
  const from = paneOfTab(l, tab);
  if (!from || from.id === to || !panesOf(l.root).some((p) => p.id === to)) return l;
  const root = mapPanes(l.root, (p) => {
    if (p.id === from.id) return withTabs(p, p.tabs.filter((t) => t !== tab));
    if (p.id === to) return { ...p, tabs: order.filter((t) => t === tab || p.tabs.includes(t)), shown: tab };
    return p;
  })!;
  return { ...l, root, focus: to };
}

export function setRatio(l: Layout, splitId: number, ratio: number): Layout {
  if (!Number.isFinite(ratio)) return l;
  const value = Math.min(0.95, Math.max(0.05, ratio));
  const walk = (n: LayoutNode): LayoutNode => {
    if (n.kind === "pane") return n;
    if (n.id === splitId) return n.ratio === value ? n : { ...n, ratio: value };
    const a = walk(n.a);
    const b = walk(n.b);
    return a === n.a && b === n.b ? n : { ...n, a, b };
  };
  const root = walk(l.root);
  return root === l.root ? l : { ...l, root };
}

function minSize(n: LayoutNode): { w: number; h: number } {
  if (n.kind === "pane") return { w: PANE_MIN_W, h: PANE_MIN_H };
  const a = minSize(n.a);
  const b = minSize(n.b);
  return n.dir === "row"
    ? { w: a.w + b.w + PANE_GAP, h: Math.max(a.h, b.h) }
    : { w: Math.max(a.w, b.w), h: a.h + b.h + PANE_GAP };
}

/** Every pane's place in `w` × `h` px, none under its minimum; null when they do not all fit. */
export function measure(root: LayoutNode, w: number, h: number): Frame | null {
  const need = minSize(root);
  if (need.w > w || need.h > h) return null;
  const out: Frame = { panes: [], separators: [] };
  const place = (n: LayoutNode, r: Rect): void => {
    if (n.kind === "pane") {
      out.panes.push({ pane: n, ...r });
      return;
    }
    const row = n.dir === "row";
    const length = (row ? r.w : r.h) - PANE_GAP;
    const least = (x: LayoutNode) => (row ? minSize(x).w : minSize(x).h);
    const min = least(n.a) / length;
    const max = 1 - least(n.b) / length;
    const size = Math.round(length * Math.min(max, Math.max(min, n.ratio)));
    const start = row ? r.x : r.y;
    if (row) {
      place(n.a, { ...r, w: size });
      place(n.b, { ...r, x: r.x + size + PANE_GAP, w: length - size });
    } else {
      place(n.a, { ...r, h: size });
      place(n.b, { ...r, y: r.y + size + PANE_GAP, h: length - size });
    }
    out.separators.push({
      id: n.id, dir: n.dir, ratio: size / length, min, max, start, length,
      ...(row ? { x: r.x + size, y: r.y, w: PANE_GAP, h: r.h } : { x: r.x, y: r.y + size, w: r.w, h: PANE_GAP }),
    });
  };
  place(root, { x: 0, y: 0, w, h });
  return out;
}

/** Whether a pane of this size can be cut in two. */
export function roomToSplit(size: { w: number; h: number }, dir: SplitDir): boolean {
  return dir === "row"
    ? size.w >= 2 * PANE_MIN_W + PANE_GAP && size.h >= PANE_MIN_H
    : size.h >= 2 * PANE_MIN_H + PANE_GAP && size.w >= PANE_MIN_W;
}

// ─── A tab dropped on a pane ─────────────────────────────

/**
 * In pane `pane` (null: the only one) before tab `before` (null: last), or in a
 * new pane at its side. `onBody`: let go of on the terminal, not on the strip.
 */
export type Drop = { pane: number | null; before: number | null; onBody?: true } | { pane: number | null; side: Side };

/** The part of a terminal, from each edge, that means "beside it"; the rest means "in it". */
const EDGE = 0.25;

/** The edge of `r` the point is near, the nearest when it is near two; null in the middle. */
export function sideAt(r: Rect, x: number, y: number): Side | null {
  const from: [Side, number][] = [
    ["left", (x - r.x) / r.w],
    ["right", (r.x + r.w - x) / r.w],
    ["top", (y - r.y) / r.h],
    ["bottom", (r.y + r.h - y) / r.h],
  ];
  const [side, part] = from.reduce((a, b) => (b[1] < a[1] ? b : a));
  return part < EDGE ? side : null;
}

/** The half of `r` a pane at `side` takes; all of it for none. */
export function halfOf(r: Rect, side: Side | null): Rect {
  const w = side === "left" || side === "right" ? r.w / 2 : r.w;
  const h = side === "top" || side === "bottom" ? r.h / 2 : r.h;
  return { x: side === "right" ? r.x + w : r.x, y: side === "bottom" ? r.y + h : r.y, w, h };
}

// ─── Kept through a window reload, by session id ─────────

export type SavedNode = { tabs: number[]; shown: number } | { dir: SplitDir; ratio: number; a: SavedNode; b: SavedNode };

/** The layout with session ids; a tab still spawning has none and is left out. */
export function toSaved(n: LayoutNode, sessionOf: (tab: number) => number | null): SavedNode {
  if (n.kind === "split") return { dir: n.dir, ratio: n.ratio, a: toSaved(n.a, sessionOf), b: toSaved(n.b, sessionOf) };
  return { tabs: n.tabs.map(sessionOf).filter((s): s is number => s !== null), shown: sessionOf(n.shown) ?? -1 };
}

/** Reads a saved layout, trusting nothing in it; null unless it gives at least two panes of known tabs. */
export function fromSaved(saved: unknown, tabOf: (session: number) => number | null): Layout | null {
  let nextId = 1;
  const taken = new Set<number>();
  const read = (n: any, depth: number): LayoutNode | null => {
    if (!n || typeof n !== "object" || depth > MAX_PANES) return null;
    if (Array.isArray(n.tabs)) {
      const tabs: number[] = [];
      for (const s of n.tabs) {
        const tab = typeof s === "number" ? tabOf(s) : null;
        if (tab === null || taken.has(tab)) continue;
        taken.add(tab);
        tabs.push(tab);
      }
      if (tabs.length === 0) return null;
      const shown = typeof n.shown === "number" ? tabOf(n.shown) : null;
      return { kind: "pane", id: nextId++, tabs, shown: shown !== null && tabs.includes(shown) ? shown : tabs[0] };
    }
    if (n.dir !== "row" && n.dir !== "col") return null;
    const a = read(n.a, depth + 1);
    const b = read(n.b, depth + 1);
    if (a === null || b === null) return a ?? b;
    const ratio = Number.isFinite(n.ratio) ? Math.min(0.95, Math.max(0.05, n.ratio)) : 0.5;
    return { kind: "split", id: nextId++, dir: n.dir, ratio, a, b };
  };
  const root = read(saved, 0);
  if (root === null) return null;
  const panes = panesOf(root);
  return panes.length < 2 || panes.length > MAX_PANES ? null : { root, focus: panes[0].id, nextId };
}

// ─── Shortcuts ───────────────────────────────────────────

type KeyLike = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">;

/**
 * A new shell beside the active terminal: Cmd+D / Cmd+Shift+D on macOS;
 * Ctrl+Shift+D / Ctrl+Shift+O elsewhere (Ctrl+D ends a shell).
 */
export function resolveSplitShortcut(e: KeyLike, isMac: boolean): SplitDir | null {
  if (e.altKey) return null;
  const key = e.key.toLowerCase();
  if (isMac) return e.metaKey && !e.ctrlKey && key === "d" ? (e.shiftKey ? "col" : "row") : null;
  if (!e.ctrlKey || e.metaKey || !e.shiftKey) return null;
  return key === "d" ? "row" : key === "o" ? "col" : null;
}

export function splitShortcutLabel(dir: SplitDir, isMac: boolean): string {
  if (isMac) return dir === "row" ? "⌘D" : "⇧⌘D";
  return dir === "row" ? "Ctrl+Shift+D" : "Ctrl+Shift+O";
}
