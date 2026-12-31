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
