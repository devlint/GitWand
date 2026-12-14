// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "vue";
import { useI18n } from "../../composables/useI18n";
import { tw } from "../../utils/workspaceStrings";
import TaskRow from "../TaskRow.vue";
import type { TaskStat } from "../taskStats";

const task = { repoPath: "/r", path: "/r/a", branch: "a", head: "", isMain: false, isLocked: false, error: null };
const summary = { live: 0, unread: false, agents: [], status: null, since: null, tabId: null } as never;

function mount(stat: Partial<TaskStat> | null) {
  const host = document.createElement("div");
  const full = stat && { additions: 0, deletions: 0, files: 1, truncated: false, target: null, ...stat };
  const app = createApp(TaskRow, { task, selected: false, summary, now: 0, stat: full });
  app.directive("tooltip", {});
  app.mount(host);
  return { host, done: () => app.unmount() };
}
const text = (h: HTMLElement, s: string) => h.querySelector(s)?.textContent ?? null;

describe("TaskRow +/− stat", () => {
  const { setLocale } = useI18n();
  afterEach(() => setLocale("en"));

  it("shows +12 and −3", () => {
    const { host, done } = mount({ additions: 12, deletions: 3 });
    expect(text(host, ".ws-row__add")).toBe("+12");
    expect(text(host, ".ws-row__del")).toBe("−3");
    done();
  });

  it("nothing when unknown, truncated or 0/0", () => {
    for (const s of [null, { additions: 5, truncated: true }, { additions: 0, deletions: 0 }]) {
      const { host, done } = mount(s);
      expect(host.querySelector(".ws-row__stat")).toBeNull();
      done();
    }
  });

  it("compact above 999, a zero part left out", () => {
    const { host, done } = mount({ additions: 1234, deletions: 0 });
    expect(text(host, ".ws-row__add")).toBe("+1.2K");
    expect(host.querySelector(".ws-row__del")).toBeNull();
    done();
  });

  it("the spoken text says the counts", () => {
    const { host, done } = mount({ additions: 12, deletions: 3 });
    expect(text(host, ".ws-row__sr")).toContain(tw("row.diffStat", 12, 3));
    expect(host.querySelector(".ws-row__stat")?.getAttribute("aria-hidden")).toBe("true");
    done();
  });
});
