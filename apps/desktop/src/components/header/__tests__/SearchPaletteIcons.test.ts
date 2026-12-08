// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { createApp, h } from "vue";
import SearchPalette from "../SearchPalette.vue";

describe("SearchPalette action icons", () => {
  it("shows the tool icon of an action that has one, and none otherwise", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp({
      render: () =>
        h(SearchPalette, {
          branches: [],
          commits: [],
          actions: [{ id: "a", label: "A", icon: "stash" }, { id: "b", label: "B" }],
        }),
    });
    app.mount(host);
    const rows = Array.from(document.querySelectorAll(".palette-item"));
    const row = (label: string) => rows.find((r) => r.textContent?.includes(label))!;
    expect(row("A").querySelector("svg")).not.toBeNull();
    expect(row("B").querySelector("svg")).toBeNull();
    app.unmount();
  });
});
