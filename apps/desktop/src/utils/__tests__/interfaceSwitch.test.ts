// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const order: string[] = [];
const disposeAll = vi.fn(async () => {
  order.push("disposeAll");
});

const unclaimed: { value: Array<{ id: number }> } = { value: [] };
const setUnclaimed = vi.fn((list: Array<{ id: number }>) => {
  unclaimed.value = [...list];
});
vi.mock("../../composables/useTerminalSessions", () => ({
  useTerminalSessions: () => ({ disposeAll, unclaimed, setUnclaimed }),
}));
const terminalClose = vi.fn(async (id: number) => {
  order.push(`close ${id}`);
});
vi.mock("../backend", () => ({ terminalClose: (id: number) => terminalClose(id) }));

import { storedInterface } from "../interfaceSwitch";
import { BEFORE_SWITCH_TIMEOUT_MS, onBeforeInterfaceSwitch, switchInterface } from "../interfaceSwitchAction";

describe("storedInterface", () => {
  afterEach(() => localStorage.clear());

  it.each([
    [null, "classic"],
    ["{not json", "classic"],
    [JSON.stringify({}), "classic"],
    [JSON.stringify({ workspacePreview: false }), "classic"],
    [JSON.stringify({ workspacePreview: "true" }), "classic"],
    [JSON.stringify({ workspacePreview: 1 }), "classic"],
    [JSON.stringify({ workspacePreview: true }), "workspace"],
  ])("stored %s → %s", (raw, expected) => {
    raw === null ? localStorage.removeItem("gitwand-settings") : localStorage.setItem("gitwand-settings", raw);
    expect(storedInterface()).toBe(expected);
  });

  it("is classic when reading the storage throws", () => {
    const spy = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    try {
      expect(storedInterface()).toBe("classic");
    } finally {
      spy.mockRestore();
    }
  });
});

describe("switchInterface", () => {
  const reload = vi.fn(() => {
    order.push("reload");
  });
  const realLocation = window.location;

  beforeEach(() => {
    order.length = 0;
    disposeAll.mockClear();
    reload.mockClear();
    Object.defineProperty(window, "location", { configurable: true, value: { ...realLocation, reload } });
  });

  afterEach(() => {
    Object.defineProperty(window, "location", { configurable: true, value: realLocation });
    localStorage.clear();
  });

  it("switchInterface saves, disposes every session, then reloads — in that order", async () => {
    await switchInterface(true, "settings");
    expect(JSON.parse(localStorage.getItem("gitwand-settings")!).workspacePreview).toBe(true);
    expect(order).toEqual(["disposeAll", "reload"]);
  });

  it("keeps the other settings when it saves", async () => {
    localStorage.setItem("gitwand-settings", JSON.stringify({ workspacePreview: true, fontSize: 17 }));
    await switchInterface(false, "settings");
    const stored = JSON.parse(localStorage.getItem("gitwand-settings")!);
    expect(stored.workspacePreview).toBe(false);
    expect(stored.fontSize).toBe(17);
  });

  it("runs the registered pre-switch work first, for every caller", async () => {
    const off = onBeforeInterfaceSwitch(async () => void order.push("release locks"));
    await switchInterface(false, "settings");
    expect(order).toEqual(["release locks", "disposeAll", "reload"]);
    off();
    order.length = 0;
    await switchInterface(false, "settings");
    expect(order).toEqual(["disposeAll", "reload"]);
  });

  it("a pre-switch hook that fails or hangs does not stop the switch", async () => {
    vi.useFakeTimers();
    try {
      const offs = [
        onBeforeInterfaceSwitch(async () => {
          throw new Error("ipc down");
        }),
        onBeforeInterfaceSwitch(() => new Promise<void>(() => {})),
      ];
      const switching = switchInterface(true, "settings");
      await vi.advanceTimersByTimeAsync(BEFORE_SWITCH_TIMEOUT_MS);
      await switching;
      expect(order).toEqual(["disposeAll", "reload"]);
      offs.forEach((off) => off());
    } finally {
      vi.useRealTimers();
    }
  });

  it("also closes the sessions no tab claimed, then empties their list", async () => {
    unclaimed.value = [{ id: 3 }, { id: 4 }];
    terminalClose.mockImplementationOnce(async (id: number) => {
      order.push(`close ${id}`);
      throw new Error("gone");
    });
    await switchInterface(true, "settings");
    expect(order).toEqual(["disposeAll", "close 3", "close 4", "reload"]);
    expect(unclaimed.value).toEqual([]);
  });

  it("switchInterface reloads even when disposal fails", async () => {
    disposeAll.mockImplementationOnce(async () => {
      order.push("disposeAll");
      throw new Error("pty gone");
    });
    await switchInterface(true, "settings");
    expect(order).toEqual(["disposeAll", "reload"]);
  });
});
