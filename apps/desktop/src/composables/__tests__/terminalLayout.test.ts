import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42), terminalWrite: vi.fn(), terminalResize: vi.fn(),
  terminalClose: vi.fn(async () => {}), terminalAttach: vi.fn(async () => {}),
}));

import {
  fromSaved, measure, moveToPane, panesOf, reconcile, resolveSplitShortcut, roomToSplit, setRatio, singlePane, splitOff, toSaved,
  PANE_GAP, PANE_MIN_W, type Layout,
} from "../terminalLayout";
import { useTerminalLayout, __resetLayoutForTests, TERMINAL_LAYOUTS_KEY } from "../useTerminalLayout";
import { useTerminalSessions, __resetForTests } from "../useTerminalSessions";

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
