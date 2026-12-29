// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, type App } from "vue";
import TaskRow from "../TaskRow.vue";
import type { Task } from "../useTasks";
import type { SessionSummary } from "../taskSummary";
import { tw } from "../../utils/workspaceStrings";

const none: SessionSummary = { live: 0, unread: false, agents: [], status: null, since: null, tabId: null };
const base: Task = {
  repoPath: "/r",
  path: "/r.worktrees/a",
  branch: "task/a",
  head: "abc",
  isMain: false,
  isLocked: false,
  error: null,
  id: "t1",
  name: null,
  owned: true,
  dismissedPr: null,
};

const tips = new WeakMap<HTMLElement, unknown>();
let app: App | null = null;
let host: HTMLElement;
function render(summary: SessionSummary, extra: Record<string, unknown> = {}, task: Task = base) {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(TaskRow, { task, selected: false, summary, now: 240_000, ...extra } as never) });
  app.directive("tooltip", { mounted: (el: HTMLElement, b: { value: unknown }) => tips.set(el, b.value) });
  app.mount(host);
}
afterEach(() => {
  app?.unmount();
  app = null;
  host?.remove();
});

const node = () => host.querySelector<HTMLElement>(".ws-row__node")!;

describe("TaskRow on the trunk", () => {
  it("blocked: waiting node, filled, halo", () => {
    render({ ...none, live: 2, agents: ["claude"], status: "blocked", since: 0, tabId: 1 });
    expect(node().dataset.tone).toBe("waiting");
    expect(node().classList.contains("ws-row__node--filled")).toBe(true);
    expect(node().classList.contains("ws-row__node--halo")).toBe(true);
    expect(node().getAttribute("aria-hidden")).toBe("true");
  });

  it("your turn: you, filled, no halo", () => {
    render({ ...none, status: "yourTurn", since: 0, tabId: 1 });
    expect(node().dataset.tone).toBe("you");
    expect(node().classList.contains("ws-row__node--filled")).toBe(true);
    expect(node().classList.contains("ws-row__node--halo")).toBe(false);
  });

  it("working: working, filled, halo", () => {
    render({ ...none, status: "working", tabId: 1 });
    expect(node().dataset.tone).toBe("working");
    expect(node().classList.contains("ws-row__node--filled")).toBe(true);
    expect(node().classList.contains("ws-row__node--halo")).toBe(true);
  });

  it("no session: idle, hollow", () => {
    render(none);
    expect(node().dataset.tone).toBe("idle");
    expect(node().classList.contains("ws-row__node--filled")).toBe(false);
    expect(node().classList.contains("ws-row__node--halo")).toBe(false);
  });

  it("merged PR without a live status: merged, hollow, and the #N chip with its tooltip text", () => {
    render(none, { pr: { number: 12, url: "u", forge: "github", state: "merged", ci: null, case: null } });
    expect(node().dataset.tone).toBe("merged");
    expect(node().classList.contains("ws-row__node--filled")).toBe(false);
    const chip = host.querySelector<HTMLElement>(".ws-row__chip")!;
    expect(chip.textContent).toBe("#12");
    expect(chip.getAttribute("aria-hidden")).toBe("true");
    expect(tips.get(chip)).toBe(tw("row.prMerged", 12));
  });

  it("line 2 shows the branch then the subtitle", () => {
    render({ ...none, agents: ["claude"], status: "blocked", since: 0, tabId: 1 }, {}, { ...base, name: "Fix login" });
    const l2 = host.querySelector(".ws-row__l2")!;
    expect(l2.querySelector(".ws-row__branch")!.textContent).toBe("task/a");
    expect(l2.textContent).toBe("task/a · Claude Code · " + tw("row.needsAnswer") + " · " + tw("row.waitedMinutes", 4));
  });

  it("no line 2 when there is nothing to say", () => {
    render(none);
    expect(host.querySelector(".ws-row__l2")).toBeNull();
  });

  it("the spoken text says the status of a working row", () => {
    render({ ...none, agents: ["claude"], status: "working", tabId: 1 });
    expect(host.querySelector(".ws-row__sr")!.textContent!.trim()).toBe("Claude Code, working");
  });

  it("the spoken text matches line 2 for a blocked row", () => {
    render({ ...none, live: 2, agents: ["claude"], status: "blocked", since: 0, tabId: 1 });
    expect(host.querySelector(".ws-row__sr")!.textContent!.trim()).toBe(
      "Claude Code, needs an answer, 4 min, 2 live sessions",
    );
  });
});
