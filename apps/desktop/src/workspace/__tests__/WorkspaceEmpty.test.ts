// @vitest-environment jsdom
/**
 * WorkspaceEmpty (v4 visual language): the empty-state shape. An accent icon,
 * one sentence, at most one main action.
 */
import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, h, type App, type Component } from "vue";
import WorkspaceEmpty from "../WorkspaceEmpty.vue";
import { ruleBodies, strip } from "./cssRules";

let app: App | null = null;
let host: HTMLElement | null = null;

function mount(render: () => ReturnType<typeof h>): HTMLElement {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render });
  app.mount(host);
  return host;
}

afterEach(() => {
  app?.unmount();
  host?.remove();
  app = null;
  host = null;
});

const empty = (props: Record<string, unknown>, slots?: Record<string, () => unknown>) =>
  mount(() => h(WorkspaceEmpty as Component, props, slots as never));

describe("WorkspaceEmpty", () => {
  it("icon, sentence, actions", () => {
    const el = empty({ icon: "pr", line: "No PR" }, { default: () => h("button", "Go") });
    const root = el.firstElementChild as HTMLElement;
    expect(root.classList.contains("ws-empty")).toBe(true);
    const kids = Array.from(root.children);
    expect(kids[0].classList.contains("ws-empty__icon")).toBe(true);
    expect(kids[0].getAttribute("aria-hidden")).toBe("true");
    expect(kids[0].querySelector("svg.tool-icon")).not.toBeNull();
    expect(kids[1].tagName).toBe("P");
    expect(kids[1].classList.contains("ws-empty__line")).toBe(true);
    expect(kids[1].textContent).toBe("No PR");
    expect(kids[2].classList.contains("ws-empty__actions")).toBe(true);
    expect(kids[2].querySelector("button")?.textContent).toBe("Go");
  });

  it("no actions box without a default slot", () => {
    const el = empty({ icon: "pr", line: "No PR" });
    expect(el.querySelector(".ws-empty__actions")).toBeNull();
  });

  it("the icon slot replaces the ToolIcon", () => {
    const el = empty({ icon: "pr", line: "x" }, { icon: () => h("svg", { class: "bell" }) });
    expect(el.querySelector(".ws-empty__icon .bell")).not.toBeNull();
    expect(el.querySelector(".tool-icon")).toBeNull();
  });

  it("the detail slot sits between the sentence and the actions", () => {
    const el = empty(
      { icon: "pr", line: "x" },
      { detail: () => h("code", { class: "d" }, "/p"), default: () => h("button", "Go") },
    );
    const kids = Array.from((el.firstElementChild as HTMLElement).children);
    expect(kids.map((k) => k.className)).toEqual(["ws-empty__icon", "ws-empty__line", "d", "ws-empty__actions"]);
  });

  it("role status only when asked", () => {
    expect(empty({ icon: "pr", line: "x" }).firstElementChild!.hasAttribute("role")).toBe(false);
    app?.unmount(); host?.remove();
    expect(empty({ icon: "pr", line: "x", role: "status" }).firstElementChild!.getAttribute("role")).toBe("status");
  });

  it("a caller's class lands on the root", () => {
    const el = mount(() => h(WorkspaceEmpty as Component, { class: "ws-pr__state", line: "x" }));
    const root = el.firstElementChild as HTMLElement;
    expect(root.classList.contains("ws-empty")).toBe(true);
    expect(root.classList.contains("ws-pr__state")).toBe(true);
  });
});

describe("WorkspaceEmpty source", () => {
  const sfc = readFileSync(resolve(__dirname, "../WorkspaceEmpty.vue"), "utf8");
  const style = strip(sfc.slice(sfc.indexOf("<style")));

  it("the icon tile uses the accent variables and the row radius", () => {
    const body = ruleBodies(style, ".ws-empty__icon");
    expect(body).toContain("var(--ws-accent-soft)");
    expect(body).toContain("var(--ws-empty-icon)");
    expect(body).toContain("var(--ws-radius-row)");
  });

  it("no --color- token, pill, transition or animation", () => {
    expect(style).not.toMatch(/--color-/);
    expect(style).not.toMatch(/999px|9999px|border-radius:\s*50%/);
    expect(style).not.toMatch(/transition|animation/);
  });
});
