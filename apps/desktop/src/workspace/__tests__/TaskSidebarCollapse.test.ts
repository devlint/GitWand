// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import TaskSidebar from "../TaskSidebar.vue";
import { COLLAPSED_REPOS_KEY } from "../useCollapsedRepos";
import { twCount } from "../../utils/workspaceStrings";

let app: App | null = null;
beforeEach(() => localStorage.clear());
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});

const task = (path: string) => ({
  repoPath: "/a",
  path,
  branch: path.slice(1),
  head: "abc1234",
  isMain: false,
  isLocked: false,
  error: null,
  id: null,
  name: null,
  owned: true,
});

const GROUPS = [
  { repoPath: "/a", name: "alpha", tasks: [task("/a1"), task("/a2"), task("/a3")], archived: [], showsArchive: false },
  { repoPath: "/b", name: "beta", tasks: [], archived: [], showsArchive: false },
];

function render() {
  const host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({
    render: () =>
      h(TaskSidebar, {
        groups: GROUPS,
        selected: null,
        selectedRepo: null,
        loading: [],
        summaries: { "/a2": { live: 1, unread: false, agents: [], status: "blocked", since: 0, tabId: 1 } },
        waitingFirst: false,
        now: 0,
        requestCount: 0,
        activityUnread: 0,
      } as never),
  });
  app.directive("tooltip", {});
  app.mount(host);
  return host;
}

describe("TaskSidebar folding", () => {
  it("a repository folds from its head, says what it hides, and stays folded", async () => {
    const host = render();
    const toggle = host.querySelector<HTMLButtonElement>('[data-repo="/a"] .ws-group__toggle')!;
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(host.querySelectorAll('[data-repo="/a"] .ws-group__tasks > li')).toHaveLength(3);
    expect(document.getElementById(toggle.getAttribute("aria-controls")!)).not.toBeNull();

    toggle.click();
    await nextTick();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(host.querySelector('[data-repo="/a"] .ws-group__tasks')).toBeNull();
    expect(host.querySelector('[data-repo="/a"] .ws-group__count')!.getAttribute("aria-label")).toBe(
      twCount(3, "sidebar.taskCountOne", "sidebar.taskCountOther"),
    );
    // The blocked task is hidden: the head still counts it.
    expect(host.querySelector('[data-repo="/a"] .ws-group__waiting')!.textContent).toBe("1");
    expect(JSON.parse(localStorage.getItem(COLLAPSED_REPOS_KEY)!)).toEqual(["/a"]);
    // The other group is untouched.
    expect(host.querySelector('[data-repo="/b"] .ws-group__toggle')!.getAttribute("aria-expanded")).toBe("true");

    toggle.click();
    await nextTick();
    expect(host.querySelectorAll('[data-repo="/a"] .ws-group__tasks > li')).toHaveLength(3);
    expect(host.querySelector('[data-repo="/a"] .ws-group__count')).toBeNull();
  });
});
