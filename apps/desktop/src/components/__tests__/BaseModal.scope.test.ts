// @vitest-environment jsdom
/** Slice 7b, Task 2: the workspace marker key and the `ws-modal` class. */
import { describe, it, expect, afterEach } from "vitest";
import { createApp, h, type App } from "vue";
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
