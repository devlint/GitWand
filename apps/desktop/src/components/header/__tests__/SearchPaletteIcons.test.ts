// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import SearchPalette from "../SearchPalette.vue";
import { TOOL_ICONS } from "../../icons/toolIcons";

let app: App | null = null;

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

describe("SearchPalette action icons", () => {
  it("shows the tool icon of an action that has one, the v3 chevron otherwise", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({
      render: () =>
        h(SearchPalette, {
          branches: [],
          commits: [],
          actions: [{ id: "a", label: "A", icon: "stash" }, { id: "b", label: "B" }],
        }),
    });
    app.mount(host);
    // The icon component is loaded lazily.
    await vi.dynamicImportSettled();
    await nextTick();
    const rows = Array.from(document.querySelectorAll(".palette-item"));
    const row = (label: string) => rows.find((r) => r.textContent?.includes(label))!;

    const a = row("A").querySelector("svg")!;
    expect(a.classList.contains("tool-icon")).toBe(true);
    expect(Array.from(a.querySelectorAll("path")).map((p) => p.getAttribute("d"))).toEqual(
      TOOL_ICONS.stash,
    );

    const b = row("B").querySelector("svg")!;
    expect(b.classList.contains("tool-icon")).toBe(false);
    expect(b.classList.contains("palette-item-icon--fallback")).toBe(true);
    expect(b.querySelector("path")!.getAttribute("d")).toBe("M5 3l6 5-6 5");
  });

  it("reserves the icon's slot before the icon has loaded", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({
      render: () =>
        h(SearchPalette, { branches: [], commits: [], actions: [{ id: "a", label: "A", icon: "stash" }] }),
    });
    app.mount(host);
    // Synchronously after mount, before the lazy ToolIcon chunk settles.
    const row = document.querySelector(".palette-item")!;
    const slot = row.firstElementChild!;
    expect(slot.tagName).toBe("SPAN");
    expect(slot.classList.contains("palette-item-icon")).toBe(true);
    expect(slot.querySelector("svg")).toBeNull();
    expect(slot.nextElementSibling?.classList.contains("palette-item-label")).toBe(true);
  });
});
