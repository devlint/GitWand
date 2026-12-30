// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import TaskRow from "../TaskRow.vue";
import type { Task } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";

const summary = { live: 0, unread: false, agents: [], status: null, since: null, tabId: null } as const;

function task(over: Partial<Task> = {}): Task {
  return {
    repoPath: "/r",
    path: "/r.worktrees/fix-pdf-export",
    branch: "task/fix-pdf-export",
    head: "abcdef0123",
    isMain: false,
    isLocked: false,
    error: null,
    id: "t1",
    name: "Fix PDF export",
    owned: true,
    dismissedPr: null,
    ...over,
  };
}

let app: App | null = null;
let host: HTMLElement;
/** What each element's v-tooltip was given. */
let tooltips: Map<Element, unknown>;

function render(t: Task, controls?: { interrupt: number; stop: number }) {
  host = document.createElement("div");
  document.body.appendChild(host);
  tooltips = new Map();
  const events: Array<[string, ...unknown[]]> = [];
  app = createApp({
    render: () =>
      h(TaskRow, {
        task: t,
        selected: false,
        summary,
        now: 0,
        controls,
        onSelect: () => events.push(["select"]),
        onRename: (name: string | null) => events.push(["rename", name]),
        onArchive: () => events.push(["archive"]),
        onRunAction: () => events.push(["runAction"]),
        onInterruptAgents: () => events.push(["interruptAgents"]),
        onStopAgents: () => events.push(["stopAgents"]),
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

const q = <T extends Element = HTMLElement>(sel: string) => host.querySelector<T & HTMLElement>(sel);
const items = () => [...host.querySelectorAll<HTMLElement>('[role="menuitem"]')];

async function openMenu() {
  q(".ws-row__more")!.click();
  await nextTick();
}

function key(el: Element, k: string) {
  el.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
}

describe("TaskRow name and actions", () => {
  it("offers Interrupt and Stop only when there is an agent for each, with their count", async () => {
    const events = render(task(), { interrupt: 1, stop: 2 });
    await openMenu();
    expect(q('[data-action="interrupt"]')!.textContent!.trim()).toBe("Interrupt the agent");
    expect(q('[data-action="stop"]')!.textContent!.trim()).toBe("Stop 2 agents");
    q('[data-action="interrupt"]')!.click();
    await nextTick();
    await openMenu();
    q('[data-action="stop"]')!.click();
    expect(events).toEqual([["interruptAgents"], ["stopAgents"]]);
    app?.unmount();
    host.remove();
    render(task(), { interrupt: 0, stop: 0 });
    await openMenu();
    expect(q('[data-action="interrupt"]')).toBeNull();
    expect(q('[data-action="stop"]')).toBeNull();
  });

  it("row_shows_name_and_branch_only_when_they_differ", async () => {
    render(task());
    expect(q(".ws-row__label")!.textContent).toBe("Fix PDF export");
    expect(q(".ws-row__branch")).toBeNull();
    app!.unmount();
    host.remove();

    render(task({ name: "Export to PDF" }));
    expect(q(".ws-row__label")!.textContent).toBe("Export to PDF");
    expect(q(".ws-row__branch")!.textContent).toBe("task/fix-pdf-export");
    app!.unmount();
    host.remove();

    render(task({ name: null }));
    expect(q(".ws-row__label")!.textContent).toBe("task/fix-pdf-export");
    expect(q(".ws-row__branch")).toBeNull();
  });

  it("selects on a click on the row, not on the actions button", async () => {
    const events = render(task());
    q<HTMLButtonElement>(".ws-row")!.click();
    await openMenu();
    expect(events).toEqual([["select"]]);
  });

  it("the actions button is a menu button: aria, arrows, Escape back to it", async () => {
    render(task());
    const more = q(".ws-row__more")!;
    expect(more.getAttribute("aria-haspopup")).toBe("menu");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(more.getAttribute("aria-label")).toBe(tw("row.actions"));
    await openMenu();
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const menu = q('[role="menu"]')!;
    expect(more.getAttribute("aria-controls")).toBe(menu.id);
    expect(items().map((i) => i.textContent?.trim())).toEqual([tw("row.rename"), tw("action.menuItem"), tw("row.archive")]);
    expect(document.activeElement).toBe(items()[0]);
    key(menu, "ArrowDown");
    expect(document.activeElement).toBe(items()[1]);
    key(menu, "ArrowDown");
    key(menu, "ArrowDown");
    expect(document.activeElement).toBe(items()[0]);
    key(menu, "Escape");
    await nextTick();
    expect(q('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("Run an Action sits after Rename, emits runAction and closes the menu", async () => {
    const events = render(task());
    await openMenu();
    const item = q('[data-action="run-action"]')!;
    expect(items()[1]).toBe(item);
    expect(item.textContent!.trim()).toBe(tw("action.menuItem"));
    item.click();
    await nextTick();
    expect(events).toEqual([["runAction"]]);
    expect(q('[role="menu"]')).toBeNull();
  });

  it("the main task's menu has no Run an Action", async () => {
    render(task({ isMain: true }));
    await openMenu();
    expect(q('[data-action="run-action"]')).toBeNull();
  });

  it("opens the same menu on a right click", async () => {
    render(task());
    q(".ws-row")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(items()).toHaveLength(3);
  });

  it("rename_saves_on_enter_cancels_on_escape_clears_when_empty", async () => {
    const events = render(task());
    await openMenu();
    items()[0].click();
    await nextTick();
    let input = q<HTMLInputElement>(".ws-row__rename")!;
    expect(input.value).toBe("Fix PDF export");
    expect(document.activeElement).toBe(input);

    // Escape: nothing saved, the row is back.
    input.value = "Other";
    input.dispatchEvent(new Event("input"));
    key(input, "Escape");
    await nextTick();
    expect(q(".ws-row__rename")).toBeNull();
    expect(events).toEqual([]);

    // Enter: saved, trimmed.
    await openMenu();
    items()[0].click();
    await nextTick();
    input = q<HTMLInputElement>(".ws-row__rename")!;
    input.value = "  Export to PDF ";
    input.dispatchEvent(new Event("input"));
    key(input, "Enter");
    await nextTick();
    expect(events).toEqual([["rename", "Export to PDF"]]);
    expect(q(".ws-row__rename")).toBeNull();

    // Empty: the name is cleared.
    await openMenu();
    items()[0].click();
    await nextTick();
    input = q<HTMLInputElement>(".ws-row__rename")!;
    input.value = "   ";
    input.dispatchEvent(new Event("input"));
    key(input, "Enter");
    await nextTick();
    expect(events).toEqual([["rename", "Export to PDF"], ["rename", null]]);
  });

  it("leaving the rename field saves what was typed", async () => {
    const events = render(task());
    await openMenu();
    items()[0].click();
    await nextTick();
    const input = q<HTMLInputElement>(".ws-row__rename")!;
    input.value = "Export to PDF";
    input.dispatchEvent(new Event("input"));
    input.dispatchEvent(new FocusEvent("blur"));
    await nextTick();
    expect(events).toEqual([["rename", "Export to PDF"]]);
    expect(q(".ws-row__rename")).toBeNull();
  });

  it("Escape then leaving the field saves nothing", async () => {
    const events = render(task());
    await openMenu();
    items()[0].click();
    await nextTick();
    const input = q<HTMLInputElement>(".ws-row__rename")!;
    input.value = "Other";
    input.dispatchEvent(new Event("input"));
    key(input, "Escape");
    // The blur the field's removal (or a click elsewhere) sends right after.
    input.dispatchEvent(new FocusEvent("blur"));
    await nextTick();
    expect(events).toEqual([]);
    expect(q(".ws-row__rename")).toBeNull();
  });

  it("a label cut by the ellipsis is given in full by the row's tooltip; an error wins", async () => {
    render(task({ name: "A very long task name that the sidebar cuts" }));
    const row = q(".ws-row")!;
    const tip = tooltips.get(row) as { text: string; when: (el: HTMLElement) => boolean };
    expect(tip.text).toBe("A very long task name that the sidebar cuts");
    const label = row.querySelector<HTMLElement>(".ws-row__label")!;
    Object.defineProperties(label, { scrollWidth: { value: 300, configurable: true }, clientWidth: { value: 120, configurable: true } });
    expect(tip.when(row)).toBe(true);
    Object.defineProperties(label, { scrollWidth: { value: 100 } });
    expect(tip.when(row)).toBe(false);
    app!.unmount();
    host.remove();
    render(task({ error: "listing failed" }));
    expect(tooltips.get(q(".ws-row")!)).toBe("listing failed");
  });

  it("the actions button has room of its own at the row's end", () => {
    render(task());
    expect(q(".ws-row-wrap")!.classList.contains("ws-row-wrap--actions")).toBe(true);
    app!.unmount();
    host.remove();
    render(task({ id: null }));
    expect(q(".ws-row-wrap")!.classList.contains("ws-row-wrap--actions")).toBe(false);
  });

  it("archive emits archive", async () => {
    const events = render(task());
    await openMenu();
    items()[2].click();
    await nextTick();
    expect(events).toEqual([["archive"]]);
    expect(q('[role="menu"]')).toBeNull();
  });

  it("archive_is_absent_on_the_main_checkout_and_in_fallback_mode", async () => {
    render(task({ isMain: true, path: "/r", branch: "main", name: null }));
    await openMenu();
    expect(items().map((i) => i.textContent?.trim())).toEqual([tw("row.rename")]);
    app!.unmount();
    host.remove();

    // No id (the registry could not be read): no rename, no archive, no menu.
    render(task({ id: null, name: null }));
    expect(q(".ws-row__more")).toBeNull();
    q(".ws-row")!.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    await nextTick();
    expect(items()).toHaveLength(0);
  });
});
