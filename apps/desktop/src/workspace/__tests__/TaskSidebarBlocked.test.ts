// @vitest-environment jsdom
/** The sidebar's repository whose folder may not be used: its row, and no new task. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, type App } from "vue";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { vTooltip } from "../../directives/tooltip";
import TaskSidebar from "../TaskSidebar.vue";
import { fallbackTask, taskGroup, type TaskGroup } from "../useTasks";
import { t } from "../../composables/useI18n";
import { tw } from "../../utils/workspaceStrings";

let app: App | null = null;
beforeEach(() => localStorage.clear());
afterEach(() => {
  app?.unmount();
  document.body.innerHTML = "";
});

function render(groups: TaskGroup[], on: Record<string, unknown> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  app = createApp({
    render: () =>
      h(TaskSidebar, {
        groups, homeShown: true, homeCount: 0, selected: null, selectedRepo: null, loading: [], summaries: {},
        waitingFirst: false, now: 0, requestCount: 0, activityUnread: 0, ...on,
      }),
  });
  app.directive("tooltip", vTooltip);
  app.mount(host);
  return host;
}
const blocked = (state: TaskGroup["blocked"], tasks: TaskGroup["tasks"] = []) => ({ ...taskGroup("/code/a", "alpha", tasks), blocked: state });
const plain = taskGroup("/b", "beta", [fallbackTask("/b", null)]);
const newTask = (host: HTMLElement) => host.querySelector<HTMLButtonElement>(".ws-sidebar__newtask")!;
const plus = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('[data-repo="/code/a"] .ws-group__action')!;

describe("TaskSidebar, a blocked repository", () => {
  it("shows why, the path and Open, and no empty task list", () => {
    const onOpenBlocked = vi.fn();
    const host = render([blocked("not-opened")], { onOpenBlocked });
    const group = host.querySelector<HTMLElement>('[data-repo="/code/a"]')!;
    expect(group.textContent).toContain(t("repoAccess.notOpened"));
    expect(group.textContent).toContain("/code/a");
    expect(group.querySelector("ul")).toBeNull();
    group.querySelector<HTMLElement>(`[aria-label="${tw("access.openNamed", "alpha")}"]`)!.click();
    expect(onOpenBlocked).toHaveBeenCalledWith("/code/a");
  });

  it("its New task is off; the footer's goes to the next repository, and is off without one", () => {
    const onNewTask = vi.fn();
    const host = render([blocked("missing"), plain], { onNewTask });
    // Not `disabled`: its reason must be reachable with the keyboard and the mouse.
    expect([plus(host).disabled, plus(host).getAttribute("aria-disabled")]).toEqual([false, "true"]);
    expect(plus(host).getAttribute("aria-label")).toBe(tw("access.noNewTask", "alpha"));
    plus(host).click();
    expect(onNewTask).not.toHaveBeenCalled();
    newTask(host).click();
    expect(onNewTask).toHaveBeenCalledWith("/b");
    app!.unmount();
    expect(newTask(render([blocked("missing")])).disabled).toBe(true);
  });

  it("the tasks it had stay under the row", () => {
    const host = render([blocked("not-opened", [fallbackTask("/code/a", "x")])]);
    expect(host.querySelectorAll('[data-repo="/code/a"] .ws-row')).toHaveLength(1);
    expect(host.textContent).toContain(t("repoAccess.notOpened"));
  });

  it("folded, its head still warns", () => {
    const host = render([blocked("not-opened")]);
    host.querySelector<HTMLElement>(".ws-group__toggle")!.click();
    return vi.waitFor(() => {
      expect(host.querySelector(".ws-group__blocked")!.getAttribute("aria-label")).toBe(t("repoAccess.notOpened"));
      expect(host.querySelector(".ws-group__count")).toBeNull();
    });
  });
});

it("the count and the waiting pills keep their shared rule, apart from the warning's", () => {
  const css = readFileSync(join(process.cwd(), "src/workspace/TaskSidebar.vue"), "utf8");
  const shared = /\.ws-group__count,\s*\.ws-group__waiting \{([^}]*)\}/.exec(css)?.[1];
  expect(shared).toContain("min-width: 18px");
  expect(css).toMatch(/\}\s*\.ws-group__blocked \{/);
});
