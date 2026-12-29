// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import TaskRow from "../TaskRow.vue";
import type { Task } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";

const summary = { live: 0, unread: false, agents: [], status: null, since: null, tabId: null } as const;
const base: Task = {
  repoPath: "/r",
  path: "/r.worktrees/a",
  branch: "task/a",
  head: "abc",
  isMain: false,
  isLocked: false,
  error: null,
  id: "t1",
  name: "A",
  owned: true,
  dismissedPr: null,
};

let app: App | null = null;
let host: HTMLElement;
function render(hint: { number: number; url: string } | null, task: Task = base) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const events: Array<[string, ...unknown[]]> = [];
  app = createApp({
    render: () =>
      h(TaskRow, {
        task,
        selected: false,
        summary,
        now: 0,
        pr: hint && { ...hint, forge: "github", state: "merged", ci: null, case: null },
        onArchive: () => events.push(["archive"]),
        onDismissPr: (n: number) => events.push(["dismiss", n]),
      } as never),
  });
  app.directive("tooltip", {});
  app.mount(host);
  return events;
}
afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

describe("TaskRow merged PR badge", () => {
  it("shows_the_badge_with_archive_and_dismiss", async () => {
    const events = render({ number: 12, url: "u" });
    expect(host.querySelector(".ws-row__pr")!.textContent).toContain(tw("row.prMerged", 12));
    host.querySelector<HTMLElement>('[data-action="pr-archive"]')!.click();
    host.querySelector<HTMLElement>('[data-action="pr-dismiss"]')!.click();
    await nextTick();
    expect(events).toEqual([["archive"], ["dismiss", 12]]);
  });

  it("no_badge_without_a_hint", () => {
    render(null);
    expect(host.querySelector(".ws-row__pr")).toBeNull();
  });

  it("main_checkout_has_no_archive_button", () => {
    render({ number: 12, url: "u" }, { ...base, isMain: true });
    expect(host.querySelector('[data-action="pr-archive"]')).toBeNull();
    expect(host.querySelector('[data-action="pr-dismiss"]')).not.toBeNull();
  });
});
