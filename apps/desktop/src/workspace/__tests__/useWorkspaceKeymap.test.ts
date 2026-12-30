// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createApp, defineComponent, h, type App } from "vue";
import { adjacentTask, CLOSE_TAB_DEDUPE_MS, createCloseTab, createReloadWindow, foreignTextFieldFocused, resolveHomeShortcut, resolveModeShortcut, resolveReloadShortcut, resolveTaskShortcut, useWorkspaceKeymap } from "../useWorkspaceKeymap";
import type { ConfirmOptions } from "../useConfirmDialog";
import { taskGroup, type Task, type TaskGroup } from "../useTasks";
import { IS_MAC } from "../../utils/vt/DomTerminal";
import { useTerminalSessions } from "../../composables/useTerminalSessions";

const task = (path: string) => ({ path }) as unknown as Task;
const groups: TaskGroup[] = [
  taskGroup("/r1", "r1", [task("a"), task("b")]),
  taskGroup("/r2", "r2", [task("c")]),
];

describe("resolveTaskShortcut", () => {
  it("maps Cmd+Alt+Arrow on macOS", () => {
    expect(resolveTaskShortcut({ key: "ArrowDown", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, true)).toBe("next");
    expect(resolveTaskShortcut({ key: "ArrowUp", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, true)).toBe("prev");
  });
  it("maps Ctrl+Shift+Arrow elsewhere", () => {
    expect(resolveTaskShortcut({ key: "ArrowDown", ctrlKey: true, shiftKey: true, altKey: false, metaKey: false }, false)).toBe("next");
  });
  it("ignores AltGr and the wrong platform chord", () => {
    expect(resolveTaskShortcut({ key: "ArrowDown", ctrlKey: true, altKey: true, shiftKey: false, metaKey: false }, false)).toBeNull();
    expect(resolveTaskShortcut({ key: "ArrowDown", metaKey: true, altKey: true, ctrlKey: false, shiftKey: false }, false)).toBeNull();
    expect(resolveTaskShortcut({ key: "ArrowDown", metaKey: true, altKey: false, ctrlKey: false, shiftKey: false }, true)).toBeNull();
  });
});

describe("resolveReloadShortcut", () => {
  const k = (o: object) => ({ code: "KeyR", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...o });
  it("is Cmd+Shift+R on macOS and Ctrl+Shift+R elsewhere, on the physical key", () => {
    expect(resolveReloadShortcut(k({ metaKey: true, shiftKey: true }), true)).toBe(true);
    expect(resolveReloadShortcut(k({ ctrlKey: true, shiftKey: true }), false)).toBe(true);
  });
  it("refuses Alt, a missing Shift, the other platform's modifier and another key", () => {
    expect(resolveReloadShortcut(k({ metaKey: true, shiftKey: true, altKey: true }), true)).toBe(false);
    expect(resolveReloadShortcut(k({ metaKey: true }), true)).toBe(false);
    expect(resolveReloadShortcut(k({ ctrlKey: true, shiftKey: true }), true)).toBe(false);
    expect(resolveReloadShortcut(k({ metaKey: true, shiftKey: true }), false)).toBe(false);
    expect(resolveReloadShortcut(k({ ctrlKey: true, shiftKey: true, code: "KeyT" }), false)).toBe(false);
  });
});

describe("createReloadWindow", () => {
  it("reloads with no confirm when nothing is unsaved", async () => {
    const confirm = vi.fn(async () => true);
    const reload = vi.fn();
    await createReloadWindow({ unsaved: () => "", confirm, reload })();
    expect(confirm).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledTimes(1);
  });
  it("asks when something is unsaved, and reloads only on yes", async () => {
    const reload = vi.fn();
    const confirm = vi.fn(async (_o: ConfirmOptions) => false);
    await createReloadWindow({ unsaved: () => "Two files.", confirm, reload })();
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][0]).toMatchObject({ message: "Two files.", danger: true });
    expect(reload).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    await createReloadWindow({ unsaved: () => "Two files.", confirm, reload })();
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe("resolveHomeShortcut", () => {
  const k = (over: Partial<Parameters<typeof resolveHomeShortcut>[0]> = {}) => ({
    code: "Digit0", metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over,
  });
  it("is Cmd+0 on macOS, terminal focused or not", () => {
    expect(resolveHomeShortcut(k({ metaKey: true }), true, false)).toBe(true);
    expect(resolveHomeShortcut(k({ metaKey: true }), true, true)).toBe(true);
  });
  it("is Ctrl+0 elsewhere, outside a terminal only", () => {
    expect(resolveHomeShortcut(k({ ctrlKey: true }), false, false)).toBe(true);
    expect(resolveHomeShortcut(k({ ctrlKey: true }), false, true)).toBe(false);
  });
  it("refuses Shift, Alt, AltGraph and the other platform's modifier", () => {
    for (const [mac, mod] of [[true, { metaKey: true }], [false, { ctrlKey: true }]] as const) {
      expect(resolveHomeShortcut(k({ ...mod, shiftKey: true }), mac, false)).toBe(false);
      expect(resolveHomeShortcut(k({ ...mod, altKey: true }), mac, false)).toBe(false);
      expect(resolveHomeShortcut({ ...k(mod), getModifierState: (m: string) => m === "AltGraph" }, mac, false)).toBe(false);
    }
    expect(resolveHomeShortcut(k({ ctrlKey: true, metaKey: true }), true, false)).toBe(false);
    expect(resolveHomeShortcut(k({ ctrlKey: true, metaKey: true }), false, false)).toBe(false);
    expect(resolveHomeShortcut(k({ ctrlKey: true }), true, false)).toBe(false);
  });
  it("is the physical 0 key only, whatever it types (AZERTY: à)", () => {
    expect(resolveHomeShortcut({ ...k({ metaKey: true }), key: "à" } as never, true, false)).toBe(true);
    expect(resolveHomeShortcut(k({ metaKey: true, code: "Digit1" }), true, false)).toBe(false);
    expect(resolveHomeShortcut(k(), true, false)).toBe(false);
  });
});

describe("resolveModeShortcut", () => {
  const k = (code: string, over: Partial<Parameters<typeof resolveModeShortcut>[0]> = {}) => ({
    code, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...over,
  });
  it("maps Ctrl+Cmd+1 / 2 on macOS", () => {
    expect(resolveModeShortcut(k("Digit1", { ctrlKey: true, metaKey: true }), true)).toBe("mode-session");
    expect(resolveModeShortcut(k("Digit2", { ctrlKey: true, metaKey: true }), true)).toBe("mode-files");
  });
  it("maps Ctrl+Shift+1 / 2 elsewhere", () => {
    expect(resolveModeShortcut(k("Digit1", { ctrlKey: true, shiftKey: true }), false)).toBe("mode-session");
    expect(resolveModeShortcut(k("Digit2", { ctrlKey: true, shiftKey: true }), false)).toBe("mode-files");
  });
  it("maps Digit3 to the integration mode, on both chords", () => {
    expect(resolveModeShortcut(k("Digit3", { ctrlKey: true, metaKey: true }), true)).toBe("mode-integration");
    expect(resolveModeShortcut(k("Digit3", { ctrlKey: true, shiftKey: true }), false)).toBe("mode-integration");
    expect(resolveModeShortcut({ ...k("Digit3", { ctrlKey: true, altKey: true }), key: "\"" } as never, false)).toBeNull();
    const altGr = { ...k("Digit3", { ctrlKey: true, shiftKey: true }), getModifierState: (m: string) => m === "AltGraph" };
    expect(resolveModeShortcut(altGr as never, false)).toBeNull();
  });
  it("is not AltGr elsewhere: Ctrl+Alt+digit types a character (~ on AZERTY) and is left alone", () => {
    expect(resolveModeShortcut({ ...k("Digit2", { ctrlKey: true, altKey: true }), key: "~" } as never, false)).toBeNull();
    expect(resolveModeShortcut({ ...k("Digit1", { ctrlKey: true, altKey: true }), key: "~" } as never, false)).toBeNull();
    expect(resolveModeShortcut(k("Digit2", { ctrlKey: true, shiftKey: true, altKey: true }), false)).toBeNull();
  });
  it("refuses a chord whose AltGraph modifier is on, even without altKey", () => {
    const e = { ...k("Digit2", { ctrlKey: true, shiftKey: true }), getModifierState: (m: string) => m === "AltGraph" };
    expect(resolveModeShortcut(e as never, false)).toBeNull();
    const plain = { ...k("Digit2", { ctrlKey: true, shiftKey: true }), getModifierState: () => false };
    expect(resolveModeShortcut(plain as never, false)).toBe("mode-files");
  });
  it("matches the physical key, whatever character Alt makes of it", () => {
    expect(resolveModeShortcut({ ...k("Digit2", { ctrlKey: true, metaKey: true }), key: "™" } as never, true)).toBe("mode-files");
  });
  it("leaves plain Cmd/Ctrl+1-9 (tab switch) and the other platform's chord alone", () => {
    for (let n = 1; n <= 9; n++) {
      expect(resolveModeShortcut(k(`Digit${n}`, { metaKey: true }), true)).toBeNull();
      expect(resolveModeShortcut(k(`Digit${n}`, { ctrlKey: true }), false)).toBeNull();
    }
    expect(resolveModeShortcut(k("Digit1", { ctrlKey: true, altKey: true }), true)).toBeNull();
    expect(resolveModeShortcut(k("Digit1", { ctrlKey: true, shiftKey: true }), true)).toBeNull();
    expect(resolveModeShortcut(k("Digit1", { ctrlKey: true, metaKey: true }), false)).toBeNull();
    expect(resolveModeShortcut(k("Digit3", { ctrlKey: true, shiftKey: true }), true)).toBeNull();
    expect(resolveModeShortcut(k("Digit3", { ctrlKey: true, metaKey: true }), false)).toBeNull();
    expect(resolveModeShortcut(k("Digit4", { ctrlKey: true, metaKey: true }), true)).toBeNull();
    expect(resolveModeShortcut(k("Digit4", { ctrlKey: true, shiftKey: true }), false)).toBeNull();
    expect(resolveModeShortcut(k("Digit1", { ctrlKey: true, metaKey: true, shiftKey: true }), true)).toBeNull();
  });
});

describe("adjacentTask", () => {
  const at = (repoPath: string, path: string) => ({ repoPath, path });
  it("walks the rows in sidebar order and wraps", () => {
    expect(adjacentTask(groups, at("/r1", "b"), "next")).toEqual(at("/r2", "c"));
    expect(adjacentTask(groups, at("/r2", "c"), "next")).toEqual(at("/r1", "a"));
    expect(adjacentTask(groups, at("/r1", "a"), "prev")).toEqual(at("/r2", "c"));
    expect(adjacentTask(groups, at("/r2", "c"), "prev")).toEqual(at("/r1", "b"));
  });
  it("starts at the ends when nothing is selected", () => {
    expect(adjacentTask(groups, null, "next")).toEqual(at("/r1", "a"));
    expect(adjacentTask(groups, null, "prev")).toEqual(at("/r2", "c"));
  });
  it("treats an unknown selection like no selection", () => {
    expect(adjacentTask(groups, at("/r1", "zzz"), "next")).toEqual(at("/r1", "a"));
    expect(adjacentTask(groups, at("/r1", "zzz"), "prev")).toEqual(at("/r2", "c"));
    // A known path under a repository that does not list it.
    expect(adjacentTask(groups, at("/r9", "a"), "next")).toEqual(at("/r1", "a"));
  });
  it("is null without tasks", () => {
    expect(adjacentTask([], null, "next")).toBeNull();
  });

  // A worktree two open repositories list has a row in each: every row is reached.
  const shared: TaskGroup[] = [
    taskGroup("/r1", "r1", [task("/r1"), task("F")]),
    taskGroup("/r2", "r2", [task("/r2"), task("F")]),
  ];
  const walk = (dir: "next" | "prev") => {
    const seen = [];
    let cur: { repoPath: string; path: string } | null = at("/r1", "/r1");
    for (let i = 0; i < 4; i++) {
      cur = adjacentTask(shared, cur, dir);
      seen.push(`${cur!.repoPath}:${cur!.path}`);
    }
    return seen;
  };
  it("next visits every row of groups that share a worktree, and wraps", () => {
    expect(walk("next")).toEqual(["/r1:F", "/r2:/r2", "/r2:F", "/r1:/r1"]);
  });
  it("prev walks the same rows backwards", () => {
    expect(walk("prev")).toEqual(["/r2:F", "/r2:/r2", "/r1:F", "/r1:/r1"]);
  });
});

describe("foreignTextFieldFocused", () => {
  afterEach(() => (document.body.innerHTML = ""));
  function focusIn(html: string, selector: string) {
    document.body.innerHTML = html;
    (document.querySelector(selector) as HTMLElement).focus();
  }
  it("is true for a text field outside the root, false inside it or on a non-field", () => {
    focusIn('<input class="out"><div class="fm"><input class="in"></div><button class="b"></button>', ".out");
    expect(foreignTextFieldFocused(".fm")).toBe(true);
    (document.querySelector(".in") as HTMLElement).focus();
    expect(foreignTextFieldFocused(".fm")).toBe(false);
    (document.querySelector(".b") as HTMLElement).focus();
    expect(foreignTextFieldFocused(".fm")).toBe(false);
  });
  it("with a scope, a field inside another root of the same class is foreign", () => {
    document.body.innerHTML =
      '<div class="fm" data-scope="/a"><input class="a"></div><div class="fm" data-scope="/b"><input class="b"></div>';
    (document.querySelector(".a") as HTMLElement).focus();
    expect(foreignTextFieldFocused(".fm", "/a")).toBe(false);
    expect(foreignTextFieldFocused(".fm", "/b")).toBe(true);
    expect(foreignTextFieldFocused(".fm")).toBe(false);
  });
  it("covers textarea, select and contenteditable", () => {
    focusIn("<textarea class='t'></textarea>", ".t");
    expect(foreignTextFieldFocused(".fm")).toBe(true);
    focusIn("<select class='t'><option>a</option></select>", ".t");
    expect(foreignTextFieldFocused(".fm")).toBe(true);
    document.body.innerHTML = "<div class='t' tabindex='0'></div>";
    const div = document.querySelector<HTMLElement>(".t")!;
    Object.defineProperty(div, "isContentEditable", { value: true });
    div.focus();
    expect(foreignTextFieldFocused(".fm")).toBe(true);
  });
});

describe("createCloseTab", () => {
  it("noteKey refreshes the dedupe window without closing: the menu echo of a held key's repeat is absorbed", () => {
    const close = vi.fn();
    let clock = 1000;
    const closeTab = createCloseTab(() => true, close, () => clock);
    closeTab.fromKey();
    clock += 400; // a repeat, long after the first press
    closeTab.noteKey();
    clock += 20; // the menu's echo of that repeat
    closeTab.fromMenu();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("closes only while a terminal has focus", () => {
    let focused = false;
    const close = vi.fn();
    let clock = 0;
    const closeTab = createCloseTab(() => focused, close, () => clock);
    closeTab.fromKey();
    closeTab.fromMenu();
    expect(close).not.toHaveBeenCalled();
    focused = true;
    clock = 1000;
    closeTab.fromKey();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("the menu's close does nothing while a dialog is open, in any mode; the key press still does what its host decides", () => {
    const close = vi.fn();
    const closeTab = createCloseTab(() => true, close, () => 0);
    const dlg = document.createElement("div");
    dlg.setAttribute("role", "alertdialog");
    document.body.appendChild(dlg);
    try {
      closeTab.fromMenu();
      expect(close).not.toHaveBeenCalled();
    } finally {
      dlg.remove();
    }
    closeTab.fromMenu();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("two key presses 50 ms apart close two tabs", () => {
    const close = vi.fn();
    let clock = 1000;
    const closeTab = createCloseTab(() => true, close, () => clock);
    closeTab.fromKey();
    clock += 50;
    closeTab.fromKey();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("the menu's close 20 ms after the key handler ran is the same press: one tab", () => {
    const close = vi.fn();
    let clock = 1000;
    const closeTab = createCloseTab(() => true, close, () => clock);
    closeTab.fromKey();
    clock += 20;
    closeTab.fromMenu();
    expect(close).toHaveBeenCalledTimes(1);
    // Absorbed once: a later menu click closes again.
    clock += 20;
    closeTab.fromMenu();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("the menu's close alone closes one tab, and one after the window closes another", () => {
    const close = vi.fn();
    let clock = 1000;
    const closeTab = createCloseTab(() => true, close, () => clock);
    closeTab.fromMenu();
    expect(close).toHaveBeenCalledTimes(1);
    closeTab.fromKey();
    clock += CLOSE_TAB_DEDUPE_MS;
    closeTab.fromMenu();
    expect(close).toHaveBeenCalledTimes(3);
  });
});

describe("useWorkspaceKeymap", () => {
  let app: App | null = null;
  let host: HTMLElement | null = null;
  const handlers = { task: vi.fn(), terminal: vi.fn(), mode: vi.fn(), home: vi.fn(), filesShown: vi.fn(() => false), closeFile: vi.fn(), noteClose: vi.fn(), reload: vi.fn(), palette: vi.fn(), newIssue: vi.fn(), busy: vi.fn(() => false) };

  function mount() {
    host = document.createElement("div");
    document.body.appendChild(host);
    const child = document.createElement("button");
    host.appendChild(child);
    app = createApp(
      defineComponent({
        setup() {
          useWorkspaceKeymap(handlers);
          return () => h("div");
        },
      }),
    );
    app.mount(document.createElement("div"));
    return child;
  }

  const isMac = IS_MAC;
  const taskKey = (): KeyboardEventInit =>
    isMac
      ? { key: "ArrowDown", metaKey: true, altKey: true, bubbles: true, cancelable: true }
      : { key: "ArrowDown", ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true };
  const termKey = (): KeyboardEventInit => ({ key: "t", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true });

  afterEach(() => {
    app?.unmount();
    app = null;
    host?.remove();
    document.querySelectorAll("[role=dialog]").forEach((n) => n.remove());
    useTerminalSessions().terminalFocused.value = false;
    handlers.task.mockReset();
    handlers.terminal.mockReset();
    handlers.mode.mockReset();
    handlers.closeFile.mockReset();
    handlers.filesShown.mockReset().mockReturnValue(false);
    handlers.reload.mockReset();
    handlers.palette.mockReset();
    handlers.newIssue.mockReset();
    handlers.busy.mockReset().mockReturnValue(false);
  });

  it("catches a task shortcut and stops it before the target's own listener", () => {
    const child = mount();
    const bubble = vi.fn();
    child.addEventListener("keydown", bubble);
    const ev = new KeyboardEvent("keydown", taskKey());
    child.dispatchEvent(ev);
    expect(handlers.task).toHaveBeenCalledWith("next");
    expect(ev.defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();
  });

  it("routes a terminal shortcut only while a terminal is focused", () => {
    const child = mount();
    const unfocused = new KeyboardEvent("keydown", termKey());
    child.dispatchEvent(unfocused);
    expect(handlers.terminal).not.toHaveBeenCalled();
    expect(unfocused.defaultPrevented).toBe(false);
    useTerminalSessions().terminalFocused.value = true;
    const ev = new KeyboardEvent("keydown", termKey());
    child.dispatchEvent(ev);
    expect(handlers.terminal).toHaveBeenCalledWith("new");
    expect(ev.defaultPrevented).toBe(true);
  });

  const modeKey = (digit: 1 | 2 | 3): KeyboardEventInit =>
    isMac
      ? { key: String(digit), code: `Digit${digit}`, ctrlKey: true, metaKey: true, bubbles: true, cancelable: true }
      : { key: String(digit), code: `Digit${digit}`, ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true };

  it("switches mode on the chord, before the terminal's own Cmd+digit", () => {
    const child = mount();
    useTerminalSessions().terminalFocused.value = true;
    const bubble = vi.fn();
    child.addEventListener("keydown", bubble);
    const ev = new KeyboardEvent("keydown", modeKey(2));
    child.dispatchEvent(ev);
    expect(handlers.mode).toHaveBeenCalledWith("files");
    expect(handlers.terminal).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();
    child.dispatchEvent(new KeyboardEvent("keydown", modeKey(1)));
    expect(handlers.mode).toHaveBeenLastCalledWith("session");
    const third = new KeyboardEvent("keydown", modeKey(3));
    child.dispatchEvent(third);
    expect(handlers.mode).toHaveBeenLastCalledWith("integration");
    expect(third.defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();
  });

  it("an AltGr digit (Ctrl+Alt+2 = ~ on AZERTY) is not swallowed on non-mac, and the chord matches only when it is a chord", () => {
    const child = mount();
    const altGr = new KeyboardEvent("keydown", { key: "~", code: "Digit2", ctrlKey: true, altKey: true, bubbles: true, cancelable: true });
    child.dispatchEvent(altGr);
    expect(handlers.mode).not.toHaveBeenCalled();
    expect(altGr.defaultPrevented).toBe(false);
    // Plain Ctrl+digit stays the terminal's / the tabs': nothing here, not prevented.
    const plain = new KeyboardEvent("keydown", { key: "2", code: "Digit2", ctrlKey: true, bubbles: true, cancelable: true });
    child.dispatchEvent(plain);
    expect(handlers.mode).not.toHaveBeenCalled();
    expect(plain.defaultPrevented).toBe(false);
  });

  it("the mode chord wins over the terminal when the key reads as Cmd/Ctrl+1 (AZERTY Ctrl+Shift+& reports key 1)", () => {
    const child = mount();
    useTerminalSessions().terminalFocused.value = true;
    child.dispatchEvent(new KeyboardEvent("keydown", { ...modeKey(1), key: "1" }));
    expect(handlers.mode).toHaveBeenCalledWith("session");
    expect(handlers.terminal).not.toHaveBeenCalled();
  });

  it("a held Cmd+W in Files mode closes one file tab, not every one; the key stays swallowed", () => {
    const child = mount();
    handlers.filesShown.mockReturnValue(true);
    const init = { key: "w", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true };
    child.dispatchEvent(new KeyboardEvent("keydown", init));
    const rep = new KeyboardEvent("keydown", { ...init, repeat: true });
    child.dispatchEvent(rep);
    child.dispatchEvent(new KeyboardEvent("keydown", { ...init, repeat: true }));
    expect(handlers.closeFile).toHaveBeenCalledTimes(1);
    expect(rep.defaultPrevented).toBe(true);
  });

  it("Cmd+W in Files mode goes to the file tab only, and stops before the target's listener", () => {
    const child = mount();
    handlers.filesShown.mockReturnValue(true);
    useTerminalSessions().terminalFocused.value = true; // a stale flag must not route to a terminal
    const bubble = vi.fn();
    child.addEventListener("keydown", bubble);
    const ev = new KeyboardEvent("keydown", { key: "w", metaKey: true, ctrlKey: true, bubbles: true, cancelable: true });
    child.dispatchEvent(ev);
    expect(handlers.closeFile).toHaveBeenCalledTimes(1);
    expect(handlers.terminal).not.toHaveBeenCalled();
    expect(ev.defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();
  });

  // Cmd/Ctrl+W never reaches the native menu (macOS: "Close Window", which
  // would end every session without asking).
  const closeKey = (mod: "metaKey" | "ctrlKey"): KeyboardEventInit => ({ key: "w", [mod]: true, bubbles: true, cancelable: true });

  it.each(["metaKey", "ctrlKey"] as const)("%s+W with no terminal focused is swallowed and closes nothing", (mod) => {
    const child = mount();
    const ev = new KeyboardEvent("keydown", closeKey(mod));
    child.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(handlers.terminal).not.toHaveBeenCalled();
  });

  it("Cmd/Ctrl+W with a terminal focused closes its tab", () => {
    const child = mount();
    useTerminalSessions().terminalFocused.value = true;
    const ev = new KeyboardEvent("keydown", closeKey("metaKey"));
    child.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(handlers.terminal).toHaveBeenCalledWith("close");
  });

  it("Cmd/Ctrl+W while a modal is open is swallowed and closes nothing", () => {
    const child = mount();
    useTerminalSessions().terminalFocused.value = true;
    const dlg = document.createElement("div");
    dlg.setAttribute("role", "dialog");
    document.body.appendChild(dlg);
    const ev = new KeyboardEvent("keydown", closeKey("metaKey"));
    child.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
    expect(handlers.terminal).not.toHaveBeenCalled();
  });

  it("does nothing while a modal is open", () => {
    const child = mount();
    useTerminalSessions().terminalFocused.value = true;
    const dlg = document.createElement("div");
    dlg.setAttribute("role", "dialog");
    document.body.appendChild(dlg);
    child.dispatchEvent(new KeyboardEvent("keydown", taskKey()));
    child.dispatchEvent(new KeyboardEvent("keydown", termKey()));
    expect(handlers.task).not.toHaveBeenCalled();
    expect(handlers.terminal).not.toHaveBeenCalled();
  });

  it("removes the listener on unmount", () => {
    const child = mount();
    app!.unmount();
    app = null;
    useTerminalSessions().terminalFocused.value = true;
    child.dispatchEvent(new KeyboardEvent("keydown", taskKey()));
    child.dispatchEvent(new KeyboardEvent("keydown", termKey()));
    expect(handlers.task).not.toHaveBeenCalled();
    expect(handlers.terminal).not.toHaveBeenCalled();
  });
  const paletteKey = (): KeyboardEventInit =>
    isMac ? { key: "k", metaKey: true, bubbles: true, cancelable: true } : { key: "k", ctrlKey: true, bubbles: true, cancelable: true };
  const issueKey = (): KeyboardEventInit =>
    isMac
      ? { key: "I", metaKey: true, shiftKey: true, bubbles: true, cancelable: true }
      : { key: "i", ctrlKey: true, altKey: true, bubbles: true, cancelable: true };

  it("opens the palette on Cmd/Ctrl+K and stops the key there", () => {
    const child = mount();
    const bubble = vi.fn();
    child.addEventListener("keydown", bubble);
    const ev = new KeyboardEvent("keydown", paletteKey());
    child.dispatchEvent(ev);
    expect(handlers.palette).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
    expect(bubble).not.toHaveBeenCalled();
  });

  it("leaves Ctrl+K to a focused terminal off macOS (Cmd+K on macOS still opens)", () => {
    const child = mount();
    useTerminalSessions().terminalFocused.value = true;
    child.dispatchEvent(new KeyboardEvent("keydown", paletteKey()));
    expect(handlers.palette).toHaveBeenCalledTimes(isMac ? 1 : 0);
  });

  it("opens a new issue on its chord, outside a terminal", () => {
    const child = mount();
    const ev = new KeyboardEvent("keydown", issueKey());
    child.dispatchEvent(ev);
    expect(handlers.newIssue).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
    useTerminalSessions().terminalFocused.value = true;
    child.dispatchEvent(new KeyboardEvent("keydown", issueKey()));
    expect(handlers.newIssue).toHaveBeenCalledTimes(isMac ? 2 : 1);
  });

  it("not over a dialog", () => {
    const child = mount();
    const dlg = document.createElement("div");
    dlg.setAttribute("role", "dialog");
    document.body.appendChild(dlg);
    child.dispatchEvent(new KeyboardEvent("keydown", paletteKey()));
    child.dispatchEvent(new KeyboardEvent("keydown", issueKey()));
    expect(handlers.palette).not.toHaveBeenCalled();
    expect(handlers.newIssue).not.toHaveBeenCalled();
  });

  it("not while a dialog is open whose lazy chunk has not rendered yet (busy)", () => {
    const child = mount();
    handlers.busy.mockReturnValue(true);
    child.dispatchEvent(new KeyboardEvent("keydown", paletteKey()));
    child.dispatchEvent(new KeyboardEvent("keydown", issueKey()));
    expect(handlers.palette).not.toHaveBeenCalled();
    expect(handlers.newIssue).not.toHaveBeenCalled();
    handlers.busy.mockReturnValue(false);
    child.dispatchEvent(new KeyboardEvent("keydown", paletteKey()));
    expect(handlers.palette).toHaveBeenCalledTimes(1);
  });
});
