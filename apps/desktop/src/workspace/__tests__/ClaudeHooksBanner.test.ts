// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createApp } from "vue";
import ClaudeHooksBanner from "../ClaudeHooksBanner.vue";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";
import { tw } from "../../utils/workspaceStrings";
import type { ClaudeHooksStatus } from "../../utils/backend-agent";

const status = (state: ClaudeHooksStatus["state"]): ClaudeHooksStatus => ({ state, path: "/h/settings.json", planned: { hooks: {} } });

function render(props: Record<string, unknown>) {
  const host = document.createElement("div");
  const app = createApp(ClaudeHooksBanner, props);
  app.mount(host);
  return { host, app };
}

describe("ClaudeHooksBanner", () => {
  it("offers Install, Not now and Never before the install", () => {
    const { host, app } = render({ status: status("absent") });
    expect(host.textContent).toContain(tw("hooks.banner"));
    expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual([
      tw("hooks.install"),
      tw("hooks.notNow"),
      tw("hooks.never"),
    ]);
    app.unmount();
  });

  it("after the install, says running sessions must be restarted, with a single OK", () => {
    const { host, app } = render({ status: status("installed"), done: true });
    const note = host.querySelector('[role="status"]');
    expect(note?.textContent?.trim()).toBe(tw("hooks.restart"));
    expect(note?.textContent).toMatch(/restart the ones already running/);
    expect([...host.querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual([tw("hooks.ok")]);
    app.unmount();
  });
});

describe("ClaudeHooksBanner — levels and card", () => {
  const levels = (host: HTMLElement) => [...host.querySelectorAll("button")].map((b) => [...b.classList].filter((c) => /^(ws-btn--|btn--)/.test(c)).join(" "));

  it("one primary per state", () => {
    const offer = render({ status: status("absent") });
    expect(levels(offer.host)).toEqual(["ws-btn--primary ws-btn--sm", "ws-btn--secondary ws-btn--sm", "ws-btn--link ws-btn--sm"]);
    offer.app.unmount();
    const done = render({ status: status("installed"), done: true });
    expect(levels(done.host)).toEqual(["ws-btn--primary ws-btn--sm"]);
    expect(done.host.querySelector(".ws-hooks__ok")).not.toBeNull();
    done.app.unmount();
  });

  it("is an inset card on workspace variables", () => {
    const sfc = readFileSync(resolve(__dirname, "../ClaudeHooksBanner.vue"), "utf-8");
    const style = strip(sfc.slice(sfc.indexOf("<style scoped>") + 14));
    const card = ruleBodies(style, ".ws-hooks");
    expect(card).toContain("var(--ws-inset)");
    expect(card).toContain("var(--ws-radius-frame)");
    expect(card).toContain("margin: 0 24px 12px");
    expect(style).not.toContain("--color-");
  });
});
