// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import ArchivedSection from "../ArchivedSection.vue";
import type { ArchivedTask } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";

const NOW = Math.floor(Date.now() / 1000);
const hidden: ArchivedTask = { id: "h", path: "/x/other-tool", name: null, archivedAt: NOW - 3600, removed: false, snapshotId: null };
const removed: ArchivedTask = { id: "d", path: "/x/done", name: "Done", archivedAt: NOW, removed: true, snapshotId: "s1" };
const gone: ArchivedTask = { id: "g", path: "/x/gone", name: "Gone", archivedAt: null, removed: true, snapshotId: null };

let app: App | null = null;
let host: HTMLElement;

function render(failed: string[] = []) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const events: Array<[string, string]> = [];
  app = createApp({
    render: () =>
      h(ArchivedSection, {
        archived: [hidden, removed, gone],
        failed: new Set(failed),
        busy: new Set<string>(),
        onRestore: (a: ArchivedTask) => events.push(["restore", a.id]),
        onForget: (a: ArchivedTask) => events.push(["forget", a.id]),
      } as never),
  });
  app.directive("tooltip", {});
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
    for (const id of ["h", "d"]) {
      const buttons = [...item(id).querySelectorAll("button")].map((b) => b.textContent?.trim());
      expect(buttons).toEqual([tw("archived.restore")]);
    }
    // Each button is described by its task's name.
    for (const id of ["h", "d", "g"]) {
      const name = item(id).querySelector(".ws-archived__name")!;
      expect(name.id).not.toBe("");
      expect(item(id).querySelector("button")!.getAttribute("aria-describedby")).toBe(name.id);
    }
    item("h").querySelector("button")!.click();
    item("d").querySelector("button")!.click();
    expect(events).toEqual([["restore", "h"], ["restore", "d"]]);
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
});
