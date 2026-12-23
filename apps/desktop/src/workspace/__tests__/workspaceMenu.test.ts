// @vitest-environment jsdom
/**
 * The workspace's native menu (macOS, under Tauri). Its definition is pure
 * and tested as data; the installer is tested against a mocked
 * `@tauri-apps/api/menu` (no Tauri here).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, defineComponent, h as el, nextTick, type App } from "vue";

const h = vi.hoisted(() => ({
  tauri: true,
  mac: true,
  installed: [] as unknown[],
  addQuit: vi.fn(async (_submenu: { rid: number }, _locale: string) => {}),
}));

vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend")>()),
  isTauri: () => h.tauri,
  appMenuAddQuit: h.addQuit,
}));
vi.mock("../../utils/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/platform")>()),
  get IS_MAC() {
    return h.mac;
  },
}));
vi.mock("@tauri-apps/api/menu", () => {
  const item = (kind: string) => ({ new: vi.fn(async (opts: unknown) => ({ kind, opts })) });
  return {
    MenuItem: item("item"),
    PredefinedMenuItem: item("predefined"),
    Submenu: {
      new: vi.fn(async (opts: unknown) => ({ kind: "submenu", opts, setAsWindowsMenuForNSApp: vi.fn(async () => {}) })),
    },
    Menu: {
      new: vi.fn(async (opts: unknown) => ({
        opts,
        setAsAppMenu: vi.fn(async () => {
          h.installed.push(opts);
        }),
      })),
    },
  };
});

import { workspaceMenuSpec, useWorkspaceMenu, type MenuEntry, type WorkspaceMenuActions } from "../workspaceMenu";
import { t, useI18n } from "../../composables/useI18n";

const actions = (): WorkspaceMenuActions => ({
  openSettings: vi.fn(),
  openRepository: vi.fn(),
  closeTab: vi.fn(),
  checkForUpdates: vi.fn(),
  reloadWindow: vi.fn(),
});
const entries = (a: WorkspaceMenuActions) => workspaceMenuSpec(t, a).flatMap((s) => s.items);
const custom = (a: WorkspaceMenuActions) =>
  entries(a).filter((e): e is Extract<MenuEntry, { id: string }> => "id" in e);
const predefined = (a: WorkspaceMenuActions) =>
  entries(a).flatMap((e) => ("predefined" in e ? [e.predefined] : []));

describe("workspaceMenuSpec", () => {
  it("has no Close Window, and Cmd+W only on the item that closes a terminal tab", () => {
    const a = actions();
    expect(predefined(a)).not.toContain("CloseWindow");
    const onW = custom(a).filter((e) => e.accelerator?.replace(/^(CmdOrCtrl|Cmd|Command|Super)\+/, "") === "W");
    expect(onW.map((e) => e.id)).toEqual(["close-tab"]);
    onW[0].action();
    expect(a.closeTab).toHaveBeenCalledTimes(1);
    expect(a.openSettings).not.toHaveBeenCalled();
    expect(a.openRepository).not.toHaveBeenCalled();
  });

  it("the File menu's close-tab entry calls closeTab (WorkspaceBody routes it to Files mode or the terminal)", () => {
    const a = actions();
    const item = custom(a).find((e) => e.id === "close-tab")!;
    item.action();
    expect(a.closeTab).toHaveBeenCalledTimes(1);
    expect(a.checkForUpdates).not.toHaveBeenCalled();
  });

  it("wires Settings and Open repository to their handlers", () => {
    const a = actions();
    const byId = Object.fromEntries(custom(a).map((e) => [e.id, e]));
    expect(byId["app-settings"].accelerator).toBe("CmdOrCtrl+,");
    byId["app-settings"].action();
    expect(a.openSettings).toHaveBeenCalledTimes(1);
    expect(byId["open-repository"].accelerator).toBe("CmdOrCtrl+O");
    byId["open-repository"].action();
    expect(a.openRepository).toHaveBeenCalledTimes(1);
    expect(a.closeTab).not.toHaveBeenCalled();
  });

  it("has the classic menu's Check for Updates, wired to its handler", () => {
    const a = actions();
    const item = custom(a).find((e) => e.id === "app-check-updates")!;
    expect(item.text).toBe(t("menu.checkForUpdates"));
    expect(item.accelerator).toBeUndefined();
    item.action();
    expect(a.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it("keeps the standard edit items, and only the workspace's own entries", () => {
    const a = actions();
    expect(predefined(a)).toEqual(expect.arrayContaining(["Cut", "Copy", "Paste", "SelectAll", "Hide"]));
    expect(custom(a).map((e) => e.id).sort()).toEqual(["app-check-updates", "app-settings", "close-tab", "open-repository", "reload-window"]);
  });
});

describe("Quit", () => {
  it("is Rust's item, last of the first submenu, never the system's", () => {
    const spec = workspaceMenuSpec(t, actions());
    expect(predefined(actions())).not.toContain("Quit");
    expect(spec.map((s) => s.quit ?? false)).toEqual([true, false, false, false, false]);
    expect(spec[0].items[spec[0].items.length - 1]).toEqual({ predefined: "Separator" });
  });
});

describe("workspaceMenuSpec View menu", () => {
  it("holds Reload Window on CmdOrCtrl+Shift+R, between Edit and Window", () => {
    const a = actions();
    const spec = workspaceMenuSpec(t, a);
    const i = spec.findIndex((s) => s.text === t("menu.view"));
    expect(i).toBe(spec.findIndex((s) => s.text === t("menu.edit")) + 1);
    expect(spec[i + 1].text).toBe(t("menu.window"));
    const item = spec[i].items.find((e) => "id" in e && e.id === "reload-window") as Extract<MenuEntry, { id: string }>;
    expect(item.accelerator).toBe("CmdOrCtrl+Shift+R");
    item.action();
    expect(a.reloadWindow).toHaveBeenCalledTimes(1);
    expect(predefined(a)).not.toContain("CloseWindow");
  });
});

describe("useWorkspaceMenu", () => {
  let app: App | null = null;
  const mount = (a = actions()) => {
    app = createApp(defineComponent({ setup: () => (useWorkspaceMenu(a), () => el("div")) }));
    app.mount(document.createElement("div"));
  };
  const settle = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
    await nextTick();
  };

  beforeEach(() => {
    h.tauri = true;
    h.mac = true;
    h.installed.length = 0;
    h.addQuit.mockReset();
    h.addQuit.mockResolvedValue(undefined);
  });
  afterEach(() => {
    app?.unmount();
    app = null;
    useI18n().setLocale("en");
  });

  it("installs the menu under Tauri on macOS, and again when the language changes", async () => {
    mount();
    await vi.waitFor(() => expect(h.installed).toHaveLength(1));
    useI18n().setLocale("fr");
    // The View entry's label comes from the workspace dictionary, whose load
    // lands after the switch and rebuilds the menu once more: wait for the French titles.
    const fr = (await import("../../locales/fr")).default;
    const fileMenu = () => {
      const last = h.installed[h.installed.length - 1] as { items: Array<{ opts: { text: string } }> };
      return last.items[1].opts.text;
    };
    await vi.waitFor(() => expect(fileMenu()).toBe(fr.menu.file));
  });

  it("adds Quit to the first submenu before the menu is installed, in the app's language", async () => {
    const seen: number[] = [];
    h.addQuit.mockImplementation(async () => {
      seen.push(h.installed.length);
    });
    mount();
    await vi.waitFor(() => expect(h.installed).toHaveLength(1));
    const { items } = h.installed[0] as { items: Array<{ opts: { text: string } }> };
    expect(h.addQuit.mock.calls).toEqual([[items[0], "en"]]);
    expect(seen).toEqual([0]);
    useI18n().setLocale("fr");
    await vi.waitFor(() => expect(h.addQuit.mock.lastCall?.[1]).toBe("fr"));
  });

  it("keeps the menu before it when Quit cannot be added", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    h.addQuit.mockRejectedValue("no");
    mount();
    await vi.waitFor(() => expect(error).toHaveBeenCalled());
    expect(h.installed).toHaveLength(0);
    error.mockRestore();
  });

  it("is rebuilt with the new language's labels once its strings have loaded", async () => {
    // A language no other test here has loaded: its strings arrive after the switch.
    const es = (await import("../../locales/es")).default;
    mount();
    await vi.waitFor(() => expect(h.installed).toHaveLength(1));
    const fileMenu = () => {
      const last = h.installed[h.installed.length - 1] as { items: Array<{ opts: { text: string } }> };
      return last.items[1].opts.text;
    };
    expect(fileMenu()).toBe(t("menu.file"));
    useI18n().setLocale("es");
    await vi.waitFor(() => expect(fileMenu()).toBe(es.menu.file));
    expect(es.menu.file).not.toBe("File");
  });

  it.each([
    ["in the browser", false, true],
    ["off macOS", true, false],
  ])("installs nothing %s", async (_label, tauri, mac) => {
    h.tauri = tauri;
    h.mac = mac;
    mount();
    await settle();
    expect(h.installed).toHaveLength(0);
  });
});
