// @vitest-environment jsdom
/** The pull request on a sidebar row, and the mark of a repository not read. */
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import TaskRow from "../TaskRow.vue";
import TaskSidebar from "../TaskSidebar.vue";
import { rowPrText, type RowPr } from "../rowPr";
import { taskGroup, type Task } from "../useTasks";
import { tw } from "../../utils/workspaceStrings";

const summary = { live: 0, unread: false, agents: [], status: null, since: null, tabId: null } as const;
const task: Task = {
  repoPath: "/r", path: "/r.worktrees/a", branch: "task/a", head: "abc", isMain: false, isLocked: false,
  error: null, id: "t1", name: "A", owned: true, dismissedPr: null,
};
const open: RowPr = { number: 12, url: "https://x/12", forge: "github", state: "open", ci: "failing", case: "ci" };

const tips = new WeakMap<Element, unknown>();
let app: App | null = null;
let host: HTMLElement;
function mount(render: () => ReturnType<typeof h>) {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render });
  app.directive("tooltip", { mounted: (el, b) => void tips.set(el, b.value) });
  app.mount(host);
}
afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});
const row = (pr: RowPr | null, on: Record<string, unknown> = {}) =>
  mount(() => h(TaskRow, { task, selected: false, summary, now: 0, pr, ...on } as never));
const chip = () => host.querySelector<HTMLElement>(".ws-row__chip");

describe("TaskRow pull request", () => {
  it.each(["failing", "running", "passing"] as const)("%s checks: a mark of their own, in the tooltip and spoken", (ci) => {
    const pr = { ...open, ci, case: null };
    row(pr);
    expect(chip()!.textContent!.trim()).toBe(tw("row.prChip", 12));
    expect(chip()!.querySelector("[data-ci]")!.getAttribute("data-ci")).toBe(ci);
    expect(tips.get(chip()!)).toBe(rowPrText(pr));
    expect(host.querySelector(".ws-row__sr")!.textContent).toContain(rowPrText(pr));
    expect(chip()!.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector(".ws-row__pr")).toBeNull();
  });

  it("no mark without checks, nothing without a pull request", () => {
    row({ ...open, state: "draft", ci: null, case: null });
    expect(chip()!.dataset.state).toBe("draft");
    expect(chip()!.querySelector("svg")).toBeNull();
    app!.unmount();
    row(null);
    expect(chip()).toBeNull();
  });

  it("the checks never colour the task's node", () => {
    row(open);
    expect(host.querySelector<HTMLElement>(".ws-row__node")!.dataset.tone).toBe("idle");
  });

  it("the chip is part of the row; the menu shows the pull request", async () => {
    const events: string[] = [];
    row(open, { onShowPr: () => events.push("show"), onSelect: () => events.push("select") });
    expect(host.querySelector(".ws-row")!.querySelector("button, a, [tabindex]")).toBeNull();
    chip()!.click();
    host.querySelector<HTMLElement>(".ws-row__more")!.click();
    await nextTick();
    const item = host.querySelector<HTMLElement>('[data-action="show-pr"]')!;
    expect(item.textContent!.trim()).toBe(tw("row.prShow", 12));
    item.click();
    await nextTick();
    expect(events).toEqual(["select", "show"]);
    expect(host.querySelector('[role="menu"]')).toBeNull();
  });

  it("on another forge the entry names where it opens", async () => {
    row({ ...open, forge: "gitlab" });
    host.querySelector<HTMLElement>(".ws-row__more")!.click();
    await nextTick();
    expect(host.querySelector('[data-action="show-pr"]')!.textContent!.trim()).toBe(tw("row.prOpenOn", 12, "GitLab"));
  });

  it("no entry without a pull request", async () => {
    row(null);
    host.querySelector<HTMLElement>(".ws-row__more")!.click();
    await nextTick();
    expect(host.querySelector('[data-action="show-pr"]')).toBeNull();
  });
});

describe("TaskSidebar pull requests not read", () => {
  it("is said once, on the repository's header", () => {
    const groups = [taskGroup("/r", "r", [task]), taskGroup("/s", "s", [])];
    mount(() =>
      h(TaskSidebar, {
        groups, selected: null, selectedRepo: null, loading: [], summaries: {}, waitingFirst: false, now: 0, requestCount: 0,
        activityUnread: 0, homeShown: false, homeCount: 0, prFailed: new Set(["/r"]), prOf: () => null,
      } as never),
    );
    const marks = [...host.querySelectorAll(".ws-group__prs")];
    expect(marks.map((m) => [m.closest("section")!.dataset.repo, m.getAttribute("aria-label")])).toEqual([["/r", tw("home.prsFailed", "r")]]);
    expect(chip()).toBeNull();
  });
});
