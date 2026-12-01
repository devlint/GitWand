import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
}));

import {
  resolveTerminalShortcut,
  dispatchTerminalShortcut,
  useTerminalSessions,
  simulateChunkForTab,
  __resetForTests,
} from "../useTerminalSessions";

function key(k: string, opts: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return { key: k, metaKey: true, ctrlKey: false, shiftKey: false, ...opts } as KeyboardEvent;
}

describe("resolveTerminalShortcut", () => {
  it("ne fait rien si le terminal n'a pas le focus", () => {
    expect(resolveTerminalShortcut(key("t"), false)).toBeNull();
  });
  it("Cmd+T => new quand focus terminal", () => {
    expect(resolveTerminalShortcut(key("t"), true)).toBe("new");
  });
  it("Cmd+W => close quand focus terminal", () => {
    expect(resolveTerminalShortcut(key("w"), true)).toBe("close");
  });
  it("Cmd+3 => switch index 2 quand focus terminal", () => {
    expect(resolveTerminalShortcut(key("3"), true)).toEqual({ switch: 2 });
  });
  it("ignore les touches non gérées", () => {
    expect(resolveTerminalShortcut(key("q"), true)).toBeNull();
  });
});

describe("dispatchTerminalShortcut", () => {
  beforeEach(() => {
    __resetForTests();
  });

  it("close ferme l'onglet actif du scope", async () => {
    const s = useTerminalSessions();
    const a = await s.openTab("/wt/a", "/wt/a", () => {});
    dispatchTerminalShortcut("close", "/wt/a", () => {});
    await vi.waitFor(() => expect(s.tabsFor("/wt/a").find((t) => t.id === a.id)).toBeUndefined());
  });
  it("switch active l'onglet n et le marque lu ; hors bornes ne fait rien", async () => {
    const s = useTerminalSessions();
    const a = await s.openTab("/wt/a", "/wt/a", () => {});
    const b = await s.openTab("/wt/a", "/wt/a", () => {});
    simulateChunkForTab("/wt/a", a.id);
    expect(a.hasUnread).toBe(true);
    dispatchTerminalShortcut({ switch: 0 }, "/wt/a", () => {});
    expect(s.activeTabId("/wt/a")).toBe(a.id);
    expect(a.hasUnread).toBe(false);
    dispatchTerminalShortcut({ switch: 8 }, "/wt/a", () => {});
    expect(s.activeTabId("/wt/a")).toBe(a.id);
    expect(b.alive).toBe(true);
  });
  it("new appelle openNew, y compris sans scope", () => {
    const open = vi.fn();
    dispatchTerminalShortcut("new", null, open);
    expect(open).toHaveBeenCalledOnce();
  });
  it("close et switch sans scope ne font rien", async () => {
    const s = useTerminalSessions();
    const a = await s.openTab("/wt/a", "/wt/a", () => {});
    const b = await s.openTab("/wt/a", "/wt/a", () => {});
    expect(s.activeTabId("/wt/a")).toBe(b.id);
    const open = vi.fn();
    expect(() => dispatchTerminalShortcut("close", null, open)).not.toThrow();
    expect(() => dispatchTerminalShortcut({ switch: 0 }, null, open)).not.toThrow();
    await Promise.resolve();
    expect(open).not.toHaveBeenCalled();
    expect(s.tabsFor("/wt/a")).toHaveLength(2);
    expect(s.activeTabId("/wt/a")).toBe(b.id);
    expect(a.alive).toBe(true);
  });
});
