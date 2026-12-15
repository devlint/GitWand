// @vitest-environment jsdom
/** Slice 7b, Task 2: the workspace marker key and the `ws-modal` class. */
import { describe, it, expect, afterEach } from "vitest";
import { createApp, createCommentVNode, Fragment, h, type App } from "vue";
import modalScopeSrc from "../../utils/modalScope.ts?raw";
import BaseModal from "../BaseModal.vue";
import { MODAL_SCOPE_KEY, type ModalScope } from "../../utils/modalScope";

const apps: App[] = [];
const extras: HTMLElement[] = [];

afterEach(() => {
  while (apps.length) apps.pop()!.unmount();
  while (extras.length) extras.pop()!.remove();
});

function mount(scope: ModalScope | null, render: () => ReturnType<typeof h>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  extras.push(container);
  const app = createApp({ render });
  if (scope) app.provide(MODAL_SCOPE_KEY, scope);
  apps.push(app);
  app.mount(container);
}

const overlays = () => [...document.body.querySelectorAll<HTMLElement>(":scope > .base-modal-overlay")];

describe("BaseModal, workspace marker", () => {
  it("modal: overlay and panel carry ws-modal, and everything else is as classic", () => {
    let closed = 0;
    mount("modal", () => h(BaseModal, { title: "T", onClose: () => closed++ }, { default: () => h("button", "x") }));
    const overlay = document.body.querySelector<HTMLElement>(".base-modal-overlay")!;
    const panel = document.body.querySelector<HTMLElement>(".base-modal")!;
    expect(overlay.className).toBe("base-modal-overlay base-modal-overlay--center ws-modal");
    expect(panel.className).toBe("base-modal base-modal--md ws-modal");
    expect(overlay.parentElement).toBe(document.body);
    expect(panel.getAttribute("aria-modal")).toBe("true");
    expect(panel.getAttribute("role")).toBe("dialog");
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(closed).toBe(1);
  });

  it("no provide: no ws-modal", () => {
    mount(null, () => h(BaseModal, { title: "T" }, { default: () => h("span") }));
    expect(document.body.querySelector(".ws-modal")).toBeNull();
  });

  it("a nested BaseModal under a modal one is modal too", () => {
    mount("modal", () =>
      h(BaseModal, { title: "outer" }, { default: () => h(BaseModal, { title: "inner" }, { default: () => h("span") }) }),
    );
    const all = overlays();
    expect(all).toHaveLength(2);
    for (const o of all) expect(o.classList.contains("ws-modal")).toBe(true);
  });

  it("modalScope.ts holds a symbol and a type only", () => {
    const src = modalScopeSrc;
    // Every `from "…"` belongs to an `import type … from "vue"` statement (matched across lines).
    const fromCount = (src.match(/\bfrom\s+["']/g) ?? []).length;
    const typeVueImports = src.match(/\bimport\s+type\s+[^;]*?\bfrom\s+["']vue["']/g) ?? [];
    expect(fromCount).toBe(typeVueImports.length);
    expect(typeVueImports.length).toBeGreaterThan(0);
    expect(src).not.toMatch(/\brequire\s*\(/);
    expect(src).not.toMatch(/\bimport\s*\(/);
    expect(src).not.toMatch(/\.css/);
  });
});

describe("BaseModal, embedded", () => {
  const inline = () => document.body.querySelector<HTMLElement>(".base-modal-inline")!;
  const press = (key: string, target: EventTarget = window, init: KeyboardEventInit = {}) => {
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  };

  it("embedded: inline, no dialog semantics", () => {
    mount("embedded", () => h(BaseModal, { title: "T" }, { default: () => h("span") }));
    const container = extras[0];
    expect(container.querySelector(".base-modal-inline > .base-modal")).not.toBeNull();
    expect(document.body.querySelector(":scope > .base-modal-overlay")).toBeNull();
    const panel = container.querySelector<HTMLElement>(".base-modal")!;
    expect(panel.hasAttribute("role")).toBe(false);
    expect(panel.hasAttribute("aria-modal")).toBe(false);
    expect(panel.hasAttribute("aria-label")).toBe(false);
    expect(panel.classList.contains("ws-modal")).toBe(false);
    expect(document.querySelector("[role=dialog], [role=alertdialog]")).toBeNull();
  });

  it("embedded: no Esc, no backdrop, no trap, no focus steal", () => {
    let closed = 0;
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    extras.push(outside);
    outside.focus();
    mount("embedded", () =>
      h(BaseModal, { title: "T", onClose: () => closed++ }, { default: () => [h("button", { class: "a" }, "a"), h("button", { class: "b" }, "b")] }),
    );
    expect(document.activeElement).toBe(outside);
    press("Escape");
    expect(closed).toBe(0);
    inline().click();
    expect(closed).toBe(0);
    const last = extras[1].querySelector<HTMLElement>("button.b")!;
    last.focus();
    expect(press("Tab", last).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(last);
    apps.pop()!.unmount();
  });

  it("embedded: unmount does not restore the focus", () => {
    const outside = document.createElement("button");
    const keep = document.createElement("button");
    document.body.append(outside, keep);
    extras.push(outside, keep);
    outside.focus();
    mount("embedded", () => h(BaseModal, { title: "T" }, { default: () => h("span") }));
    keep.focus();
    apps.pop()!.unmount();
    // a classic modal would send the focus back to `outside`
    expect(document.activeElement).toBe(keep);
  });

  it("embedded: a #header slot is not supported, no header renders", () => {
    mount("embedded", () =>
      h(BaseModal, { title: "T" }, { header: () => h("b", { class: "custom" }), default: () => h("span") }),
    );
    expect(inline().querySelector(".base-modal__header")).toBeNull();
    expect(inline().querySelector(".custom")).toBeNull();
  });

  it("embedded: the header keeps the subtitle and the actions only", () => {
    mount("embedded", () =>
      h(
        BaseModal,
        { title: "Title", subtitle: "Sub" },
        {
          default: () => h("span"),
          "title-icon": () => h("i", { class: "bm-title-icon" }),
          "header-actions": () => h("button", { class: "act" }, "go"),
        },
      ),
    );
    const header = inline().querySelector(".base-modal__header")!;
    expect(header.querySelector("h2")).toBeNull();
    expect(header.querySelector(".bm-title-icon")).toBeNull();
    expect(header.querySelector(".modal-close-btn")).toBeNull();
    expect(header.querySelector(".base-modal__subtitle")?.textContent).toBe("Sub");
    expect(header.querySelector("button.act")).not.toBeNull();
  });

  it("embedded: no header at all when only a title is left", () => {
    mount("embedded", () => h(BaseModal, { title: "Title" }, { default: () => h("span") }));
    expect(inline().querySelector(".base-modal__header")).toBeNull();
  });

  it("embedded: header actions that render nothing (every v-if false) draw no header strip", () => {
    mount("embedded", () =>
      h(
        BaseModal,
        { title: "Title" },
        {
          default: () => h("span"),
          "header-actions": () => [createCommentVNode("v-if", true), h(Fragment, [createCommentVNode("v-if", true)])],
        },
      ),
    );
    expect(inline().querySelector(".base-modal__header")).toBeNull();
  });

  it("embedded: header actions alone (no subtitle) still draw the strip", () => {
    mount("embedded", () =>
      h(
        BaseModal,
        { title: "Title" },
        { default: () => h("span"), "header-actions": () => [createCommentVNode("v-if", true), h("button", { class: "act" }, "go")] },
      ),
    );
    expect(inline().querySelector(".base-modal__header button.act")).not.toBeNull();
  });

  it("embedded: toolbar, body and footer render as usual", () => {
    mount("embedded", () =>
      h(
        BaseModal,
        { title: "T" },
        { toolbar: () => h("i", { class: "tb" }), default: () => h("i", { class: "bd" }), footer: () => h("i", { class: "ft" }) },
      ),
    );
    expect(inline().querySelector(".base-modal__toolbar .tb")).not.toBeNull();
    expect(inline().querySelector(".base-modal__body .bd")).not.toBeNull();
    expect(inline().querySelector(".base-modal__footer .ft")).not.toBeNull();
  });

  it("a BaseModal inside an embedded one is a modal", () => {
    let outerClosed = 0;
    let innerClosed = 0;
    mount("embedded", () =>
      h(
        BaseModal,
        { title: "Outer", onClose: () => outerClosed++ },
        { default: () => h(BaseModal, { title: "Inner", onClose: () => innerClosed++ }, { default: () => h("span") }) },
      ),
    );
    const all = overlays();
    expect(all).toHaveLength(1);
    expect(all[0].classList.contains("ws-modal")).toBe(true);
    expect(all[0].querySelector(".base-modal")!.getAttribute("aria-modal")).toBe("true");
    press("Escape");
    expect(innerClosed).toBe(1);
    expect(outerClosed).toBe(0);
  });
});
