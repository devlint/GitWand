// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const order: string[] = [];
const disposeAll = vi.fn(async () => {
  order.push("disposeAll");
});

vi.mock("../../composables/useTerminalSessions", () => ({
  useTerminalSessions: () => ({ disposeAll }),
}));

import { storedInterface } from "../interfaceSwitch";
import { switchInterface } from "../interfaceSwitchAction";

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
    await switchInterface(true);
    expect(JSON.parse(localStorage.getItem("gitwand-settings")!).workspacePreview).toBe(true);
    expect(order).toEqual(["disposeAll", "reload"]);
  });

  it("keeps the other settings when it saves", async () => {
    localStorage.setItem("gitwand-settings", JSON.stringify({ workspacePreview: true, fontSize: 17 }));
    await switchInterface(false);
    const stored = JSON.parse(localStorage.getItem("gitwand-settings")!);
    expect(stored.workspacePreview).toBe(false);
    expect(stored.fontSize).toBe(17);
  });

  it("switchInterface reloads even when disposal fails", async () => {
    disposeAll.mockImplementationOnce(async () => {
      order.push("disposeAll");
      throw new Error("pty gone");
    });
    await switchInterface(true);
    expect(order).toEqual(["disposeAll", "reload"]);
  });
});
