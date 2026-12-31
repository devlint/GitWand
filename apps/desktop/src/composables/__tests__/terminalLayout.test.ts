import { describe, it, expect, vi, beforeEach } from "vitest";
import { watch } from "vue";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42), terminalWrite: vi.fn(), terminalResize: vi.fn(),
  terminalClose: vi.fn(async () => {}), terminalAttach: vi.fn(async () => {}),
}));

import {
  fromSaved, halfOf, measure, moveToPane, panesOf, placeBeside, reconcile, resolveSplitShortcut, roomToSplit, setRatio, sideAt, singlePane, splitOff, toSaved,
  PANE_GAP, PANE_MIN_W, type Layout,
} from "../terminalLayout";
import { useTerminalLayout, __resetLayoutForTests, TERMINAL_LAYOUTS_KEY } from "../useTerminalLayout";
import { useTerminalSessions, __resetForTests } from "../useTerminalSessions";

const paneIdOf = (l: Layout, tab: number) => panesOf(l.root).find((p) => p.tabs.includes(tab))!.id;
const shape = (l: Layout | null) => l && panesOf(l.root).map((p) => [[...p.tabs], p.shown]);
/** Tabs 1, 2 in the left pane, 3 in the right one, which has the focus. */
const two = () => splitOff(singlePane([1, 2, 3], 3), 3, "row", 1);

