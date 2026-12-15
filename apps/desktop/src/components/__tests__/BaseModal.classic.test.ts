// @vitest-environment jsdom
/**
 * Slice 7b, Task 1: pins the classic BaseModal (mounted with no provide) before
 * the workspace frame and the embedded mode are added. These cases describe
 * today's DOM and behaviour and must keep passing unchanged afterwards.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { createApp, h, type App } from "vue";
import BaseModal from "../BaseModal.vue";

const apps: App[] = [];
const extras: HTMLElement[] = [];
let container: HTMLElement;

/** Unmount every app mounted so far and remove every element a case added. */
function cleanup() {
  while (apps.length) apps.pop()!.unmount();
  while (extras.length) extras.pop()!.remove();
}

type Slots = Partial<Record<"default" | "footer" | "title-icon" | "header-actions" | "toolbar", boolean>>;

function mount(props: Record<string, unknown> = {}, slots: Slots = { default: true }) {
  container = document.createElement("div");
  document.body.appendChild(container);
  extras.push(container);
  const app = createApp({
    render() {
      const s: Record<string, () => unknown> = {};
      if (slots.default) s.default = () => [h("button", { class: "first-btn" }, "First"), h("button", { class: "last-btn" }, "Last")];
      if (slots.footer) s.footer = () => h("button", { class: "bm-btn bm-btn--primary" }, "OK");
      if (slots["title-icon"]) s["title-icon"] = () => h("span", { class: "bm-title-icon" }, "i");
      if (slots["header-actions"]) s["header-actions"] = () => h("button", { class: "ha-btn" }, "act");
      if (slots.toolbar) s.toolbar = () => h("div", { class: "tb-content" }, "tools");
      return h(BaseModal, props, s);
    },
  });
  apps.push(app);
  app.mount(container);
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const overlay = () => document.body.querySelector<HTMLElement>(".base-modal-overlay")!;
const panel = () => document.body.querySelector<HTMLElement>(".base-modal")!;

afterEach(cleanup);

describe("BaseModal, classic DOM", () => {
  it("teleports to body, outside the mount point", () => {
    mount({ title: "T" });
    expect(container.querySelector(".base-modal-overlay")).toBeNull();
    expect(document.body.querySelector(":scope > .base-modal-overlay")).not.toBeNull();
  });

  it("overlay and panel classes are exactly today's", () => {
    mount({ title: "T" });
    expect(overlay().className).toBe("base-modal-overlay base-modal-overlay--center");
    expect(panel().className).toBe("base-modal base-modal--md");
    cleanup();

    mount({ title: "T", position: "top", size: "lg" });
    expect(overlay().className).toBe("base-modal-overlay base-modal-overlay--top");
    expect(panel().className).toBe("base-modal base-modal--lg");
    cleanup();

    mount({ title: "T", size: "screen" });
    expect(panel().className).toBe("base-modal base-modal--screen");
  });

  it("panel attributes are exactly today's", () => {
    mount({ title: "T" });
    const names = (el: HTMLElement) => el.getAttributeNames().filter((n) => !n.startsWith("data-v-")).sort();
    expect(names(panel())).toEqual(["aria-label", "aria-modal", "class", "role", "tabindex"]);
    expect(panel().getAttribute("role")).toBe("dialog");
    expect(panel().getAttribute("aria-modal")).toBe("true");
    expect(panel().getAttribute("aria-label")).toBe("T");
    expect(panel().getAttribute("tabindex")).toBe("-1");
    cleanup();

    mount({ title: "T", ariaLabel: "Other", role: "alertdialog" });
    expect(panel().getAttribute("role")).toBe("alertdialog");
    expect(panel().getAttribute("aria-label")).toBe("Other");
    expect(panel().getAttribute("aria-modal")).toBe("true");
  });

  it("header: title icon, title, subtitle, actions, close, in this order", () => {
    mount({ title: "Title", subtitle: "Sub" }, { default: true, "title-icon": true, "header-actions": true });
    const header = panel().querySelector(".base-modal__header")!;
    const kids = Array.from(header.children);
    expect(kids).toHaveLength(3);
    expect(kids[0].classList.contains("base-modal__titleblock")).toBe(true);
    expect(kids[1].classList.contains("ha-btn")).toBe(true);
    expect(kids[2].matches("button.modal-close-btn")).toBe(true);
    const block = Array.from(kids[0].children);
    expect(block[0].matches("span.bm-title-icon")).toBe(true);
    expect(block[1].classList.contains("base-modal__titles")).toBe(true);
    const titles = Array.from(block[1].children);
    expect(titles[0].matches("h2.base-modal__title")).toBe(true);
    expect(titles[0].textContent).toBe("Title");
    expect(titles[1].matches("p.base-modal__subtitle")).toBe(true);
    expect(titles[1].textContent).toBe("Sub");
  });

  it("hideHeader removes the header; hideClose removes only the close", () => {
    mount({ title: "T", hideHeader: true });
    expect(document.body.querySelector(".base-modal__header")).toBeNull();
    cleanup();

    mount({ title: "T", hideClose: true });
    expect(document.body.querySelector(".base-modal__header")).not.toBeNull();
    expect(document.body.querySelector(".base-modal__title")).not.toBeNull();
    expect(document.body.querySelector(".modal-close-btn")).toBeNull();
  });

  it("toolbar, body and footer", () => {
    mount({ title: "T" });
    expect(document.body.querySelector(".base-modal__toolbar")).toBeNull();
    expect(document.body.querySelector("footer.base-modal__footer")).toBeNull();
    const body = document.body.querySelector(".base-modal__body")!;
    expect(body.className).toBe("base-modal__body");
    cleanup();

    mount({ title: "T", bodyFlush: true, scrollOwn: true }, { default: true, toolbar: true, footer: true });
    expect(document.body.querySelector(".base-modal__toolbar")).not.toBeNull();
    expect(document.body.querySelector("footer.base-modal__footer .bm-btn.bm-btn--primary")).not.toBeNull();
    const b = document.body.querySelector(".base-modal__body")!;
    expect(b.classList.contains("base-modal__body--flush")).toBe(true);
    expect(b.classList.contains("base-modal__body--scroll-own")).toBe(true);
  });

  it("Esc on window emits close; closable false does not", async () => {
    const onClose = vi.fn();
    mount({ title: "T", onClose });
    await tick();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose).toHaveBeenCalledTimes(1);
    cleanup();

    const onClose2 = vi.fn();
    mount({ title: "T", closable: false, onClose: onClose2 });
    await tick();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    expect(onClose2).not.toHaveBeenCalled();
  });

  it("a backdrop click closes, a click in the panel does not", async () => {
    const onClose = vi.fn();
    mount({ title: "T", onClose });
    await tick();
    panel().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onClose).not.toHaveBeenCalled();
    overlay().dispatchEvent(new MouseEvent("click", { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("focus: panel on mount, restored on unmount; Tab wraps", async () => {
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    extras.push(outside);
    outside.focus();
    mount({ title: "T", hideHeader: true });
    await tick();
    expect(document.activeElement).toBe(panel());

    const first = document.querySelector<HTMLButtonElement>(".first-btn")!;
    const last = document.querySelector<HTMLButtonElement>(".last-btn")!;
    last.focus();
    panel().dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
    expect(document.activeElement).toBe(first);

    while (apps.length) apps.pop()!.unmount();
    expect(document.activeElement).toBe(outside);
  });

  it("no workspace class anywhere", () => {
    mount({ title: "T" }, { default: true, footer: true, "title-icon": true });
    expect(document.body.querySelector(".ws-modal, .base-modal-inline")).toBeNull();
  });
});
