// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import ToolRail from "../ToolRail.vue";
import type { RailAction, RailState } from "../toolRail";

let app: App | null = null;
let tooltips: Map<Element, unknown>;

function mount(state: RailState, events: Array<[string, ...unknown[]]> = []) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  tooltips = new Map();
  app = createApp({
    render: () =>
      h(ToolRail, {
        state,
        labelOf: (a: RailAction) => `L-${a}`,
        onRun: (a: RailAction) => events.push(["run", a]),
        onPalette: () => events.push(["palette"]),
      } as never),
  });
  app.directive("tooltip", { mounted: (el, b) => void tooltips.set(el, b.value) });
  app.mount(host);
  return Array.from(host.querySelectorAll("button"));
}

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

const open: RailState = { disabledReason: null, issueAvailable: true };

describe("ToolRail", () => {
  it("emits run with the action on click", () => {
    const events: Array<[string, ...unknown[]]> = [];
    const b = mount(open, events);
    b[1].click();
    expect(events).toEqual([["run", "tags"]]);
  });

  it("disabled with a reason when the task has an error", () => {
    const b = mount({ disabledReason: "worktree unreadable", issueAvailable: true });
    const actions = b.slice(0, -1);
    expect(actions).toHaveLength(6);
    for (const el of actions) {
      expect(el.disabled).toBe(true);
      expect(String(tooltips.get(el))).toContain("worktree unreadable");
      expect(String(tooltips.get(el))).toContain("L-");
    }
    expect(b[b.length - 1].disabled).toBe(false);
  });

  it("arrow keys move focus, one tab stop", async () => {
    const b = mount(open);
    expect(b.filter((el) => el.tabIndex === 0)).toHaveLength(1);
    b[0].focus();
    b[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    expect(document.activeElement).toBe(b[1]);
    b[1].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
    expect(document.activeElement).toBe(b[0]);
    b[0].dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    expect(document.activeElement).toBe(b[b.length - 1]);
    b[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    expect(document.activeElement).toBe(b[0]);
    await nextTick();
    expect(b.filter((el) => el.tabIndex === 0)).toHaveLength(1);
  });

  it("search button emits palette", () => {
    const events: Array<[string, ...unknown[]]> = [];
    const b = mount(open, events);
    b[b.length - 1].click();
    expect(events).toEqual([["palette"]]);
  });
});
