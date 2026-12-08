// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { createApp, h, type App } from "vue";
import GitWandIllustration from "../GitWandIllustration.vue";
import EmptyState from "../EmptyState.vue";

let app: App | null = null;

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

function mount(render: () => ReturnType<typeof h>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render });
  app.mount(host);
}

describe("GitWandIllustration", () => {
  it("renders the logo svg at the given width with the 300x120 viewBox", () => {
    mount(() => h(GitWandIllustration, { width: 100 }));
    const svg = document.querySelector("svg.gw-illustration")!;
    expect(svg.getAttribute("viewBox")).toBe("0 0 300 120");
    expect(svg.getAttribute("width")).toBe("100");
    expect(svg.getAttribute("height")).toBe("40");
    expect(svg.getAttribute("aria-hidden")).toBe("true");
  });

  it("defaults to 210 wide, 84 high", () => {
    mount(() => h(GitWandIllustration));
    const svg = document.querySelector("svg.gw-illustration")!;
    expect(svg.getAttribute("width")).toBe("210");
    expect(svg.getAttribute("height")).toBe("84");
  });

  it("EmptyState still renders .gw-illustration inside .empty-visual", () => {
    vi.stubGlobal("__APP_VERSION__", "0.0.0");
    mount(() => h(EmptyState));
    expect(document.querySelector(".empty-visual svg.gw-illustration")).not.toBeNull();
  });
});