describe("terminalLayout", () => {
  it("splits a tab off into a focused pane, the old pane back on what it showed", () => {
    const l = two();
    expect(shape(l)).toEqual([[[1, 2], 1], [[3], 3]]);
    expect(panesOf(l.root)[1].id).toBe(l.focus);
  });

  it("refuses a tab alone in its pane, and a fifth pane", () => {
    const l = two();
    expect(splitOff(l, 3, "col")).toBe(l);
    let m = singlePane([1, 2, 3, 4, 5], 1);
    for (const t of [2, 3, 4]) m = splitOff(m, t, "row");
    expect(panesOf(m.root)).toHaveLength(4);
    expect(splitOff(m, 5, "col")).toBe(m);
  });

  it("a new tab joins the focused pane; the active tab is shown and takes the focus", () => {
    const l = reconcile(two(), [1, 2, 3, 4], 4)!;
    expect(shape(l)).toEqual([[[1, 2], 1], [[3, 4], 4]]);
    const m = reconcile(l, [1, 2, 3, 4], 2)!;
    expect(shape(m)).toEqual([[[1, 2], 2], [[3, 4], 4]]);
    expect(m.focus).toBe(panesOf(m.root)[0].id);
    expect(reconcile(m, [1, 2, 3, 4], 2)).toBe(m);
  });

  it("a pane without tabs leaves and its neighbour takes the focus; no tab, no layout", () => {
    const l = reconcile(two(), [1, 2], 3)!;
    expect(l.root.kind).toBe("pane");
    expect(shape(l)).toEqual([[[1, 2], 1]]);
    expect(reconcile(two(), [], null)).toBeNull();
  });

  it("moves a tab to another pane, in the task's order, and drops the pane it empties", () => {
    const l = two();
    const left = panesOf(l.root)[0].id;
    const right = panesOf(l.root)[1].id;
    expect(shape(moveToPane(l, 1, right, [1, 2, 3]))).toEqual([[[2], 2], [[1, 3], 1]]);
    expect(shape(moveToPane(l, 3, left, [3, 1, 2]))).toEqual([[[3, 1, 2], 3]]);
  });

  it("places panes without overlap, never under their minimum, or not at all", () => {
    const l = setRatio(two(), (two().root as any).id, 0.05);
    const f = measure(l.root, 900, 400)!;
    expect(f.panes.map((p) => [p.x, p.w])).toEqual([[0, PANE_MIN_W], [PANE_MIN_W + PANE_GAP, 900 - PANE_MIN_W - PANE_GAP]]);
    expect(f.separators[0]).toMatchObject({ x: PANE_MIN_W, w: PANE_GAP, dir: "row" });
    expect(measure(l.root, 2 * PANE_MIN_W, 400)).toBeNull();
    expect(roomToSplit({ w: 2 * PANE_MIN_W, h: 400 }, "row")).toBe(false);
    expect(roomToSplit({ w: 2 * PANE_MIN_W, h: 400 }, "col")).toBe(true);
  });

  it("round-trips by session id, and gives nothing for a damaged record", () => {
    const l = two();
    const saved = JSON.parse(JSON.stringify(toSaved(l.root, (t) => t * 10)));
    expect(shape(fromSaved(saved, (s) => s / 10))).toEqual(shape(l));
    expect(fromSaved(saved, (s) => (s === 30 ? null : s / 10))).toBeNull();
    let deep: any = { tabs: [10], shown: 10 };
    for (let i = 0; i < 50; i++) deep = { dir: "row", ratio: "x", a: deep, b: null };
    for (const bad of [null, 3, "x", {}, { dir: "z" }, { tabs: "no" }, deep]) expect(fromSaved(bad, (s) => s)).toBeNull();
  });

  it("the split chords, and never Ctrl+D", () => {
    const k = (key: string, o: object) => ({ key, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
    expect(resolveSplitShortcut(k("d", { metaKey: true }), true)).toBe("row");
    expect(resolveSplitShortcut(k("D", { metaKey: true, shiftKey: true }), true)).toBe("col");
    expect(resolveSplitShortcut(k("d", { ctrlKey: true }), true)).toBeNull();
    expect(resolveSplitShortcut(k("d", { ctrlKey: true }), false)).toBeNull();
    expect(resolveSplitShortcut(k("D", { ctrlKey: true, shiftKey: true }), false)).toBe("row");
    expect(resolveSplitShortcut(k("O", { ctrlKey: true, shiftKey: true }), false)).toBe("col");
  });
});

describe("useTerminalLayout", () => {
  const R = "/r";
  let store: Map<string, string>;
  let session = 10;
  const open = () => useTerminalSessions().openTab(R, R, () => {}, { type: "claude", spawn: async () => session++ });
  const flush = () => new Promise((r) => setTimeout(r));

  beforeEach(() => {
    __resetForTests();
    __resetLayoutForTests();
    session = 10;
    store = new Map();
    vi.stubGlobal("sessionStorage", { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) });
  });

  it("closing the active tab shows its pane's next one; its last tab, the neighbour's", async () => {
    const s = useTerminalSessions();
    const layout = useTerminalLayout();
    const [a, b, c, d] = [await open(), await open(), await open(), await open()];
    // [a, b] and [c, d], c active: the last tab of the list is not what follows.
    layout.split(R, c.id, "row", a.id);
    layout.moveTo(R, d.id, layout.layoutOf(R)!.focus);
    s.setActive(R, c.id);
    layout.sync(R);
    await s.closeTab(R, c.id);
    layout.sync(R);
    expect(s.activeTabId(R)).toBe(d.id);
    await s.closeTab(R, d.id);
    layout.sync(R);
    expect(s.activeTabId(R)).toBe(a.id);
    expect(layout.layoutOf(R)).toBeNull();
    expect(layout.orderOf(R)).toEqual([a.id, b.id]);
  });

  it("comes back after a reload, on the same sessions", async () => {
    const s = useTerminalSessions();
    s.beginRestore(Promise.resolve());
    await s.whenRestored();
    const layout = useTerminalLayout();
    const [a, b] = [await open(), await open()];
    layout.sync(R);
    layout.split(R, b.id, "col", a.id);
    await flush();
    expect(JSON.parse(store.get(TERMINAL_LAYOUTS_KEY)!).scopes[R]).toMatchObject({ dir: "col", a: { tabs: [10] }, b: { tabs: [11] } });

    __resetForTests();
    __resetLayoutForTests();
    session = 10;
    await open(); // another tab id for the same session
    await open();
    s.beginRestore(Promise.resolve());
    await s.whenRestored();
    layout.sync(R);
    expect(panesOf(layout.layoutOf(R)!.root)).toHaveLength(2);
  });
});

describe("a tab dropped beside a pane", () => {
  it("goes on the side asked, beside its own pane or another", () => {
    const one = singlePane([1, 2, 3], 1);
    expect(shape(placeBeside(one, 3, 1, "left"))).toEqual([[[3], 3], [[1, 2], 1]]);
    const l = two();
    const right = panesOf(l.root)[1].id;
    const under = placeBeside(l, 1, right, "top");
    expect(shape(under)).toEqual([[[2], 2], [[1], 1], [[3], 3]]);
    expect(measure(under.root, 1000, 600)!.panes.map((p) => [p.x, p.y])).toEqual([[0, 0], [504, 0], [504, 304]]);
  });

  it("a tab alone in its pane takes the pane with it: two panes swap, four stay four", () => {
    const l = two();
    const [left, right] = panesOf(l.root);
    expect(shape(placeBeside(l, 3, left.id, "left"))).toEqual([[[3], 3], [[1, 2], 1]]);
    expect(placeBeside(l, 3, right.id, "left")).toBe(l);
    let m = singlePane([1, 2, 3, 4, 5], 1);
    for (const t of [2, 3, 4]) m = splitOff(m, t, "row");
    const last = paneIdOf(m, 4);
    expect(placeBeside(m, 5, last, "top")).toBe(m);
    expect(panesOf(placeBeside(m, 2, last, "top").root)).toHaveLength(4);
  });

  it("reads the edges, the nearest one in a corner, and halves what it takes", () => {
    const r = { x: 100, y: 100, w: 400, h: 200 };
    expect([sideAt(r, 110, 200), sideAt(r, 490, 200), sideAt(r, 300, 105), sideAt(r, 300, 290), sideAt(r, 300, 200)])
      .toEqual(["left", "right", "top", "bottom", null]);
    expect(sideAt(r, 180, 105)).toBe("top");
    expect(halfOf(r, "right")).toEqual({ x: 300, y: 100, w: 200, h: 200 });
    expect(halfOf(r, "bottom")).toEqual({ x: 100, y: 200, w: 400, h: 100 });
    expect(halfOf(r, null)).toEqual(r);
  });
});

describe("useTerminalLayout — drop", () => {
  const room = { w: 1000, h: 600 };
  async function open(n: number) {
    __resetForTests();
    __resetLayoutForTests();
    const s = useTerminalSessions();
    const ids: number[] = [];
    for (let i = 0; i < n; i++) ids.push((await s.openTab("/r", "/r", () => {})).id);
    return { s, ids, l: useTerminalLayout(), order: () => s.tabsFor("/r").map((t) => ids.indexOf(t.id) + 1) };
  }

  it("puts tabs in order without panes, and makes the dropped one active", async () => {
    const { s, ids, l, order } = await open(3);
    const list = s.tabsFor("/r");
    l.drop("/r", ids[2], { pane: null, before: ids[0] }, room);
    expect(order()).toEqual([3, 1, 2]);
    expect(s.activeTabId("/r")).toBe(ids[2]);
    l.drop("/r", ids[2], { pane: null, before: null }, room);
    expect(order()).toEqual([1, 2, 3]);
    // The very same list: an open in progress looks for its tab in it.
    expect(s.tabsFor("/r")).toBe(list);
  });

  it("no watcher ever sees the list without the tab being moved", async () => {
    const { s, ids } = await open(3);
    const lengths: number[] = [];
    const off = watch(() => s.tabsFor("/r").map((t) => t.id).join(), (v) => lengths.push(new Set(v.split(",")).size), { flush: "sync" });
    s.moveTab("/r", ids[0], null);
    off();
    expect(lengths).toEqual([3]);
  });

  it("into another pane at the place asked, or last; the panes follow the task's order", async () => {
    const { ids, l } = await open(4);
    l.split("/r", ids[2], "row");
    const panes = () => panesOf(l.layoutOf("/r")!.root);
    const seen = () => panes().map((p) => p.tabs.map((t) => ids.indexOf(t) + 1));
    expect(seen()).toEqual([[1, 2, 4], [3]]);
    l.drop("/r", ids[0], { pane: panes()[1].id, before: ids[2] }, room);
    expect(seen()).toEqual([[2, 4], [1, 3]]);
    l.drop("/r", ids[1], { pane: panes()[1].id, before: null }, room);
    expect(seen()).toEqual([[4], [1, 3, 2]]);
    l.drop("/r", ids[1], { pane: panes()[1].id, before: ids[0] }, room);
    expect(seen()).toEqual([[4], [2, 1, 3]]);
  });

  it("refuses a pane the room cannot hold, and a tab that closed meanwhile", async () => {
    const { s, ids, l } = await open(2);
    expect(l.canDropBeside("/r", ids[0], { pane: null, side: "right" }, room)).toBe(true);
    expect(l.canDropBeside("/r", ids[0], { pane: null, side: "right" }, { w: 500, h: 600 })).toBe(false);
    l.drop("/r", ids[0], { pane: null, side: "right" }, { w: 500, h: 600 });
    expect(l.layoutOf("/r")).toBeNull();
    l.drop("/r", 999, { pane: null, side: "right" }, room);
    expect(s.activeTabId("/r")).not.toBe(999);
  });
});
