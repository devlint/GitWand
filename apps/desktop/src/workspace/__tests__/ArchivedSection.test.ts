// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import ArchivedSection from "../ArchivedSection.vue";
import type { ArchivedTask } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(resolve(__dirname, "../ArchivedSection.vue"), "utf-8");
const style = source.slice(source.indexOf("<style")).replace(/\/\*[\s\S]*?\*\//g, "");
/** The body of the rule whose selector list is exactly `selectors`. */
function ruleOf(...selectors: string[]): string {
  const blocks = [...style.matchAll(/(?:^|\n)([^{}\n][^{}]*)\{([^}]*)\}/g)];
  const hit = blocks.find((b) => b[1].split(",").map((x) => x.trim()).join("|") === selectors.join("|"));
  expect(hit, selectors.join(", ")).toBeDefined();
  return hit![2];
}

const NOW = Math.floor(Date.now() / 1000);
const hidden: ArchivedTask = { id: "h", path: "/x/other-tool", name: null, archivedAt: NOW - 3600, removed: false, snapshotId: null, gone: false };
const removed: ArchivedTask = { id: "d", path: "/x/done", name: "Done", archivedAt: NOW, removed: true, snapshotId: "s1", gone: false };
const gone: ArchivedTask = { id: "g", path: "/x/gone", name: "Gone", archivedAt: null, removed: true, snapshotId: null, gone: false };
const vanished: ArchivedTask = { id: "v", path: "/x/vanished", name: "Vanished", archivedAt: NOW, removed: false, snapshotId: null, gone: true };

let app: App | null = null;
let host: HTMLElement;
/** What each element's v-tooltip was given. */
let tooltips: Map<Element, unknown>;

function render(failed: string[] = [], archived: ArchivedTask[] = [hidden, removed, gone]) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const events: Array<[string, string]> = [];
  tooltips = new Map();
  app = createApp({
    render: () =>
      h(ArchivedSection, {
        archived,
        failed: new Set(failed),
        busy: new Set<string>(),
        onRestore: (a: ArchivedTask) => events.push(["restore", a.id]),
        onForget: (a: ArchivedTask) => events.push(["forget", a.id]),
      } as never),
  });
  app.directive("tooltip", {
    mounted: (el, b) => void tooltips.set(el, b.value),
    updated: (el, b) => void tooltips.set(el, b.value),
  });
  app.mount(host);
  return events;
}

afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

const item = (id: string) => host.querySelector<HTMLElement>(`[data-archived="${id}"]`)!;

