// @vitest-environment jsdom
/**
 * TerminalPanel.vue — the safety net for the TerminalSurface extraction (v4).
 *
 * Written and made to pass against the panel BEFORE the tab strip and the
 * terminals moved into `terminal/TerminalSurface.vue`, so a failure afterwards
 * means the refactor changed behaviour.
 *
 * Output is fed the way the app feeds it: `routeOutput(tabId, chunk)`, the
 * router a mounted terminal attaches to. The real `DomTerminal` renders here;
 * only the layout APIs jsdom lacks are stubbed (element sizes, animation
 * frames, ResizeObserver). `utils/backend` is mocked: no git behaviour is
 * under test, only the panel's own wiring.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  worktreeRunHook: vi.fn(async () => 7),
  clipboardReadText: vi.fn(async () => ""),
  clipboardWriteText: vi.fn(async () => {}),
  openExternalUrl: vi.fn(async () => {}),
  aiApiKeyHint: vi.fn(async () => null),
  aiApiKeySet: vi.fn(async () => {}),
}));

import en from "../../locales/en";
import TerminalPanel from "../TerminalPanel.vue";
import { vTooltip } from "../../directives/tooltip";
import { useTerminalSessions, simulateChunkForTab, __resetForTests } from "../../composables/useTerminalSessions";
import { routeOutput, openSession, __resetOutputForTests } from "../../composables/terminalOutput";
import { terminalClose } from "../../utils/backend";

const REPO = "/repo";

let frames: FrameRequestCallback[] = [];
/** Run the animation frames DomTerminal asked for (its paints). */
function paint() {
  const run = frames;
  frames = [];
  for (const f of run) f(0);
}

let app: App | null = null;
let container: HTMLElement;

beforeEach(() => {
  __resetForTests();
  __resetOutputForTests();
  vi.clearAllMocks();
  localStorage.clear();
  frames = [];
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  // jsdom has no layout: a 40×3 grid of 8×16 cells for every terminal.
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(320);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(48);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 8 * 64, height: 16, left: 0, top: 0, right: 8 * 64, bottom: 16, x: 0, y: 0, toJSON() {},
  } as DOMRect);
});

afterEach(() => {
  app?.unmount();
  app = null;
  container?.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function mountPanel() {
  const events: Array<[string, ...unknown[]]> = [];
  const on = (name: string) => (...args: unknown[]) => {
    events.push([name, ...args]);
  };
  const Wrapper = defineComponent({
    setup: () => () =>
      h(TerminalPanel, {
        repoPath: REPO,
        onClose: on("close"),
        onNew: on("new"),
        onNewAgent: on("new-agent"),
        onOpenSessions: on("open-sessions"),
        onNewAiTask: on("new-ai-task"),
        onLaunchError: on("launch-error"),
      }),
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  app = createApp(Wrapper);
  app.directive("tooltip", vTooltip);
  app.mount(container);
  return { events };
}

/** Let the panel's tab watcher mount the terminals, then paint them. */
async function settle() {
  for (let i = 0; i < 4; i++) await nextTick();
  paint();
}

const tabButtons = () => [...container.querySelectorAll<HTMLElement>(".tp__tab")];
const hosts = () => [...container.querySelectorAll<HTMLElement>(".tp__host")];

describe("TerminalPanel", () => {
  it("renders one tab button per session and marks the active one", async () => {
    mountPanel();
    await openSession(REPO, REPO);
    await openSession(REPO, REPO);
    await settle();
    const tabs = tabButtons();
    expect(tabs).toHaveLength(2);
    expect(tabs[1].classList.contains("tp__tab--active")).toBe(true);
    expect(tabs[0].classList.contains("tp__tab--active")).toBe(false);
  });

  it("shows output written to a tab in that tab's host", async () => {
    mountPanel();
    const tab = await openSession(REPO, REPO);
    await settle();
    routeOutput(tab.id, "hello");
    paint();
    expect(hosts()[0].textContent).toContain("hello");
  });

  it("keeps output written before the terminal mounted", async () => {
    const tab = await openSession(REPO, REPO);
    routeOutput(tab.id, "early");
    mountPanel();
    await nextTick();
    await nextTick();
    await settle();
    expect(hosts()[0].textContent).toContain("early");
  });

  it("clicking a tab activates it and clears its unread dot", async () => {
    mountPanel();
    const first = await openSession(REPO, REPO);
    await openSession(REPO, REPO);
    simulateChunkForTab(REPO, first.id);
    await settle();
    expect(tabButtons()[0].querySelector(".tp__unread")).not.toBeNull();
    tabButtons()[0].click();
    await settle();
    expect(useTerminalSessions().activeTabId(REPO)).toBe(first.id);
    expect(tabButtons()[0].classList.contains("tp__tab--active")).toBe(true);
    expect(container.querySelector(".tp__unread")).toBeNull();
  });

  it("the close control closes the session", async () => {
    mountPanel();
    await openSession(REPO, REPO);
    await settle();
    container.querySelector<HTMLElement>(".tp__close")!.click();
    await settle();
    expect(terminalClose).toHaveBeenCalledWith(42);
    expect(useTerminalSessions().tabsFor(REPO)).toHaveLength(0);
  });

  it("the + menu lists Shell, Claude Code, Codex, OpenCode, Antigravity", async () => {
    const { events } = mountPanel();
    container.querySelector<HTMLElement>(".tp__new")!.click();
    await settle();
    const menu = container.querySelector<HTMLElement>(".tp__menu")!;
    const items: HTMLElement[] = [];
    for (const el of menu.children) {
      if (el.classList.contains("gw-menu__separator")) break;
      if (el.classList.contains("tp__menu-item")) items.push(el as HTMLElement);
    }
    expect(items.map((el) => el.textContent?.trim())).toEqual([
      en.terminal.menuShell,
      en.terminal.menuClaude,
      en.terminal.menuCodex,
      en.terminal.menuOpenCode,
      en.terminal.menuAntigravity,
    ]);
    items[0].click();
    await settle();
    container.querySelector<HTMLElement>(".tp__new")!.click();
    await settle();
    container.querySelectorAll<HTMLElement>(".tp__menu-item")[1].click();
    await settle();
    expect(events).toEqual([["new"], ["new-agent", "claude"]]);
  });

  it("shows the empty hint when the scope has no tab", async () => {
    mountPanel();
    await settle();
    expect(container.querySelector(".tp__empty")?.textContent?.trim()).toBe(en.terminal.emptyHint);
    expect(tabButtons()).toHaveLength(0);
  });

  it("sets terminalFocused on focusin and clears it on focusout", async () => {
    mountPanel();
    await settle();
    const s = useTerminalSessions();
    const tabs = container.querySelector<HTMLElement>(".tp__tabs")!;
    tabs.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(s.terminalFocused.value).toBe(true);
    tabs.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(s.terminalFocused.value).toBe(false);
  });
});
