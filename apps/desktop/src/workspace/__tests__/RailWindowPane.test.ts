// @vitest-environment jsdom
/** Slice 7b, Task 9: the split pane's frame for a rail window. */
import { describe, it, expect, afterEach } from "vitest";
import { createApp, h, type App } from "vue";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import RailWindowPane from "../RailWindowPane.vue";
import BaseModal from "../../components/BaseModal.vue";
import ToolIcon from "../../components/icons/ToolIcon.vue";
import { RAIL_ACTIONS, RAIL_ICON, type RailAction } from "../toolRail";
import { tw } from "../../utils/workspaceStrings";
import { ruleBodies, selectors, strip, styleOf } from "./cssRules";

const apps: App[] = [];
afterEach(() => {
  while (apps.length) apps.pop()!.unmount();
  document.body.innerHTML = "";
});

function window_() {
  return h(
    BaseModal,
    { title: "Stash", subtitle: "3 entries" },
    {
      "header-actions": () => h("button", { class: "act" }, "Do"),
      default: () => h("p", "body"),
      footer: () => h("button", { class: "bm-btn" }, "Ok"),
    },
  );
}

function mount(props: { action: RailAction; title: string; class?: string; onClose?: () => void }, slot = window_) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const app = createApp({ render: () => h(RailWindowPane, props, { default: slot }) });
  apps.push(app);
  app.mount(host);
  return host;
}

describe("RailWindowPane", () => {
  it("the shared head: the rail icon, the title, ✕", () => {
    let closed = 0;
    const host = mount({ action: "stash", title: "Stash", onClose: () => closed++ });
    const head = host.querySelector("header.ws-pane-head")!;
    const kids = [...head.children];
    expect(kids[0].classList.contains("ws-pane-head__icon")).toBe(true);
    expect(kids[0].getAttribute("aria-hidden")).toBe("true");
    expect(kids[0].querySelector("svg.tool-icon")).not.toBeNull();
    expect(kids[1].matches("h2.ws-pane-head__title")).toBe(true);
    expect(kids[1].textContent).toBe("Stash");
    const close = kids[2] as HTMLButtonElement;
    expect(close.matches("button.ws-pane-head__close")).toBe(true);
    expect(close.getAttribute("aria-label")).toBe(tw("railWindow.close", "Stash"));
    close.click();
    expect(closed).toBe(1);
  });

  it("the window below is embedded", () => {
    const host = mount({ action: "stash", title: "Stash" });
    expect(host.querySelector(".ws-rail-window__body > .base-modal-inline > .base-modal")).not.toBeNull();
    expect(host.querySelector(".base-modal-overlay")).toBeNull();
    expect(document.body.querySelector("[role=dialog]")).toBeNull();
    const header = host.querySelector(".base-modal__header")!;
    expect(header.textContent).toContain("3 entries");
    expect(header.querySelector(".act")).not.toBeNull();
    expect(header.querySelector("h2")).toBeNull();
    expect(header.querySelector(".modal-close-btn")).toBeNull();
    expect(host.querySelectorAll("h2")).toHaveLength(1);
  });

  it.each(RAIL_ACTIONS)("%s shows its rail icon", (action) => {
    const host = mount({ action, title: "T" });
    expect(host.querySelector(".ws-rail-window")!.getAttribute("data-window")).toBe(action);
    const alone = document.createElement("div");
    const a = createApp({ render: () => h(ToolIcon, { name: RAIL_ICON[action], size: 14 }) });
    apps.push(a);
    a.mount(alone);
    const bare = (html: string) => html.replace(/ data-v-[0-9a-f]+=""/g, "");
    expect(bare(host.querySelector(".ws-pane-head__icon")!.innerHTML)).toBe(bare(alone.innerHTML));
  });

  it("a dialog from the window is a modal", () => {
    const host = mount({ action: "stash", title: "Stash" }, () =>
      h(BaseModal, { title: "Outer" }, { default: () => h(BaseModal, { title: "Inner" }, { default: () => h("span") }) }),
    );
    const inner = document.body.querySelector(":scope > .base-modal-overlay.ws-modal");
    expect(inner).not.toBeNull();
    expect(inner!.textContent).toContain("Inner");
    expect(host.querySelector(".base-modal-inline")).not.toBeNull();
  });

  it("a caller's class lands on the root", () => {
    const host = mount({ action: "tags", title: "Tags", class: "ws-tree-pane" });
    expect(host.firstElementChild!.matches("section.ws-rail-window.ws-tree-pane")).toBe(true);
  });
});

describe("RailWindowPane source", () => {
  const sfc = readFileSync(resolve(__dirname, "../RailWindowPane.vue"), "utf8");
  const css = strip(styleOf(sfc));
  const sels = selectors(css);

  it("embedded rules are :deep() under .ws-rail-window", () => {
    const named = sels.filter((s) => s.includes("base-modal"));
    expect(named.length).toBeGreaterThan(0);
    for (const s of named) {
      expect(/^\.ws-rail-window(\[data-window="[\w-]+"\])? :deep\(/.test(s), s).toBe(true);
    }
  });

  it("the body padding spares a flush body", () => {
    const rule = sels.find((s) => s.includes(":deep(.base-modal__body"));
    expect(rule).toContain(":not(.base-modal__body--flush)");
    expect(ruleBodies(css, rule!)).toMatch(/padding:\s*var\(--space-5\)/);
  });

  it("no scoped head rule", () => {
    for (const s of sels) expect(/__head|__title\b|__close/.test(s.replace(/base-modal__\w+/g, "")), s).toBe(false);
  });

  it("no transition; the only animation is none; no --color- token; no pill", () => {
    expect(css).not.toMatch(/transition/);
    for (const m of css.matchAll(/animation\s*:\s*([^;]+)/g)) expect(m[1].trim()).toBe("none");
    expect(css).not.toMatch(/--color-/);
    expect(css).not.toMatch(/pill|999/);
  });
  it("min-widths are exactly the measured ones: none; the narrow rows wrap instead", () => {
    // Measured live at a 360 px pane (Task 12). No window needed a min-width:
    // the crushed rows wrap, so nothing scrolls sideways.
    for (const m of css.matchAll(/min-width\s*:\s*([^;]+)/g)) expect(m[1].trim()).toBe("0");
    const scoped = sels.filter((s) => s.includes("[data-window="));
    expect(scoped).toEqual([
      '.ws-rail-window[data-window="stash"] :deep(.sm-composer)',
      '.ws-rail-window[data-window="stash"] :deep(.sm-composer-input)',
      '.ws-rail-window[data-window="worktrees"] :deep(.wt-quick-form-inner)',
      '.ws-rail-window[data-window="worktrees"] :deep(.wt-quick-input)',
      '.ws-rail-window[data-window="worktrees"] :deep(.wt-item)',
      '.ws-rail-window[data-window="worktrees"] :deep(.wt-item-info)',
      '.ws-rail-window[data-window="worktrees"] :deep(.wt-item-actions)',
      '.ws-rail-window[data-window="release-notes"] :deep(.rn-refs)',
    ]);
    for (const [w, c] of [["stash", "sm-composer"], ["worktrees", "wt-quick-form-inner"], ["worktrees", "wt-item"], ["release-notes", "rn-refs"]]) {
      expect(ruleBodies(css, `.ws-rail-window[data-window="${w}"] :deep(.${c})`)).toMatch(/flex-wrap:\s*wrap/);
    }
  });
});
