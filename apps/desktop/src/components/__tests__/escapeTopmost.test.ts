// @vitest-environment jsdom
/** One Escape closes one window: the topmost one, whatever listens below it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, type App } from "vue";

vi.mock("../../utils/backend", async (original) => ({
  ...(await original<typeof import("../../utils/backend")>()),
  listDir: vi.fn(async () => ({ current: "/", parent: null, dirs: [] })),
}));
import BaseModal from "../BaseModal.vue";
import FolderPicker from "../FolderPicker.vue";
import { ESC_Z, useEscapeLayer } from "../../utils/escapeStack";

let app: App | null = null;
let closed: string[];
const open = reactive<Record<string, boolean>>({});

/** App.vue's overlays, two dialogs and the folder picker, each closed by its own event. */
const Host = {
  setup() {
    const shut = (name: string) => () => {
      closed.push(name);
      open[name] = false;
    };
    useEscapeLayer(() => open.log, shut("log"), ESC_Z.commandLog);
    useEscapeLayer(() => open.help, shut("help"), ESC_Z.help);
    useEscapeLayer(() => open.view, () => open.viewRefuses ? false : void shut("view")(), ESC_Z.view);
    const modal = (name: string, closable = true) =>
      open[name] ? h(BaseModal, { key: name, title: name, closable, onClose: shut(name) }, () => h("input", { class: name })) : null;
    return () => [
      modal("one"),
      modal("two"),
      modal("busy", false),
      open.picker ? h(FolderPicker, { key: "picker", onCancel: shut("picker") }) : null,
    ];
  },
};

const esc = async (target: EventTarget = document.body) => {
  const e = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  target.dispatchEvent(e);
  await nextTick();
  return e;
};
async function show(...names: string[]) {
  for (const name of names) {
    open[name] = true;
    await nextTick();
  }
}

beforeEach(() => {
  closed = [];
  for (const k of Object.keys(open)) delete open[k];
  app = createApp(Host);
  app.directive("tooltip", {});
  app.mount(document.body.appendChild(document.createElement("div")));
});
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});

describe("Escape", () => {
  it.each([
    ["two dialogs", ["one", "two"], ["two", "one"]],
    ["Help under a dialog, whichever opened first", ["one", "help"], ["one", "help"]],
    ["the command log, drawn above a dialog opened after it", ["log", "one"], ["log", "one"]],
    ["the folder picker over the dialog that asked for it", ["one", "picker"], ["picker", "one"]],
    ["the log over everything", ["log", "help", "one", "picker"], ["log", "picker", "one", "help"]],
    ["a view under them all", ["view", "help"], ["help", "view"]],
  ])("%s: one at a time", async (_n, opened, order) => {
    await show(...opened);
    for (let i = 0; i < order.length; i++) {
      const e = await esc();
      expect(closed).toEqual(order.slice(0, i + 1));
      expect(e.defaultPrevented).toBe(true);
    }
    expect((await esc()).defaultPrevented).toBe(false);
  });

  it("a dialog that may not be closed now keeps the key: nothing under it closes", async () => {
    await show("help", "one", "busy");
    const e = await esc();
    expect(closed).toEqual([]);
    expect(e.defaultPrevented).toBe(true);
    open.busy = false;
    await nextTick();
    await esc();
    expect(closed).toEqual(["one"]);
  });

  it("a menu above a dialog that handled the key itself: the dialog stays", async () => {
    await show("one");
    const menu = (e: KeyboardEvent) => e.preventDefault();
    window.addEventListener("keydown", menu, true);
    await esc();
    window.removeEventListener("keydown", menu, true);
    expect(closed).toEqual([]);
    const field = document.querySelector<HTMLInputElement>("input.one")!;
    field.addEventListener("keydown", (e) => e.preventDefault(), { once: true });
    await esc(field);
    expect(closed).toEqual([]);
    await esc(field);
    expect(closed).toEqual(["one"]);
  });

  it("a view that does not take the key leaves it to the others", async () => {
    await show("view", "viewRefuses");
    expect((await esc()).defaultPrevented).toBe(false);
    expect(closed).toEqual([]);
  });

  it("other keys pass", async () => {
    await show("one");
    const key = new KeyboardEvent("keydown", { key: "a", cancelable: true });
    window.dispatchEvent(key);
    expect(key.defaultPrevented).toBe(false);
    expect(closed).toEqual([]);
  });
});
