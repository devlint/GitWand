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
 *
 * The last blocks mount `TerminalSurface` directly, two at once, the way the
 * workspace shell keeps one per task with only the selected one shown.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, ref, type App } from "vue";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
  worktreeRunHook: vi.fn(async () => 7),
  clipboardReadText: vi.fn(async () => ""),
  clipboardWriteText: vi.fn(async () => true),
  openExternalUrl: vi.fn(async () => {}),
  aiApiKeyHint: vi.fn(async () => null),
  aiApiKeySet: vi.fn(async () => {}),
}));

import en from "../../locales/en";
import TerminalPanel from "../TerminalPanel.vue";
import TerminalSurface from "../terminal/TerminalSurface.vue";
import { vTooltip } from "../../directives/tooltip";
import { useTerminalSessions, simulateChunkForTab, __resetForTests } from "../../composables/useTerminalSessions";
import { routeOutput, openSession, __resetOutputForTests } from "../../composables/terminalOutput";
import { useSettings } from "../../composables/useSettings";
import { onStatusChange, type StatusChange } from "../../composables/useAgentStatus";
import { terminalAttach, terminalClose, terminalOpen, terminalResize, terminalWrite } from "../../utils/backend";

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

function mountPanel(props: Record<string, unknown> = {}) {
  const events: Array<[string, ...unknown[]]> = [];
  const on = (name: string) => (...args: unknown[]) => {
    events.push([name, ...args]);
  };
  const Wrapper = defineComponent({
    setup: () => () =>
      h(TerminalPanel, {
        repoPath: REPO,
        ...props,
        onClose: on("close"),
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

  it("replayed output answers nothing; its title and OSC 7501 changes are flagged as replayed", async () => {
    const changes: StatusChange[] = [];
    const off = onStatusChange((c) => changes.push(c));
    try {
      mountPanel();
      const tab = await openSession(REPO, REPO, "claude");
      await settle();
      routeOutput(tab.id, "\x1b[c\x1b]0;⠂ Working on it\x07\x1b]7501;state=blocked:app=codex\x07", true);
      expect(terminalWrite).not.toHaveBeenCalled();
      expect(tab.status).toBe("blocked");
      expect(changes.map((c) => [c.source, c.replay])).toEqual([["title", true], ["osc", true]]);
      await settle();
      expect(terminalWrite).not.toHaveBeenCalled();
      routeOutput(tab.id, "\x1b[c");
      await settle();
      expect(vi.mocked(terminalWrite).mock.calls.map((c) => c[1])).toEqual(["\x1b[?62;22c"]);
    } finally {
      off();
    }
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

  it("the + menu lists Shell, Claude Code, Codex, OpenCode, Antigravity, Vibe", async () => {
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
      en.terminal.menuVibe,
    ]);
    // The menu opens the session itself, in the panel's repo; a failed spawn
    // goes up as launch-error.
    items[0].click();
    await settle();
    container.querySelector<HTMLElement>(".tp__new")!.click();
    await settle();
    container.querySelectorAll<HTMLElement>(".tp__menu-item")[1].click();
    await settle();
    expect(useTerminalSessions().tabsFor(REPO).map((t) => t.type)).toEqual(["shell", "claude"]);
    expect(vi.mocked(terminalOpen).mock.calls.map((c) => [c[0], c[1].agent])).toEqual([
      [REPO, undefined],
      [REPO, "claude"],
    ]);
    const err = new Error("spawn failed");
    vi.mocked(terminalOpen).mockRejectedValueOnce(err);
    container.querySelector<HTMLElement>(".tp__new")!.click();
    await settle();
    container.querySelectorAll<HTMLElement>(".tp__menu-item")[2].click();
    await settle();
    expect(events).toEqual([["launch-error", "codex", err]]);
  });

  it("of a folder that may no longer be used: what runs can be seen and stopped, nothing new started", async () => {
    mountPanel({ noNew: true });
    await openSession(REPO, REPO);
    await settle();
    expect(container.querySelector(".tp__new, .tp__menu")).toBeNull();
    routeOutput(useTerminalSessions().tabsFor(REPO)[0].id, "still here");
    paint();
    expect(hosts()[0].textContent).toContain("still here");
    tabButtons()[0].querySelector<HTMLElement>(".tp__close")!.click();
    await settle();
    expect(tabButtons()).toHaveLength(0);
    expect(terminalClose).toHaveBeenCalledTimes(1);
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

describe("TerminalSurface — first-output resize kick", () => {
  it("is not spent while the host has no size", async () => {
    const width = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(0);
    const tab = await openSession(REPO, REPO);
    routeOutput(tab.id, "boot");
    mountPanel();
    await settle();
    // Flushed at mount on an unsized host: no kick (it would send a stale size).
    expect(vi.mocked(terminalResize)).not.toHaveBeenCalled();
    width.mockReturnValue(320);
    routeOutput(tab.id, "more");
    // 40×3 cells: the kick shrinks by one row first.
    expect(vi.mocked(terminalResize)).toHaveBeenCalledWith(42, 40, 2);
  });
});

describe("TerminalSurface — a restored session's replay", () => {
  it("is laid out at the session's size when the host has no size to fit", async () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(0);
    // 100 columns of output: an 80-column emulator would wrap it.
    vi.mocked(terminalAttach).mockImplementationOnce(async (_id, opts) => opts.onReplay?.("x".repeat(100)));
    const sessions = useTerminalSessions();
    await sessions.attachSession(
      REPO,
      { id: 9, cwd: REPO, kind: "shell", alive: true, exitCode: null, cols: 120, rows: 30 },
      { type: "shell" },
      (id, chunk, replay) => routeOutput(id, chunk, replay),
    );
    mountPanel();
    await settle();
    const rows = [...hosts()[0].querySelectorAll<HTMLElement>(".gw-vt-row")];
    expect(rows).toHaveLength(30);
    expect(rows[0].textContent!.trimEnd()).toBe("x".repeat(100));
  });
});

describe("TerminalSurface — two at once", () => {
  const A = "/wt/a";
  const B = "/wt/b";

  /** Two surfaces side by side, as the workspace shell keeps one per task. */
  function mountTwo(shownA = true, shownB = false) {
    const state = reactive({ shownA, shownB, mountedA: true, mountedB: true });
    const Wrapper = defineComponent({
      setup: () => () =>
        h("div", [
          h("div", { class: "slot-a" }, state.mountedA ? [h(TerminalSurface, { scope: A, cwd: A, shown: state.shownA })] : []),
          h("div", { class: "slot-b" }, state.mountedB ? [h(TerminalSurface, { scope: B, cwd: B, shown: state.shownB })] : []),
        ]),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    app = createApp(Wrapper);
    app.directive("tooltip", vTooltip);
    app.mount(container);
    const root = (cls: string) => container.querySelector<HTMLElement>(`.${cls} .tp-surface`)!;
    return { state, a: () => root("slot-a"), b: () => root("slot-b") };
  }

  it("a hidden surface does not touch terminalFocused", async () => {
    const { a, b } = mountTwo(true, false);
    await settle();
    const s = useTerminalSessions();
    b().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(s.terminalFocused.value).toBe(false);
    a().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(s.terminalFocused.value).toBe(true);
    b().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    b().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    expect(s.terminalFocused.value).toBe(true);
  });

  it("hiding the focused surface clears terminalFocused", async () => {
    const { state, a } = mountTwo(true, false);
    await settle();
    const s = useTerminalSessions();
    a().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(s.terminalFocused.value).toBe(true);
    state.shownA = false;
    await settle();
    expect(s.terminalFocused.value).toBe(false);
  });

  it("unmounting the focused surface releases terminalFocused", async () => {
    const { state, a } = mountTwo(true, false);
    await settle();
    const s = useTerminalSessions();
    a().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    state.mountedA = false;
    await settle();
    expect(s.terminalFocused.value).toBe(false);
  });

  it("unmounting a surface without focus leaves terminalFocused to the one holding it", async () => {
    const { state, a, b } = mountTwo(true, true);
    await settle();
    const s = useTerminalSessions();
    b().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    b().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    a().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    state.mountedB = false;
    await settle();
    expect(s.terminalFocused.value).toBe(true);
  });

  it("showing a surface refits its terminals to the PTY", async () => {
    const { state } = mountTwo(true, false);
    const tab = await openSession(B, B);
    await settle();
    vi.mocked(terminalResize).mockClear();
    // Laid out once shown: 40×3 cells.
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(320);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(48);
    state.shownB = true;
    await settle();
    expect(tab.sessionId).toBe(42);
    expect(vi.mocked(terminalResize)).toHaveBeenCalledWith(42, 40, 3);
  });

  it("a font-size change does not resize the PTY of a hidden surface", async () => {
    mountTwo(true, false);
    await openSession(B, B);
    await settle();
    vi.mocked(terminalResize).mockClear();
    const { settings } = useSettings();
    const before = settings.value.terminalFontSize;
    try {
      settings.value.terminalFontSize = (before ?? 13) + 1;
      await settle();
      expect(vi.mocked(terminalResize)).not.toHaveBeenCalled();
    } finally {
      settings.value.terminalFontSize = before;
      await settle();
    }
  });

  it("search opens in the surface that asked for it", async () => {
    const { a, b } = mountTwo(true, true);
    await openSession(A, A);
    await openSession(B, B);
    await settle();
    b().dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    const input = b().querySelector<HTMLInputElement>(".tp__search-input");
    expect(input).not.toBeNull();
    expect(a().querySelector(".tp__search-input")).toBeNull();
    expect(document.activeElement).toBe(input);
    // With both bars open, each surface still focuses its own input.
    a().dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement).toBe(a().querySelector(".tp__search-input"));
    b().dispatchEvent(new KeyboardEvent("keydown", { key: "f", ctrlKey: true, bubbles: true, cancelable: true }));
    await settle();
    expect(document.activeElement).toBe(input);
  });

  it("output for a tab of a hidden surface is still written to its terminal", async () => {
    const { b } = mountTwo(true, false);
    const tab = await openSession(B, B);
    await settle();
    routeOutput(tab.id, "unseen");
    paint();
    expect(b().querySelector(".tp__host")!.textContent).toContain("unseen");
  });
});

describe("TerminalSurface — input reaches the session in the order typed", () => {
  /** Types `text` into the tab's terminal, one character per input event. */
  function type(host: HTMLElement, text: string) {
    const input = host.querySelector<HTMLTextAreaElement>(".gw-vt-input")!;
    for (const ch of text) {
      input.value = ch;
      input.dispatchEvent(new Event("input"));
    }
  }
  const writes = () => vi.mocked(terminalWrite).mock.calls.map((c) => c[1]);
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await settle();
  };

  it("keys typed while the tab opens are sent as one write, before anything typed after", async () => {
    let open!: (id: number) => void;
    vi.mocked(terminalOpen).mockImplementationOnce(() => new Promise<number>((r) => (open = r)));
    mountPanel();
    const opening = openSession(REPO, REPO);
    await settle();
    type(hosts()[0], "echo second-tab");
    expect(terminalWrite).not.toHaveBeenCalled();
    open(42);
    // The session is up; a key typed before the surface has flushed its buffer.
    await Promise.resolve();
    await Promise.resolve();
    type(hosts()[0], "!");
    await opening;
    await flush();
    expect(writes().join("")).toBe("echo second-tab!");
    expect(writes()[0].startsWith("echo second-tab")).toBe(true);
    expect(vi.mocked(terminalWrite).mock.calls.every((c) => c[0] === 42)).toBe(true);
    type(hosts()[0], "x");
    await flush();
    expect(writes().join("")).toBe("echo second-tab!x");
  });

  it("on a running session, a write waits for the one before it", async () => {
    mountPanel();
    await openSession(REPO, REPO);
    await settle();
    let first!: () => void;
    vi.mocked(terminalWrite).mockImplementationOnce(() => new Promise<void>((r) => (first = r)));
    type(hosts()[0], "ab");
    await flush();
    expect(writes()).toEqual(["a"]);
    first();
    await flush();
    expect(writes()).toEqual(["a", "b"]);
  });
});

describe("TerminalPanel — the classic panel does not move the keyboard focus", () => {
  async function twoTabs() {
    mountPanel();
    await openSession(REPO, REPO);
    await openSession(REPO, REPO);
    await settle();
    const inputs = () => [...container.querySelectorAll<HTMLElement>(".gw-vt-input")];
    inputs()[1].focus();
    return { s: useTerminalSessions(), inputs };
  }

  it("a change of active tab leaves the focus where it was", async () => {
    const { s, inputs } = await twoTabs();
    s.setActive(REPO, s.tabsFor(REPO)[0].id);
    await settle();
    expect(document.activeElement).toBe(inputs()[1]);
  });

  it("closing the active tab does not focus the one that becomes active", async () => {
    const { s, inputs } = await twoTabs();
    await s.closeTab(REPO, s.tabsFor(REPO)[1].id);
    await settle();
    expect(s.tabsFor(REPO)).toHaveLength(1);
    expect(document.activeElement).not.toBe(inputs()[0]);
  });

  it("closing the search bar does not focus the terminal", async () => {
    await twoTabs();
    container.querySelector<HTMLElement>(".tp__search-fab")!.click();
    await settle();
    const field = container.querySelector<HTMLInputElement>(".tp__search-input")!;
    field.focus();
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    expect(container.querySelector(".tp__search-input")).toBeNull();
    expect(document.activeElement?.classList.contains("gw-vt-input")).toBe(false);
  });
});

describe("TerminalSurface — pasteText never submits", () => {
  function mountSurface() {
    const surface = ref<InstanceType<typeof TerminalSurface> | null>(null);
    const Wrapper = defineComponent({
      setup: () => () => h(TerminalSurface, { ref: surface, scope: REPO, cwd: REPO, shown: true }),
    });
    container = document.createElement("div");
    document.body.appendChild(container);
    app = createApp(Wrapper);
    app.directive("tooltip", vTooltip);
    app.mount(container);
    return surface;
  }
  const flush = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve();
    await settle();
  };

  it("refuses without bracketed paste, pastes bracketed once the app turns it on", async () => {
    const surface = mountSurface();
    const tab = await openSession(REPO, REPO);
    await settle();
    expect(await surface.value!.pasteText(tab.id, "fix a\nfix b")).toBe(false);
    await flush();
    expect(terminalWrite).not.toHaveBeenCalled();
    routeOutput(tab.id, "\x1b[?2004h");
    paint();
    expect(await surface.value!.pasteText(tab.id, "fix a\nfix b")).toBe(true);
    await flush();
    expect(vi.mocked(terminalWrite).mock.calls.map((c) => c[1]).join("")).toBe("\x1b[200~fix a\rfix b\x1b[201~");
  });
});
