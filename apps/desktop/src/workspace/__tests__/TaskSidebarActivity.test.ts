// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createApp, h } from "vue";
import TaskSidebar from "../TaskSidebar.vue";
import { tw, twCount, twJoin } from "../../utils/workspaceStrings";

function render(activityUnread: number, activityOpen?: boolean) {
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
        requestCount: 0,
        activityUnread,
        activityOpen,
        onActivity: () => events.push("activity"),
      } as never),
  });
  app.directive("tooltip", {});
  app.mount(host);
  const bell = host.querySelector<HTMLButtonElement>(".ws-sidebar__activity");
  const badge = () => bell?.querySelector(".ws-sidebar__activity-badge") ?? null;
  return { bell, badge, events, unmount: () => app.unmount() };
}

describe("TaskSidebar activity bell", () => {
  it("always shows, without a badge at 0", () => {
    const { bell, badge, unmount } = render(0);
    expect(bell).not.toBeNull();
    expect(badge()).toBeNull();
    expect(bell?.getAttribute("aria-label")).toBe(tw("feed.bell"));
    unmount();
  });

  it("shows the unread count, 99+ above 99", () => {
    const three = render(3);
    expect(three.badge()?.textContent?.trim()).toBe("3");
    expect(three.bell?.getAttribute("aria-label")).toBe(
      twJoin([tw("feed.bell"), twCount(3, "feed.unreadOne", "feed.unreadOther")]),
    );
    three.unmount();
    const many = render(100);
    expect(many.badge()?.textContent?.trim()).toBe("99+");
    expect(many.bell?.getAttribute("aria-label")).toContain(twCount(100, "feed.unreadOne", "feed.unreadOther"));
    many.unmount();
  });

  it("says whether the panel it controls is open", () => {
    const closed = render(0);
    expect(closed.bell?.getAttribute("aria-expanded")).toBe("false");
    expect(closed.bell?.getAttribute("aria-controls")).toBe("ws-activity-panel");
    expect(closed.bell?.hasAttribute("data-activity-toggle")).toBe(true);
    closed.unmount();
    const open = render(0, true);
    expect(open.bell?.getAttribute("aria-expanded")).toBe("true");
    open.unmount();
  });

  it("a click emits activity", () => {
    const { bell, events, unmount } = render(2);
    bell!.click();
    expect(events).toEqual(["activity"]);
    unmount();
  });
});
