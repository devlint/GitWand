// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createApp } from "vue";
import ClaudeHooksBanner from "../ClaudeHooksBanner.vue";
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
