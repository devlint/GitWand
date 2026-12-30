// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import ToolRail from "../ToolRail.vue";
import { RAIL_ACTIONS, RAIL_TOP_VIEWS, RAIL_VIEWS, type RailAction, type RailState, type RailView } from "../toolRail";
import { IS_MAC } from "../../utils/platform";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, selectors, strip } from "./cssRules";

const railCss = strip(/<style[^>]*>([\s\S]*?)<\/style>/.exec(readFileSync(resolve(__dirname, "../ToolRail.vue"), "utf8"))?.[1] ?? "");
const decl = (selector: string, prop: string) => {
  const found = [...ruleBodies(railCss, selector).matchAll(new RegExp(`(?:^|[;\\s])${prop}\\s*:\\s*([^;]+)`, "g"))];
  return found[found.length - 1]?.[1].trim().replace(/\s+/g, " ");
};

let app: App | null = null;
type Tip = { text: string; position: string; when: (el: HTMLElement) => boolean };
let tooltips: Map<Element, Tip>;

const stateRef = ref<RailState>({ disabledReason: null, issueAvailable: true, releaseNotesAvailable: true });
const pressedRef = ref<Partial<Record<RailView | RailAction, boolean>>>({});

/** The buttons between the upper views and Help: the six actions, then search. */
function mount(state: RailState, events: Array<[string, ...unknown[]]> = []) {
  return mountAll(state, events).slice(RAIL_TOP_VIEWS.length, -1);
}

