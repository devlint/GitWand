// @vitest-environment jsdom
/**
 * The reload chord through the mounted keymap, on every host: the platform and
 * the Tauri check are mocked, as in workspaceMenu.test.ts.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createApp, defineComponent, h as el, type App } from "vue";

const h = vi.hoisted(() => ({ tauri: false, mac: false }));

vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend")>()),
  isTauri: () => h.tauri,
}));
vi.mock("../../utils/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/platform")>()),
  get IS_MAC() {
    return h.mac;
  },
}));

import { useWorkspaceKeymap } from "../useWorkspaceKeymap";
import { useTerminalSessions } from "../../composables/useTerminalSessions";

describe("useWorkspaceKeymap reload chord", () => {
  let app: App | null = null;
  let host: HTMLElement | null = null;
  const handlers = {
    task: vi.fn(),
    terminal: vi.fn(),
    mode: vi.fn(),
    home: vi.fn(), filesShown: vi.fn(() => false),
    closeFile: vi.fn(),
    noteClose: vi.fn(),
    reload: vi.fn(),
    palette: vi.fn(),
    newIssue: vi.fn(),
    busy: vi.fn(() => false),
  };

  function mount() {
    host = document.createElement("div");
    document.body.appendChild(host);
    const child = document.createElement("button");
    host.appendChild(child);
    app = createApp(defineComponent({ setup: () => (useWorkspaceKeymap(handlers), () => el("div")) }));
    app.mount(document.createElement("div"));
    return child;
  }
  const chord = (mod: "ctrlKey" | "metaKey"): KeyboardEvent =>
    new KeyboardEvent("keydown", { key: "К", code: "KeyR", [mod]: true, shiftKey: true, bubbles: true, cancelable: true });

  afterEach(() => {
    app?.unmount();
    app = null;
    host?.remove();
    document.querySelectorAll("[role=dialog]").forEach((n) => n.remove());
    useTerminalSessions().terminalFocused.value = false;
    for (const f of Object.values(handlers)) f.mockClear();
  });

  it("(a) not macOS, not Tauri: Ctrl+Shift+R reloads, prevented, with a dialog open and a terminal focused", () => {
    h.mac = false;
    h.tauri = false;
    const child = mount();
    useTerminalSessions().terminalFocused.value = true;
    const dlg = document.createElement("div");
    dlg.setAttribute("role", "dialog");
    document.body.appendChild(dlg);
    const ev = chord("ctrlKey");
    child.dispatchEvent(ev);
    expect(handlers.reload).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
    expect(handlers.terminal).not.toHaveBeenCalled();
  });

  it("(b) macOS under Tauri: the native menu owns Cmd+Shift+R, the keymap does not reload", () => {
    h.mac = true;
    h.tauri = true;
    const child = mount();
    child.dispatchEvent(chord("metaKey"));
    expect(handlers.reload).not.toHaveBeenCalled();
  });

  it("(c) macOS in the browser (dev:web): Cmd+Shift+R reloads", () => {
    h.mac = true;
    h.tauri = false;
    const child = mount();
    const ev = chord("metaKey");
    child.dispatchEvent(ev);
    expect(handlers.reload).toHaveBeenCalledTimes(1);
    expect(ev.defaultPrevented).toBe(true);
  });
});
