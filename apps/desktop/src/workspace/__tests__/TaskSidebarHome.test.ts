// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createApp, h } from "vue";
import TaskSidebar from "../TaskSidebar.vue";
import { IS_MAC } from "../../utils/platform";
import { tw, twCount, twJoin } from "../../utils/workspaceStrings";

const repo = { repoPath: "/r1", name: "r1", tasks: [], showsArchive: false, archived: [] };

function render(over: { homeShown?: boolean; homeCount?: number; groups?: unknown[] } = {}) {
  const host = document.createElement("div");
  const events: string[] = [];
  let tip = "";
  const app = createApp({
    render: () =>
      h(TaskSidebar, {
        groups: [repo],
        selected: null,
        selectedRepo: null,
        loading: [],
        summaries: {},
        waitingFirst: false,
        now: 0,
        requestCount: 1,
        activityUnread: 0,
        homeShown: false,
        homeCount: 0,
        ...over,
        onHome: () => events.push("home"),
      } as never),
  });
  app.directive("tooltip", {
    mounted(el: HTMLElement, binding) {
      if (el.classList.contains("ws-sidebar__home")) tip = binding.value as string;
    },
  });
  app.mount(host);
  const button = host.querySelector<HTMLButtonElement>(".ws-sidebar__home")!;
  return { host, button, events, tip: () => tip, unmount: () => app.unmount() };
}

describe("TaskSidebar Home row", () => {
  it("row is first in the tools, before Requests", () => {
    const { host, button, tip, unmount } = render();
    expect(host.querySelector(".ws-sidebar__tools")!.firstElementChild).toBe(button);
    expect(button.nextElementSibling?.classList.contains("ws-sidebar__requests")).toBe(true);
    expect(button.textContent?.trim()).toBe(tw("home.row"));
    expect(tip()).toBe(tw("home.rowTip", IS_MAC ? "⌘0" : "Ctrl+0"));
    unmount();
  });

  it("is not drawn with no repository open", () => {
    const { button, unmount } = render({ groups: [] });
    expect(button).toBeNull();
    unmount();
  });

  it("is the current page while the home shows", () => {
    const off = render();
    expect(off.button.hasAttribute("aria-current")).toBe(false);
    off.unmount();
    const on = render({ homeShown: true });
    expect(on.button.getAttribute("aria-current")).toBe("page");
    on.unmount();
  });

  it("badge shows the count, 99+ above 99, none at 0; the label says it in words", () => {
    const none = render();
    expect(none.button.querySelector(".ws-sidebar__home-badge")).toBeNull();
    expect(none.button.hasAttribute("aria-label")).toBe(false);
    none.unmount();
    for (const [count, shown] of [[1, "1"], [3, "3"], [99, "99"], [120, "99+"]] as const) {
      const r = render({ homeCount: count });
      const badge = r.button.querySelector(".ws-sidebar__home-badge")!;
      expect(badge.textContent?.trim()).toBe(shown);
      expect(badge.getAttribute("aria-hidden")).toBe("true");
      expect(r.button.getAttribute("aria-label")).toBe(twJoin([tw("home.row"), twCount(count, "home.countOne", "home.countOther")]));
      r.unmount();
    }
  });

  it("click emits home", () => {
    const { button, events, unmount } = render();
    button.click();
    expect(events).toEqual(["home"]);
    unmount();
  });
});
