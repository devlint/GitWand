// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, type App } from "vue";
import TaskSidebar from "../TaskSidebar.vue";

let app: App | null = null;

afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

describe("TaskSidebar brand", () => {
  it("renders the GitWand logo before the tools", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    app = createApp({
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
          activityUnread: 0,
        } as never),
    });
    app.directive("tooltip", {});
    app.mount(host);
    const logo = host.querySelector(".ws-sidebar__brand .header-logo");
    const tools = host.querySelector(".ws-sidebar__tools");
    expect(logo).not.toBeNull();
    expect(tools).not.toBeNull();
    expect(logo!.compareDocumentPosition(tools!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
