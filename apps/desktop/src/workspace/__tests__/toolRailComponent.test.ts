// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import ToolRail from "../ToolRail.vue";
import type { RailAction, RailState } from "../toolRail";
import { IS_MAC } from "../../utils/platform";

let app: App | null = null;
let tooltips: Map<Element, unknown>;

const stateRef = ref<RailState>({ disabledReason: null, issueAvailable: true, releaseNotesAvailable: true });

function mount(state: RailState, events: Array<[string, ...unknown[]]> = []) {
  stateRef.value = state;
  const host = document.createElement("div");
  document.body.appendChild(host);
  tooltips = new Map();
  app = createApp({
    render: () =>
      h(ToolRail, {
        state: stateRef.value,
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

const open: RailState = { disabledReason: null, issueAvailable: true, releaseNotesAvailable: true };

describe("ToolRail", () => {
  it("emits run with the action on click", () => {
    const events: Array<[string, ...unknown[]]> = [];
    const b = mount(open, events);
    b[1].click();
    expect(events).toEqual([["run", "tags"]]);
  });

  it("disabled with a reason when the task has an error", () => {
    const b = mount({ disabledReason: "worktree unreadable", issueAvailable: true, releaseNotesAvailable: true });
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

  it("search tooltip shows the palette shortcut", () => {
    const b = mount(open);
    const search = b[b.length - 1];
    const keys = IS_MAC ? "⌘K" : "Ctrl+K";
    expect(String(tooltips.get(search))).toContain(keys);
    expect(search.getAttribute("aria-label")).not.toContain(keys);
    expect(search.getAttribute("aria-keyshortcuts")).toBe(IS_MAC ? "Meta+K" : "Control+K");
  });

  it("search button emits palette", () => {
    const events: Array<[string, ...unknown[]]> = [];
    const b = mount(open, events);
    b[b.length - 1].click();
    expect(events).toEqual([["palette"]]);
  });

  const key = (b: HTMLButtonElement, k: string) =>
    b.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  const stops = (b: HTMLButtonElement[]) => b.filter((el) => el.tabIndex === 0);

  it("when every action is disabled, search holds the only tab stop and keys never move it to a disabled button", () => {
    const b = mount({ disabledReason: "no", issueAvailable: true, releaseNotesAvailable: true });
    const search = b[b.length - 1];
    expect(stops(b)).toEqual([search]);
    search.focus();
    for (const k of ["ArrowUp", "Home", "ArrowDown", "End"]) {
      key(search, k);
      expect(stops(b)).toEqual([search]);
      expect(document.activeElement).toBe(search);
    }
  });

  it("keeps exactly one enabled tab stop when the list shrinks under the stop", async () => {
    const b = mount(open);
    b[b.length - 1].focus();
    key(b[b.length - 1], "End");
    stateRef.value = { disabledReason: null, issueAvailable: false, releaseNotesAvailable: true };
    await nextTick();
    const now = Array.from(document.querySelectorAll("button"));
    expect(now).toHaveLength(6);
    expect(stops(now)).toHaveLength(1);
    expect(stops(now)[0].disabled).toBe(false);
  });
});
