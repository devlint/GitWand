// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { createApp, defineComponent, h, type App } from "vue";
import { adjacentTask, resolveTaskShortcut, useWorkspaceKeymap } from "../useWorkspaceKeymap";
import type { Task, TaskGroup } from "../useTasks";
import { IS_MAC } from "../../utils/vt/DomTerminal";
import { useTerminalSessions } from "../../composables/useTerminalSessions";

const task = (path: string) => ({ path }) as unknown as Task;
const groups: TaskGroup[] = [
  { repoPath: "/r1", name: "r1", tasks: [task("a"), task("b")] },
  { repoPath: "/r2", name: "r2", tasks: [task("c")] },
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

describe("adjacentTask", () => {
  it("walks the flattened order and wraps", () => {
    expect(adjacentTask(groups, "b", "next")).toBe("c");
    expect(adjacentTask(groups, "c", "next")).toBe("a");
    expect(adjacentTask(groups, "a", "prev")).toBe("c");
  });
  it("starts at the ends when nothing is selected", () => {
    expect(adjacentTask(groups, null, "next")).toBe("a");
    expect(adjacentTask(groups, null, "prev")).toBe("c");
  });
  it("treats an unknown selection like no selection", () => {
    expect(adjacentTask(groups, "zzz", "next")).toBe("a");
    expect(adjacentTask(groups, "zzz", "prev")).toBe("c");
  });
  it("is null without tasks", () => {
    expect(adjacentTask([], null, "next")).toBeNull();
  });
});

describe("useWorkspaceKeymap", () => {
  let app: App | null = null;
  let host: HTMLElement | null = null;
  const handlers = { task: vi.fn(), terminal: vi.fn() };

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
});
