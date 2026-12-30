// @vitest-environment jsdom
/** The classic interface's native menu: Quit is Rust's item, not the system's. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createApp, defineComponent, h as el, ref, type App } from "vue";

const h = vi.hoisted(() => ({
  installed: [] as Array<{ items: unknown[] }>,
  predefined: [] as unknown[],
  addQuit: vi.fn(async (_submenu: { rid: number }, _locale: string) => {}),
}));

vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend")>()),
  isTauri: () => true,
  appMenuAddQuit: h.addQuit,
}));
vi.mock("@tauri-apps/api/menu", () => ({
  MenuItem: { new: vi.fn(async (opts: unknown) => ({ opts })) },
  PredefinedMenuItem: {
    new: vi.fn(async (opts: { item: unknown }) => {
      h.predefined.push(opts.item);
      return { opts };
    }),
  },
  Submenu: {
    new: vi.fn(async (opts: unknown) => ({
      opts,
      setAsWindowsMenuForNSApp: async () => {},
      setAsHelpMenuForNSApp: async () => {},
    })),
  },
  Menu: {
    new: vi.fn(async (opts: { items: unknown[] }) => ({
      setAsAppMenu: async () => {
        h.installed.push(opts);
      },
    })),
  },
}));

import { useAppMenu, type AppMenuActions } from "../useAppMenu";
import { useI18n } from "../useI18n";

describe("useAppMenu, Quit", () => {
  let app: App | null = null;
  const mount = () => {
    const actions = new Proxy({}, { get: () => () => {} }) as AppMenuActions;
    app = createApp(
      defineComponent({ setup: () => (useAppMenu(actions, { hasRepo: ref(false) }), () => el("div")) }),
    );
    app.config.errorHandler = () => {};
    app.mount(document.createElement("div"));
  };

  beforeEach(() => {
    vi.spyOn(window.navigator, "platform", "get").mockReturnValue("MacIntel");
    h.installed.length = 0;
    h.predefined.length = 0;
    h.addQuit.mockReset();
    h.addQuit.mockResolvedValue(undefined);
  });
  afterEach(() => {
    app?.unmount();
    app = null;
    useI18n().setLocale("en");
    vi.restoreAllMocks();
  });

  it("is added to the first submenu before the menu is installed, in the app's language", async () => {
    const seen: number[] = [];
    h.addQuit.mockImplementation(async () => {
      seen.push(h.installed.length);
    });
    mount();
    await vi.waitFor(() => expect(h.installed).toHaveLength(1));
    expect(h.predefined).toContain("Hide");
    expect(h.predefined).not.toContain("Quit");
    expect(h.addQuit.mock.calls).toEqual([[h.installed[0].items[0], "en"]]);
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
  });
});
