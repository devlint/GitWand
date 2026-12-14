// @vitest-environment jsdom
import { describe, it, expect, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, type App } from "vue";
import SessionStatusBar from "../SessionStatusBar.vue";
import { tw } from "../../utils/workspaceStrings";
import type { StatusChips } from "../sessionChrome";

let app: App | null = null;
const host = document.createElement("div");
document.body.appendChild(host);
afterEach(() => {
  app?.unmount();
  app = null;
  host.innerHTML = "";
});
/** What each element's v-tooltip was given. */
const tooltips = new Map<Element, unknown>();
function mount(chips: StatusChips, onRestore?: () => void, restoreOpens?: boolean) {
  app = createApp(SessionStatusBar, { chips, onRestore, ...(restoreOpens === undefined ? {} : { restoreOpens }) });
  app.directive("tooltip", {
    mounted: (el, b) => void tooltips.set(el, b.value),
    updated: (el, b) => void tooltips.set(el, b.value),
  });
  app.mount(host);
  return host.querySelector<HTMLElement>(".ws-statusbar")!;
}

describe("SessionStatusBar", () => {
  it("the agent chip shows icon, name and status", () => {
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "Working" }, restorePoints: null });
    const chip = bar.querySelector(".ws-statusbar__agent")!;
    expect(chip.classList.contains("ws-statusbar__chip")).toBe(true);
    expect(chip.querySelector("svg")).not.toBeNull();
    expect(chip.textContent).toContain("Claude Code");
    expect(chip.querySelector(".ws-statusbar__status")!.textContent).toBe("· Working");
  });

  it("hides the separator dot and the icon from screen readers", () => {
    for (const type of ["claude", "codex", "opencode", "antigravity"] as const) {
      const bar = mount({ agent: { type, name: "N", status: "Working" }, restorePoints: null });
      expect(bar.querySelector(".ws-statusbar__status > span")!.getAttribute("aria-hidden")).toBe("true");
      expect(bar.querySelector(".ws-statusbar__agent")!.firstElementChild!.getAttribute("aria-hidden")).toBe("true");
      app?.unmount();
      host.innerHTML = "";
    }
  });

  it("leaves the status out when there is none", () => {
    const bar = mount({ agent: { type: "codex", name: "Codex", status: "" }, restorePoints: null });
    expect(bar.querySelector(".ws-statusbar__status")).toBeNull();
  });

  it("never offers model, context, pause or stop", () => {
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "Working" }, restorePoints: null });
    expect(bar.querySelector("button")).toBeNull();
    expect(bar.children.length).toBe(1);
    expect(bar.textContent!.replace(/\s+/g, " ").trim()).toBe("Claude Code· Working");
  });

  it("the bar is a labelled group", () => {
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "" }, restorePoints: null });
    expect(bar.getAttribute("role")).toBe("group");
    expect(bar.getAttribute("aria-label")).toBe(tw("statusBar.label"));
    expect(tw("statusBar.label")).toBe("Session status");
  });

  it("source: chips take the small radius, never a pill", () => {
    const src = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8");
    const style = src.slice(src.indexOf("<style"));
    const chip = style.match(/\.ws-statusbar__chip \{([^}]*)\}/)![1];
    expect(chip).toMatch(/border-radius:\s*var\(--ws-radius-sm\)/);
    expect(style).not.toMatch(/--radius-pill|9999px/);
  });

  it("the chip opens the restore view and says how many", () => {
    let opened = 0;
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "" }, restorePoints: 3 }, () => opened++);
    const chip = bar.querySelector<HTMLButtonElement>("button.ws-statusbar__restore")!;
    expect(chip.type).toBe("button");
    expect(chip.classList.contains("ws-statusbar__chip")).toBe(true);
    expect(chip.getAttribute("aria-label")).toBe("3 restore points, show");
    expect(chip.querySelector("svg")).not.toBeNull();
    expect(chip.textContent).toContain("3");
    chip.click();
    expect(opened).toBe(1);
    const one = mount({ agent: null, restorePoints: 1 });
    expect(one.querySelector(".ws-statusbar__restore")!.getAttribute("aria-label")).toBe("1 restore point, show");
  });

  it("the restore view able to open: the chip is a button (explicitly)", () => {
    let opened = 0;
    const bar = mount({ agent: null, restorePoints: 2 }, () => opened++, true);
    const chip = bar.querySelector<HTMLButtonElement>("button.ws-statusbar__restore")!;
    expect(chip).not.toBeNull();
    expect(chip.classList.contains("ws-statusbar__restore--static")).toBe(false);
    expect(tooltips.get(chip)).toBe("2 restore points, show");
    chip.click();
    expect(opened).toBe(1);
  });

  it("the restore view unable to open (rail disabled): the count is plain text, never a dead button", () => {
    let opened = 0;
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "" }, restorePoints: 3 }, () => opened++, false);
    expect(bar.querySelector("button")).toBeNull();
    const chip = bar.querySelector<HTMLElement>(".ws-statusbar__restore")!;
    expect(chip.tagName).toBe("SPAN");
    // The same look: the chip classes, the icon and the count.
    expect([...chip.classList]).toEqual(expect.arrayContaining(["ws-statusbar__chip", "ws-statusbar__restore", "ws-statusbar__restore--static"]));
    expect(chip.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(chip.querySelector('span[aria-hidden="true"]')!.textContent).toBe("3");
    // Not interactive: no tab stop, no role, no "show" in what it says.
    expect(chip.hasAttribute("tabindex")).toBe(false);
    expect(chip.hasAttribute("role")).toBe(false);
    expect(chip.querySelector(".ws-statusbar__sr")!.textContent).toBe("3 restore points");
    // The same hover hint as the button, without its "show".
    expect(tooltips.get(chip)).toBe("3 restore points");
    chip.click();
    expect(opened).toBe(0);
    const one = mount({ agent: null, restorePoints: 1 }, undefined, false);
    expect(one.querySelector(".ws-statusbar__sr")!.textContent).toBe("1 restore point");
  });

  it("source: only the button chip takes the pointer and the hover colour", () => {
    const style = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
    const css = style.slice(style.indexOf("<style"));
    expect(css).toMatch(/\nbutton\.ws-statusbar__restore \{[^}]*cursor:\s*pointer;/);
    expect(css).toMatch(/\nbutton\.ws-statusbar__restore:hover \{/);
    expect(css).not.toMatch(/\n\.ws-statusbar__restore:hover/);
    expect(css.match(/\n\.ws-statusbar__restore \{([^}]*)\}/)![1]).not.toMatch(/cursor/);
    expect(css).toMatch(/\n\.ws-statusbar__restore--static \{[^}]*cursor:\s*default;/);
  });

  it("source: WorkspaceBody lets the chip open the view only while the rail is enabled", () => {
    const body = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf-8");
    const tag = body.match(/<SessionStatusBar[\s\S]*?\/>/)![0];
    expect(tag).toMatch(/:restore-opens="railState\.disabledReason === null"/);
    expect(tag).toMatch(/@restore="showRestoreView"/);
  });

  it("with a count and a shell tab, the bar shows the restore chip alone", () => {
    const bar = mount({ agent: null, restorePoints: 2 });
    expect(bar.querySelector(".ws-statusbar__agent")).toBeNull();
    expect(bar.children.length).toBe(1);
    expect(bar.querySelector(".ws-statusbar__restore")).not.toBeNull();
  });

  it("no chip without a count", () => {
    const bar = mount({ agent: { type: "claude", name: "C", status: "" }, restorePoints: null });
    expect(bar.querySelector(".ws-statusbar__restore")).toBeNull();
  });

  it("source: the button chip has a focus ring, and only the button", () => {
    const src = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8");
    const css = src.slice(src.indexOf("<style"));
    expect(css).toMatch(/\nbutton\.ws-statusbar__restore:focus-visible \{/);
    expect(css).not.toMatch(/\n\.ws-statusbar__restore(?:--static)?:focus-visible/);
  });
});
