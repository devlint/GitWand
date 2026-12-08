// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import ToolIcon from "../ToolIcon.vue";
import SearchPalette from "../../header/SearchPalette.vue";
import { TOOL_ICONS, type ToolIconName } from "../toolIcons";
import { workspacePaletteActions } from "../../../workspace/workspacePalette";

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

function render(props: { name: ToolIconName; size?: number }): SVGElement {
  const host = document.createElement("div");
  app = createApp({ render: () => h(ToolIcon, props) });
  app.mount(host);
  return host.querySelector("svg")!;
}

describe("ToolIcon", () => {
  it("renders one path per entry of TOOL_ICONS[name]", () => {
    const svg = render({ name: "worktree" });
    expect(svg.querySelectorAll("path")).toHaveLength(TOOL_ICONS.worktree.length);
  });

  it("is aria-hidden", () => {
    const svg = render({ name: "stash", size: 20 });
    expect(svg.getAttribute("aria-hidden")).toBe("true");
    expect(svg.getAttribute("width")).toBe("20");
  });

  it("every ToolIconName has at least one path", () => {
    for (const name of Object.keys(TOOL_ICONS) as ToolIconName[]) {
      expect(TOOL_ICONS[name].length, name).toBeGreaterThan(0);
    }
  });

  it("worktrees and submodules have distinct glyphs (v3's)", () => {
    expect(TOOL_ICONS.submodule).not.toEqual(TOOL_ICONS.worktree);
    // v3's submodule: a square in a square.
    expect(TOOL_ICONS.submodule).toHaveLength(2);
  });

  it("each workspace palette row renders the icon it names", async () => {
    const actions = workspacePaletteActions({
      rail: { disabledReason: null, issueAvailable: true, releaseNotesAvailable: true },
      hasTask: true,
      hasRepo: true,
      label: (id) => `L:${id}`,
    });
    const host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({ render: () => h(SearchPalette, { branches: [], commits: [], actions }) });
    app.mount(host);
    await vi.dynamicImportSettled();
    await nextTick();
    const rows = Array.from(document.querySelectorAll(".palette-item"));
    expect(rows).toHaveLength(actions.length);
    for (const a of actions) {
      const row = rows.find((r) => r.querySelector(".palette-item-label")?.textContent?.trim() === a.label)!;
      expect(row, a.id).toBeDefined();
      const paths = Array.from(row.querySelectorAll("svg.tool-icon path")).map((p) => p.getAttribute("d"));
      expect(paths, a.id).toEqual([...TOOL_ICONS[a.icon!]]);
    }
  });
});
