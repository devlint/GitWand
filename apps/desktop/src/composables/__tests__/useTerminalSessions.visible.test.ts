import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
}));

import { useTerminalSessions, simulateChunkForTab, __resetForTests } from "../useTerminalSessions";

const R = "/r";

/** Three tabs in one scope on screen; the last opened is active. */
async function three() {
  const s = useTerminalSessions();
  const exits: Array<(code: number | null) => void> = [];
  let session = 10;
  const open = () =>
    s.openTab(R, R, () => {}, {
      type: "claude",
      spawn: async (_o, onExit) => {
        exits.push(onExit);
        return session++;
      },
    });
  const tabs = [await open(), await open(), await open()];
  s.setShownScope(R);
  return { s, tabs, exits };
}

describe("useTerminalSessions — tabs on screen beside the active one", () => {
  beforeEach(() => {
    __resetForTests();
    vi.useFakeTimers();
  });
  afterEach(() => void vi.useRealTimers());

  it("only the active tab is visible until a surface draws more", async () => {
    const { s, tabs: [a, b, c] } = await three();
    expect(s.visibleTabs(R).map((t) => t.id)).toEqual([c.id]);
    s.setDrawn(R, [a.id]);
    expect(s.visibleTabs(R).map((t) => t.id)).toEqual([a.id, c.id]);
    expect(s.isVisible(R, b.id)).toBe(false);
    expect(s.activeTabId(R)).toBe(c.id);
    s.setDrawn(R, []);
    expect(s.isVisible(R, a.id)).toBe(false);
  });

  it("output to a drawn tab is read; to a hidden one, or with the scope off screen, unread", async () => {
    const { s, tabs: [a, b] } = await three();
    s.setDrawn(R, [a.id]);
    simulateChunkForTab(R, a.id);
    simulateChunkForTab(R, b.id);
    expect([a.hasUnread, b.hasUnread]).toEqual([false, true]);
    s.setShownScope("/other");
    simulateChunkForTab(R, a.id);
    expect(a.hasUnread).toBe(true);
    s.setShownScope(R);
    s.markVisibleRead(R);
    expect([a.hasUnread, b.hasUnread]).toEqual([false, true]);
  });

  it("a tab drawn on screen is read at once, not while its scope is hidden", async () => {
    const { s, tabs: [a] } = await three();
    simulateChunkForTab(R, a.id);
    s.setShownScope("/other");
    s.setDrawn(R, [a.id]);
    expect(a.hasUnread).toBe(true);
    s.setShownScope(R);
    s.setDrawn(R, [a.id]);
    expect(a.hasUnread).toBe(false);
  });

  it("a clean exit in a drawn tab stays while drawn, and closes once it no longer is", async () => {
    const { s, tabs: [a, b, c], exits } = await three();
    s.setDrawn(R, [a.id]);
    vi.advanceTimersByTime(5000);
    exits[0](0);
    vi.advanceTimersByTime(1500);
    s.setActive(R, c.id);
    expect(s.tabsFor(R)).toHaveLength(3);
    s.setDrawn(R, []);
    expect(s.tabsFor(R).map((t) => t.id)).toEqual([b.id, c.id]);
  });
});
