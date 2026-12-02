// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createApp, h } from "vue";
import TaskSidebar from "../TaskSidebar.vue";
import { tw } from "../../utils/workspaceStrings";

function render(requestCount: number, requestsOpen = false) {
  const host = document.createElement("div");
  const events: string[] = [];
  const app = createApp({
    render: () =>
      h(TaskSidebar, {
        groups: [],
        selected: null,
        selectedRepo: null,
        loading: [],
        summaries: {},
        waitingFirst: false,
        now: 0,
        requestCount,
        requestsOpen,
        onRequests: () => events.push("requests"),
      } as never),
  });
  app.directive("tooltip", {});
  app.mount(host);
  const button = host.querySelector<HTMLButtonElement>(".ws-sidebar__requests");
  return { button, events, unmount: () => app.unmount() };
}

describe("TaskSidebar Requests button", () => {
  it("is not shown while nothing is pending", () => {
    const { button, unmount } = render(0);
    expect(button).toBeNull();
    unmount();
  });

  it("shows the count and emits requests", () => {
    const { button, events, unmount } = render(2);
    expect(button?.textContent).toContain(tw("perm.requests"));
    expect(button?.querySelector(".ws-sidebar__badge")?.textContent?.trim()).toBe("2");
    button!.click();
    expect(events).toEqual(["requests"]);
    unmount();
  });

  it("says whether the panel it controls is open", () => {
    const closed = render(1, false);
    expect(closed.button?.getAttribute("aria-expanded")).toBe("false");
    expect(closed.button?.getAttribute("aria-controls")).toBe("ws-requests-panel");
    closed.unmount();
    const open = render(1, true);
    expect(open.button?.getAttribute("aria-expanded")).toBe("true");
    open.unmount();
  });
});
