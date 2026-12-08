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

  it("disabled with a reason when the task has an error: focusable, announced, not actionable", () => {
    const events: Array<[string, ...unknown[]]> = [];
    const b = mount({ disabledReason: "worktree unreadable", issueAvailable: true, releaseNotesAvailable: true }, events);
    const actions = b.slice(0, -1);
    expect(actions).toHaveLength(6);
    for (const el of actions) {
      // Not the `disabled` attribute: a disabled button takes no hover nor focus, its reason would be unreachable.
      expect(el.disabled).toBe(false);
      expect(el.getAttribute("aria-disabled")).toBe("true");
      expect(String(tooltips.get(el))).toContain("worktree unreadable");
      expect(String(tooltips.get(el))).toContain("L-");
      expect(el.getAttribute("aria-label")).toMatch(/^L-.+: worktree unreadable$/);
      el.click();
    }
    expect(events).toEqual([]);
    const search = b[b.length - 1];
    expect(search.getAttribute("aria-disabled")).toBeNull();
    search.click();
    expect(events).toEqual([["palette"]]);
  });

  it("an enabled action's aria-label is its name alone", () => {
    const b = mount(open);
    expect(b[0].getAttribute("aria-label")).toBe("L-stash");
    expect(b[0].getAttribute("aria-disabled")).toBeNull();
  });

  it("the issue button's tooltip shows its shortcut", () => {
    const b = mount(open);
    const issue = b[4];
    expect(issue.getAttribute("aria-label")).toBe("L-issue");
    expect(String(tooltips.get(issue))).toContain("L-issue");
    expect(String(tooltips.get(issue))).toContain(IS_MAC ? "⌘⇧I" : "Ctrl+Alt+I");
    expect(String(tooltips.get(b[0]))).toBe("L-stash");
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

  it("disabled actions stay in the arrow-key order (APG toolbar), one tab stop", async () => {
    const b = mount({ disabledReason: "no", issueAvailable: true, releaseNotesAvailable: true });
    const search = b[b.length - 1];
    expect(stops(b)).toEqual([search]);
    b[0].focus();
    key(b[0], "ArrowDown");
    expect(document.activeElement).toBe(b[1]);
    key(b[1], "End");
    expect(document.activeElement).toBe(search);
    key(search, "ArrowDown");
    expect(document.activeElement).toBe(b[0]);
    key(b[0], "ArrowUp");
    expect(document.activeElement).toBe(search);
    key(search, "ArrowUp");
    expect(document.activeElement).toBe(b[5]);
    await nextTick();
    // The tab stop follows the focus onto a disabled action: it is reachable.
    expect(stops(b)).toEqual([b[5]]);
  });

  it("keeps exactly one tab stop when the list shrinks under the stop", async () => {
    const b = mount(open);
    b[b.length - 1].focus();
    key(b[b.length - 1], "End");
    stateRef.value = { disabledReason: null, issueAvailable: false, releaseNotesAvailable: true };
    await nextTick();
    const now = Array.from(document.querySelectorAll("button"));
    expect(now).toHaveLength(6);
    expect(stops(now)).toHaveLength(1);
  });
});
