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
function mount(chips: StatusChips, onRestore?: () => void) {
  app = createApp(SessionStatusBar, { chips, onRestore });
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

  it("source: the chip has a focus ring", () => {
    const src = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8");
    expect(src).toMatch(/\.ws-statusbar__restore:focus-visible/);
  });
});