describe("ArchivedSection", () => {
  it("is collapsed, its header counts the archived tasks", async () => {
    render();
    const head = host.querySelector<HTMLButtonElement>(".ws-archived__head")!;
    expect(head.textContent?.trim()).toBe(tw("archived.header", 3));
    expect(head.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelectorAll("[data-archived]")).toHaveLength(0);
    head.click();
    await nextTick();
    expect(head.getAttribute("aria-expanded")).toBe("true");
    expect(head.getAttribute("aria-controls")).toBe(host.querySelector(".ws-archived__list")!.id);
    expect(host.querySelectorAll("[data-archived]")).toHaveLength(3);
  });

  it("archived_section_restore_hidden_and_removed: name or folder, date, Restore", async () => {
    const events = render();
    host.querySelector<HTMLButtonElement>(".ws-archived__head")!.click();
    await nextTick();
    expect(item("h").querySelector(".ws-archived__name")!.textContent).toBe("other-tool");
    expect(item("d").querySelector(".ws-archived__name")!.textContent).toBe("Done");
    expect(item("h").querySelector(".ws-archived__date")!.textContent).not.toBe("");
    // Every restorable line offers Restore and Forget.
    for (const id of ["h", "d"]) {
      const buttons = [...item(id).querySelectorAll("button")].map((b) => b.textContent?.trim());
      expect(buttons).toEqual([tw("archived.restore"), tw("archived.forget")]);
    }
    // Each button is described by its task's name.
    for (const id of ["h", "d", "g"]) {
      const name = item(id).querySelector(".ws-archived__name")!;
      expect(name.id).not.toBe("");
      for (const b of item(id).querySelectorAll("button")) expect(b.getAttribute("aria-describedby")).toBe(name.id);
    }
    item("h").querySelector("button")!.click();
    item("d").querySelector("button")!.click();
    item("d").querySelectorAll("button")[1].click();
    expect(events).toEqual([["restore", "h"], ["restore", "d"], ["forget", "d"]]);
  });

  it("a hidden task whose worktree is gone says so and offers Forget only", async () => {
    const events = render([], [vanished]);
    host.querySelector<HTMLButtonElement>(".ws-archived__head")!.click();
    await nextTick();
    expect(item("v").textContent).toContain(tw("archived.worktreeGone"));
    expect([...item("v").querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual([tw("archived.forget")]);
    item("v").querySelector("button")!.click();
    expect(events).toEqual([["forget", "v"]]);
  });

  it("a name cut by the ellipsis is given in full by its tooltip", async () => {
    render();
    host.querySelector<HTMLButtonElement>(".ws-archived__head")!.click();
    await nextTick();
    const name = item("d").querySelector<HTMLElement>(".ws-archived__name")!;
    const tip = tooltips.get(name) as { text: string; when: (el: HTMLElement) => boolean };
    expect(tip.text).toBe("Done");
    const sized = (scroll: number, client: number): HTMLElement =>
      Object.defineProperties(document.createElement("span"), {
        scrollWidth: { value: scroll },
        clientWidth: { value: client },
      });
    expect(tip.when(sized(200, 120))).toBe(true);
    expect(tip.when(sized(80, 120))).toBe(false);
  });

  it("removed_task_without_snapshot_offers_forget_only", async () => {
    const events = render(["h"]);
    host.querySelector<HTMLButtonElement>(".ws-archived__head")!.click();
    await nextTick();
    expect(item("g").textContent).toContain(tw("archived.noSnapshot"));
    expect([...item("g").querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual([tw("archived.forget")]);
    // A failed restore: its message, Forget only.
    expect(item("h").textContent).toContain(tw("archived.restoreFailed"));
    expect([...item("h").querySelectorAll("button")].map((b) => b.textContent?.trim())).toEqual([tw("archived.forget")]);
    item("g").querySelector("button")!.click();
    expect(events).toEqual([["forget", "g"]]);
  });

  it('the header reads "Archived · N"', () => {
    expect(tw("archived.header", 2)).toBe("Archived · 2");
  });

  it("Restore is secondary small, Forget danger small", async () => {
    render();
    host.querySelector<HTMLButtonElement>(".ws-archived__head")!.click();
    await nextTick();
    const [restore, forget] = item("d").querySelectorAll("button");
    expect([...restore.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--secondary", "ws-btn--sm"]));
    expect([...forget.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--danger", "ws-btn--sm"]));
    expect(restore.closest(".ws-archived__actions")).not.toBeNull();
    expect(forget.closest(".ws-archived__actions")).not.toBeNull();
    expect(item("d").querySelector(".ws-archived__node")).not.toBeNull();
  });

  it("the list is a dashed trunk", () => {
    const list = ruleOf(".ws-archived__list");
    expect(list).toMatch(/border-left:\s*2px dashed var\(--ws-trunk\);/);
    expect(list).toMatch(/margin:\s*0 0 0 16px;/);
    expect(list).toMatch(/padding:\s*0 0 0 18px;/);
  });

  it("the actions show on hover and on keyboard focus, never hidden outright", () => {
    const actions = ruleOf(".ws-archived__actions");
    expect(actions).toMatch(/opacity:\s*0;/);
    expect(actions).toMatch(/position:\s*absolute;/);
    expect(actions).toMatch(/position:\s*absolute;/);
    expect(actions).not.toMatch(/visibility|display:\s*none/);
    const shown = ruleOf(".ws-archived__item:hover .ws-archived__actions", ".ws-archived__item:focus-within .ws-archived__actions");
    expect(shown).toMatch(/opacity:\s*1;/);
  });

  it("the node stays on the name line whatever the buttons' height", () => {
    expect(ruleOf(".ws-archived__item")).toMatch(/align-items:\s*flex-start;/);
    const node = ruleOf(".ws-archived__node");
    // Same offset as TaskRow's node: `left` is measured from the padding edge,
    // so the item's own padding does not move it off the trunk.
    expect(node).toMatch(/left:\s*-25px;/);
    expect(node).toMatch(/top:\s*8px;/);
    expect(ruleOf(".ws-archived__name")).toMatch(/line-height:\s*16px;/);
  });

  it("the text starts where a live row's does (10px of left padding)", () => {
    expect(ruleOf(".ws-archived__item")).toMatch(/padding:\s*6px var\(--space-2\) 6px 10px;/);
  });

  it("the actions are always shown where there is no hover", () => {
    const m = style.match(/@media \(hover: none\) \{\s*\.ws-archived__actions \{([^}]*)\}/);
    expect(m).not.toBeNull();
    expect(m![1]).toMatch(/opacity:\s*1;/);
    expect(m![1]).toMatch(/position:\s*static;/);
  });
});
