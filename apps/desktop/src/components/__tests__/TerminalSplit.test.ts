// @vitest-environment jsdom
/** TerminalSurface split into panes: what is drawn, where the keyboard goes, what is asked of the store. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, defineComponent, h, nextTick, ref, type App } from "vue";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
  clipboardReadText: vi.fn(async () => ""),
  clipboardWriteText: vi.fn(async () => true),
  openExternalUrl: vi.fn(async () => {}),
  aiApiKeyHint: vi.fn(async () => null),
  aiApiKeySet: vi.fn(async () => {}),
}));

import TerminalSurface from "../terminal/TerminalSurface.vue";
import { vTooltip } from "../../directives/tooltip";
import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { __resetLayoutForTests } from "../../composables/useTerminalLayout";
import { openSession, __resetOutputForTests } from "../../composables/terminalOutput";

const R = "/repo";
let app: App | null = null;
let container: HTMLElement;
let width = 1000;

beforeEach(() => {
  __resetForTests();
  __resetLayoutForTests();
  __resetOutputForTests();
  sessionStorage.clear();
  width = 1000;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => setTimeout(() => cb(0)));
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
});
afterEach(() => {
  app?.unmount();
  app = null;
  container?.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mount(splits = true) {
  const refused = vi.fn();
  const surface = ref<InstanceType<typeof TerminalSurface> | null>(null);
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(defineComponent({
    setup: () => () => h(TerminalSurface, { ref: surface, scope: R, cwd: R, keepFocus: true, splits, onSplitRefused: refused }),
  }));
  app.directive("tooltip", vTooltip);
  app.mount(container);
  useTerminalSessions().setShownScope(R);
  return { surface, refused, s: useTerminalSessions() };
}
const settle = async () => {
  for (let i = 0; i < 10; i++) await nextTick();
};
const hosts = () => [...container.querySelectorAll<HTMLElement>(".tp__host")];
const seen = () => hosts().map((el) => el.style.display !== "none");
const strips = () => [...container.querySelectorAll<HTMLElement>(".tp__tabs")];
const input = (i: number) => hosts()[i].querySelector<HTMLElement>(".gw-vt-input")!;

describe("TerminalSurface — panes", () => {
  it("a new shell beside the active terminal: both drawn, the same terminal elements, the new one typed to", async () => {
    const { surface, s } = mount();
    const a = await openSession(R, R);
    await settle();
    const before = input(0);
    await surface.value!.splitWithShell("row");
    await settle();
    expect(seen()).toEqual([true, true]);
    expect(strips()).toHaveLength(2);
    expect(input(0)).toBe(before);
    expect([hosts()[0].style.left, hosts()[1].style.left]).toEqual(["0px", "504px"]);
    expect(s.isVisible(R, a.id)).toBe(true);
    expect(document.activeElement).toBe(input(1));
  });

  it("the focus entering a pane makes its tab the active one", async () => {
    const { surface, s } = mount();
    const a = await openSession(R, R);
    await settle();
    await surface.value!.splitWithShell("col");
    await settle();
    expect(s.activeTabId(R)).not.toBe(a.id);
    input(0).focus();
    await settle();
    expect(s.activeTabId(R)).toBe(a.id);
    expect(seen()).toEqual([true, true]);
    expect(document.activeElement).toBe(input(0));
  });

  it("closing a pane's last tab gives its room back; unmounting takes back what was drawn", async () => {
    const { surface, s } = mount();
    const a = await openSession(R, R);
    await settle();
    await surface.value!.splitWithShell("row");
    await settle();
    await s.closeTab(R, s.activeTabId(R)!);
    await settle();
    expect(strips()).toHaveLength(1);
    expect(s.activeTabId(R)).toBe(a.id);

    await surface.value!.splitWithShell("row");
    await settle();
    expect(s.visibleTabs(R)).toHaveLength(2);
    app!.unmount();
    app = null;
    expect(s.visibleTabs(R)).toHaveLength(1);
  });

  it("refuses without room and opens nothing", async () => {
    width = 500;
    const { surface, refused, s } = mount();
    await openSession(R, R);
    await settle();
    await surface.value!.splitWithShell("row");
    expect(refused).toHaveBeenCalledTimes(1);
    expect(s.tabsFor(R)).toHaveLength(1);
  });

  it("the tab menu moves a tab into a new pane; the classic surface has none", async () => {
    const { s } = mount();
    await openSession(R, R);
    const b = await openSession(R, R);
    await settle();
    const right = () => container.querySelectorAll(".tp__tab")[1].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 }));
    right();
    await vi.waitFor(() => expect(document.querySelector(".tp-tab-menu")).not.toBeNull());
    document.querySelector<HTMLElement>(".tp-tab-menu button")!.click();
    await settle();
    expect(seen()).toEqual([true, true]);
    expect(s.activeTabId(R)).toBe(b.id);
    expect(document.querySelector(".tp-tab-menu")).toBeNull();

    app!.unmount();
    container.remove();
    mount(false);
    await settle();
    expect(seen()).toEqual([false, true]);
    right();
    await settle();
    expect(document.querySelector(".tp-tab-menu")).toBeNull();
  });
});

describe("TerminalSurface — a tab dragged", () => {
  const rect = (x: number, y: number, w: number, h: number) => ({ x, y, width: w, height: h, left: x, top: y, right: x + w, bottom: y + h, toJSON: () => ({}) }) as DOMRect;
  /** jsdom has no layout: one strip of 100 px tabs over a 1000 × 600 body, or the panes where their style puts them. */
  function layOut() {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      const strip = this.closest<HTMLElement>(".tp__tabs");
      const [x, y] = strip?.style.left ? [parseFloat(strip.style.left), 36 + parseFloat(strip.style.top)] : [0, 0];
      if (this === strip) return rect(x, y, strip.style.width ? parseFloat(strip.style.width) : 1000, 36);
      if (this.matches(".tp__tab")) return rect(x + 100 * [...strip!.querySelectorAll(".tp__tab")].indexOf(this), y, 100, 36);
      return this.matches(".tp__hosts") ? rect(0, 36, 1000, 600) : rect(0, 0, 0, 0);
    });
  }
  const tab = (i: number) => container.querySelectorAll<HTMLElement>(".tp__tab")[i];
  // jsdom has no PointerEvent.
  const fire = (el: EventTarget, type: string, x: number, y: number) =>
    el.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y }), { isPrimary: true, pointerId: 1 }));
  const zone = () => container.querySelector<HTMLElement>(".tp__drop");
  const titles = () => strips().map((s) => [...s.querySelectorAll<HTMLElement>(".tp__tab")].map((t) => Number(t.dataset.tab)));

  async function three(splits = true) {
    const m = mount(splits);
    layOut();
    const ids: number[] = [];
    for (let i = 0; i < 3; i++) ids.push((await openSession(R, R)).id);
    await settle();
    return { ...m, ids };
  }

  it("onto an edge of the terminal: the half it takes is shown, then the pane is made, the terminals untouched", async () => {
    const { s, ids } = await three();
    const before = input(0);
    fire(tab(0), "pointerdown", 50, 18);
    fire(window, "pointermove", 980, 300);
    await settle();
    expect(zone()!.style.left).toBe("500px");
    expect(tab(0).classList).toContain("tp__tab--dragged");
    fire(window, "pointerup", 980, 300);
    await settle();
    expect(zone()).toBeNull();
    expect(titles()).toEqual([[ids[1], ids[2]], [ids[0]]]);
    expect(s.activeTabId(R)).toBe(ids[0]);
    expect(input(0)).toBe(before);
    expect(document.activeElement).toBe(input(0));
  });

  it("along the strip: a bar shows the place, the tab goes there", async () => {
    const { ids } = await three();
    fire(tab(2), "pointerdown", 250, 18);
    fire(window, "pointermove", 20, 18);
    await settle();
    expect(tab(0).classList).toContain("tp__tab--drop-before");
    fire(window, "pointerup", 20, 18);
    await settle();
    expect(titles()).toEqual([[ids[2], ids[0], ids[1]]]);
    // Where it already is: nothing to show.
    fire(tab(0), "pointerdown", 50, 18);
    fire(window, "pointermove", 90, 18);
    await settle();
    expect(container.querySelector(".tp__tab--drop-before, .tp__tab--drop-after")).toBeNull();
    fire(window, "pointerup", 90, 18);
  });

  it("onto the middle of another pane: it joins it, and an emptied pane leaves", async () => {
    const { ids } = await three();
    fire(tab(0), "pointerdown", 50, 18);
    fire(window, "pointermove", 980, 300);
    fire(window, "pointerup", 980, 300);
    await settle();
    fire(tab(2), "pointerdown", 550, 50);
    fire(window, "pointermove", 250, 340);
    await settle();
    expect([zone()!.style.left, zone()!.style.width]).toEqual(["0px", "496px"]);
    fire(window, "pointerup", 250, 340);
    await settle();
    expect(titles()).toEqual([[ids[1], ids[2], ids[0]]]);
  });

  it("Escape, a click and a press on the cross move nothing; the release after Escape selects nothing", async () => {
    const { s, ids } = await three();
    fire(tab(0), "pointerdown", 50, 18);
    fire(window, "pointermove", 980, 300);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    fire(window, "pointerup", 980, 300);
    tab(0).click();
    await settle();
    expect(zone()).toBeNull();
    expect(s.activeTabId(R)).toBe(ids[2]);
    fire(tab(0), "pointerdown", 50, 18);
    fire(window, "pointermove", 52, 18);
    fire(window, "pointerup", 52, 18);
    tab(0).click();
    await settle();
    expect(s.activeTabId(R)).toBe(ids[0]);
    fire(tab(1).querySelector(".tp__close")!, "pointerdown", 190, 18);
    fire(window, "pointermove", 980, 300);
    await settle();
    expect(zone()).toBeNull();
    expect(titles()).toEqual([ids]);
  });

  it("the classic surface's tabs do not move", async () => {
    const { ids } = await three(false);
    fire(tab(0), "pointerdown", 50, 18);
    fire(window, "pointermove", 980, 300);
    fire(window, "pointerup", 980, 300);
    await settle();
    expect(titles()).toEqual([ids]);
  });
});