function mountAll(
  state: RailState,
  events: Array<[string, ...unknown[]]> = [],
  pressed: Partial<Record<RailView | RailAction, boolean>> = {},
  hasTask = false,
) {
  stateRef.value = state;
  pressedRef.value = pressed;
  const host = document.createElement("div");
  document.body.appendChild(host);
  tooltips = new Map();
  app = createApp({
    render: () =>
      h(ToolRail, {
        state: stateRef.value,
        labelOf: (a: RailAction) => `L-${a}`,
        pressed: pressedRef.value,
        hasTask,
        onView: (v: RailView) => events.push(["view", v]),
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
      expect(tooltips.get(el)!.text).toContain("worktree unreadable");
      expect(tooltips.get(el)!.text).toContain("L-");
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
    expect(tooltips.get(issue)!.text).toContain("L-issue");
    expect(tooltips.get(issue)!.text).toContain(IS_MAC ? "⌘⇧I" : "Ctrl+Alt+I");
    expect(tooltips.get(b[0])!.text).toBe("L-stash");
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
    expect(document.activeElement).toBe(document.querySelector('[data-rail="help"]'));
    b[0].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    // Home is the upper group's first (Git Tree) button, above the actions.
    expect(document.activeElement).toBe(document.querySelector("button"));
    await nextTick();
    expect(Array.from(document.querySelectorAll("button")).filter((el) => el.tabIndex === 0)).toHaveLength(1);
  });

  it("a tooltip shows beside the rail, and only for what the name under the icon leaves out", () => {
    const shows = (el: Element) => tooltips.get(el)!.when(el as HTMLElement);
    const find = (id: string) => document.querySelector(`[data-rail="${id}"]`)!;
    const b = mount(open);
    expect([...tooltips.values()].every((t) => t.position === "left")).toBe(true);
    expect([shows(find("stash")), shows(find("tree"))]).toEqual([false, false]);
    // A shortcut is not in the name.
    expect([shows(find("issue")), shows(b[b.length - 1])]).toEqual([true, true]);
    // No room for the names: the tooltip says them.
    find("stash").querySelector<HTMLElement>(".ws-rail__name")!.style.display = "none";
    expect(shows(find("stash"))).toBe(true);
    app!.unmount();
    document.body.innerHTML = "";
    mount({ ...open, disabledReason: "worktree unreadable" });
    expect(shows(find("stash"))).toBe(true);
  });

  it("search tooltip shows the palette shortcut", () => {
    const b = mount(open);
    const search = b[b.length - 1];
    const keys = IS_MAC ? "⌘K" : "Ctrl+K";
    expect(tooltips.get(search)!.text).toContain(keys);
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
    const all = Array.from(document.querySelectorAll("button"));
    const [tree, pr, restore, guardrails] = all;
    const help = all[all.length - 1];
    key(b[1], "End");
    expect(document.activeElement).toBe(help);
    // Past the end, round to the Git Tree button (disabled too), the other views, then the first action.
    for (const next of [tree, pr, restore, guardrails, b[0]]) {
      key(document.activeElement as HTMLButtonElement, "ArrowDown");
      expect(document.activeElement).toBe(next);
    }
    for (const next of [guardrails, restore, pr, tree, help, search, b[5]]) {
      key(document.activeElement as HTMLButtonElement, "ArrowUp");
      expect(document.activeElement).toBe(next);
    }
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
    expect(now).toHaveLength(RAIL_VIEWS.length + 5 + 1);
    expect(stops(now)).toHaveLength(1);
  });

  describe("the upper group (views)", () => {
    it("the upper group renders the Git Tree, pull request, restore points and guardrails buttons above a separator", () => {
      const all = mountAll(open);
      const tree = all[0];
      expect(tree.getAttribute("aria-label")).toBe("Git Tree");
      expect(tooltips.get(tree)!.text).toBe("Git Tree");
      expect(tree.classList.contains("btn--icon")).toBe(true);
      const pr = all[1];
      expect(pr.getAttribute("aria-label")).toBe("Pull request");
      const restore = all[2];
      expect(restore.getAttribute("aria-label")).toBe("Restore points");
      const guardrails = all[3];
      expect(guardrails.getAttribute("aria-label")).toBe("Guardrails");
      const sep = guardrails.nextElementSibling as HTMLElement;
      expect(sep.getAttribute("role")).toBe("separator");
      expect(sep.nextElementSibling).toBe(all[4]);
      expect(all[4].getAttribute("aria-label")).toBe("L-stash");
    });

    it("Search, then Help, close the rail, pushed to its bottom", () => {
      const all = mountAll(open);
      expect(all[all.length - 2].classList.contains("ws-rail__search")).toBe(true);
      expect(decl(".ws-rail__search", "margin-top")).toBe("auto");
      expect(all[all.length - 1].getAttribute("aria-label")).toBe("Help");
    });

    it("its aria-pressed follows pressed.tree", async () => {
      let tree = mountAll(open)[0];
      expect(tree.getAttribute("aria-pressed")).toBe("false");
      pressedRef.value = { tree: true };
      await nextTick();
      tree = document.querySelector("button")!;
      expect(tree.getAttribute("aria-pressed")).toBe("true");
    });

    it("its aria-pressed follows pressed.pr, and a click emits view \"pr\"", async () => {
      const events: Array<[string, ...unknown[]]> = [];
      const pr = mountAll(open, events, { pr: true })[1];
      expect(pr.getAttribute("aria-pressed")).toBe("true");
      expect(document.querySelector("button")!.getAttribute("aria-pressed")).toBe("false");
      pr.click();
      expect(events).toEqual([["view", "pr"]]);
    });

    it("click emits view \"tree\"", () => {
      const events: Array<[string, ...unknown[]]> = [];
      mountAll(open, events)[0].click();
      expect(events).toEqual([["view", "tree"]]);
    });

    it("disabled reason applies to it too (aria-disabled, no emit)", () => {
      const events: Array<[string, ...unknown[]]> = [];
      const tree = mountAll({ ...open, disabledReason: "no task" }, events)[0];
      expect(tree.disabled).toBe(false);
      expect(tree.getAttribute("aria-disabled")).toBe("true");
      expect(tree.getAttribute("aria-label")).toBe("Git Tree: no task");
      expect(tooltips.get(tree)!.text).toBe("Git Tree: no task");
      tree.click();
      expect(events).toEqual([]);
    });

    it("arrow keys move from the Git Tree button into the actions and back (one tab stop)", async () => {
      const all = mountAll(open);
      expect(stops(all)).toHaveLength(1);
      const [tree, pr, restore, guardrails, stash] = all;
      expect(RAIL_VIEWS).toEqual(["tree", "pr", "restore", "guardrails", "help"]);
      const help = all[all.length - 1];
      tree.focus();
      for (const next of [pr, restore, guardrails, stash]) {
        key(document.activeElement as HTMLButtonElement, "ArrowDown");
        expect(document.activeElement).toBe(next);
      }
      for (const next of [guardrails, restore, pr, tree, help]) {
        key(document.activeElement as HTMLButtonElement, "ArrowUp");
        expect(document.activeElement).toBe(next);
      }
      key(help, "ArrowDown");
      expect(document.activeElement).toBe(tree);
      const search = all[all.length - 2];
      key(search, "Home");
      expect(document.activeElement).toBe(tree);
      await nextTick();
      expect(stops(all)).toEqual([tree]);
    });
  });
  describe("buttons on the ground", () => {
    it("every button is a tile, the icons are 17 px", () => {
      const all = mountAll(open);
      expect(all).toHaveLength(RAIL_VIEWS.length + 6 + 1);
      for (const b of all) {
        expect(b.classList.contains("btn")).toBe(true);
        expect(b.classList.contains("btn--icon")).toBe(true);
        expect(b.classList.contains("ws-rail__tile")).toBe(true);
        expect(b.querySelector("svg.tool-icon")?.getAttribute("width")).toBe("17");
      }
    });

    it("the icon, then its name, in full and part of the accessible one; no badge or count", () => {
      for (const b of mountAll({ ...open, disabledReason: "no" })) {
        expect([...b.children].map((c) => c.tagName.toLowerCase())).toEqual(["svg", "span"]);
        const name = b.textContent!.trim();
        expect(name).not.toBe("");
        expect(b.getAttribute("aria-label")!.startsWith(name)).toBe(true);
      }
    });

    it("a low or narrow window keeps the icons only", () => {
      const media = railCss.slice(railCss.indexOf("@media"));
      expect(media).toMatch(/^@media \(max-height: \d+px\), \(max-width: \d+px\)/);
      expect(media).toMatch(/\.ws-rail__name\s*\{\s*display: none;/);
      expect(media).toMatch(/\.ws-rail\s*\{[^}]*width: 46px;/);
    });

    it("the rail sits on the ground, its buttons bare at rest", () => {
      expect(railCss).toMatch(/\.ws-rail\s*\{[^}]*width: 84px;/);
      expect(railCss).toMatch(/\.ws-rail__tile\s*\{[^}]*width: 76px;/);
      expect(decl(".ws-rail", "background")).toBe("transparent");
      expect(ruleBodies(railCss, ".ws-rail")).not.toMatch(/border-left/);
      expect(decl(".ws-rail__tile", "background")).toBe("transparent");
      expect(decl(".ws-rail__tile", "color")).toBe("var(--ws-rail-icon)");
      expect(decl(".ws-rail__tile", "border-radius")).toBe("var(--ws-radius-btn)");
      const hover = ".ws-rail__tile:hover:not(.btn--disabled)";
      expect(decl(hover, "background")).toBe("var(--ws-rail-tile-hover)");
      expect(decl(hover, "color")).toBe("var(--ws-rail-icon-hover)");
    });

    it("the shown view is filled, listed with its hover, after the hover", () => {
      const on = '.ws-rail__tile[aria-pressed="true"]:not(.btn--disabled)';
      const list = selectors(railCss);
      expect(list).toContain(on);
      expect(list).toContain(on + ":hover");
      expect(list.indexOf(on)).toBeGreaterThan(list.indexOf(".ws-rail__tile:hover:not(.btn--disabled)"));
      expect(decl(on, "background")).toBe("var(--ws-accent)");
      expect(decl(on, "color")).toBe("var(--ws-on-accent)");
    });

    it("disabled is muted by colour, never opacity", () => {
      const d = ".ws-rail__tile.btn--disabled";
      const list = selectors(railCss);
      expect(list).toContain(d + ":hover");
      expect(list.indexOf(d)).toBeGreaterThan(list.indexOf('.ws-rail__tile[aria-pressed="true"]:not(.btn--disabled):hover'));
      expect(decl(d, "opacity")).toBe("1");
      expect(decl(d, "color")).toBe("var(--ws-text-muted)");
      expect(decl(d, "background")).toBe("transparent");
      expect(decl(d, "cursor")).toBe("not-allowed");
    });

    it("no --color- token, no pill, no transition or animation", () => {
      expect(railCss).not.toMatch(/--color-/);
      expect(railCss).not.toMatch(/999|50%/);
      expect(railCss).not.toMatch(/transition|animation/);
    });
  });
});

describe("ToolRail window tiles", () => {
  it("each action tile follows pressed[action]", () => {
    const events: Array<[string, ...unknown[]]> = [];
    const all = mountAll(open, events, { tags: true });
    const tile = (a: string) => all.find((b) => b.getAttribute("data-rail") === a)!;
    expect(tile("tags").getAttribute("aria-pressed")).toBe("true");
    for (const a of RAIL_ACTIONS.filter((x) => x !== "tags")) expect(tile(a).getAttribute("aria-pressed")).toBe("false");
    tile("tags").click();
    expect(events).toEqual([["run", "tags"]]);
  });

  it("every tile names its view or action", () => {
    const all = mountAll(open);
    // Null: Search, neither a view nor a window.
    expect(all.map((b) => b.getAttribute("data-rail"))).toEqual([...RAIL_TOP_VIEWS, ...RAIL_ACTIONS, null, "help"]);
    expect(all[all.length - 2].hasAttribute("aria-pressed")).toBe(false);
  });

  it("the views come first among the pressed buttons", () => {
    mountAll(open, [], { tags: true });
    const first = document.querySelectorAll("button[aria-pressed]")[0];
    expect(first.getAttribute("data-rail")).toBe("tree");
  });

  it("a disabled rail's aria-pressed still follows the prop", () => {
    const all = mountAll({ disabledReason: "no", issueAvailable: true, releaseNotesAvailable: true }, [], { stash: true });
    const stash = all.find((b) => b.getAttribute("data-rail") === "stash")!;
    expect(stash.classList.contains("btn--disabled")).toBe(true);
    expect(stash.getAttribute("aria-pressed")).toBe("true");
  });
});

describe("ToolRail help tile (D1)", () => {
  const help = () => document.querySelector<HTMLButtonElement>('[data-rail="help"]')!;
  const tree = () => document.querySelector<HTMLButtonElement>('[data-rail="tree"]')!;

  it("with a task and an unreadable worktree, Help acts and the tree does not", () => {
    const events: Array<[string, ...unknown[]]> = [];
    mountAll({ ...open, disabledReason: "unreadable" }, events, {}, true);
    expect(help().getAttribute("aria-disabled")).toBeNull();
    expect(help().classList.contains("btn--disabled")).toBe(false);
    help().click();
    expect(events).toEqual([["view", "help"]]);
    expect(tree().getAttribute("aria-disabled")).toBe("true");
    tree().click();
    expect(events).toEqual([["view", "help"]]);
  });

  it("with no task, Help is disabled and names the reason", () => {
    const events: Array<[string, ...unknown[]]> = [];
    mountAll({ ...open, disabledReason: "Select a task…" }, events, {}, false);
    expect(help().getAttribute("aria-disabled")).toBe("true");
    expect(help().getAttribute("aria-label")).toBe("Help: Select a task…");
    help().click();
    expect(events).toEqual([]);
  });

  it("enabled, its name is \"Help\" alone", () => {
    mountAll(open, [], {}, true);
    expect(help().getAttribute("aria-label")).toBe("Help");
  });
});
