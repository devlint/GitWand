// @vitest-environment jsdom
import { describe, it, expect } from "vitest";
import { createApp, h } from "vue";
import ToolIcon from "../ToolIcon.vue";
import { TOOL_ICONS, type ToolIconName } from "../toolIcons";

function render(props: { name: ToolIconName; size?: number }): SVGElement {
  const host = document.createElement("div");
  createApp({ render: () => h(ToolIcon, props) }).mount(host);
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
});
