// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createApp } from "vue";
import type { TaskMeeting } from "../taskMeeting";
import type { TaskEncounters } from "../taskPairs";
import TaskRow from "../TaskRow.vue";

const task = { repoPath: "/r", path: "/r/a", branch: "a", head: "", isMain: false, isLocked: false, error: null };
const summary = { live: 0, unread: false, agents: [], status: null, since: null, tabId: null } as never;

function mount(meeting: TaskMeeting | null, encounters: TaskEncounters | null = null) {
  const host = document.createElement("div");
  const app = createApp(TaskRow, { task, selected: false, summary, now: 0, meeting, encounters });
  app.directive("tooltip", {});
  app.mount(host);
  return { host, done: () => app.unmount() };
}
const file = (path: string, toDecide: number) => ({ path, kind: "text" as const, passages: 1, toDecide });

describe("TaskRow, what its target will run into", () => {
  it("marks the files left to a person, and says it in the row's name", () => {
    const { host, done } = mount({ ref: "main", meeting: { kind: "conflicts", files: [file("x/a.ts", 1), file("b.ts", 0)], toDecide: 1, autoScores: [] } });
    const chip = host.querySelector(".ws-row__meeting")!;
    expect(chip.textContent?.trim()).toBe("1");
    expect(chip.querySelector("svg")).not.toBeNull(); // not by colour alone
    expect(chip.getAttribute("aria-hidden")).toBe("true");
    expect(host.querySelector(".ws-row__sr")?.textContent).toContain("Will conflict with main (committed work), 1 file needs your decision, 1 resolved by GitWand, a.ts");
    done();
  });

  it("shows nothing when unknown, clean, failed or settled by GitWand", () => {
    const settled: TaskMeeting = { ref: "main", meeting: { kind: "conflicts", files: [file("b", 0)], toDecide: 0, autoScores: [100] } };
    for (const m of [null, { ref: "main", meeting: { kind: "clean" } }, { ref: "main", meeting: { kind: "failed", message: "x" } }, settled] as Array<TaskMeeting | null>) {
      const { host, done } = mount(m);
      expect(host.querySelector(".ws-row__meeting")).toBeNull();
      expect(host.textContent).not.toContain("conflict");
      done();
    }
  });

  it("one mark for the target and the other tasks: each file once, a sentence per source", () => {
    const other = (title: string, ...files: ReturnType<typeof file>[]) => ({ path: `/${title}`, title, files, toDecide: files.filter((f) => f.toDecide > 0).length });
    const main: TaskMeeting = { ref: "main", meeting: { kind: "conflicts", files: [file("a.ts", 1)], toDecide: 1, autoScores: [] } };
    const { host, done } = mount(main, { tasks: [other("One", file("b.ts", 1), file("c.ts", 0)), other("Two", file("b.ts", 1), file("d.ts", 2)), other("Three", file("d.ts", 1)), other("Four", file("e.ts", 0))], left: 0 });
    expect(host.querySelectorAll(".ws-row__meeting")).toHaveLength(1);
    expect(host.querySelector(".ws-row__meeting")!.textContent?.trim()).toBe("3");
    const spoken = host.querySelector(".ws-row__sr")!.textContent!;
    expect(spoken).toContain("Will conflict with main (committed work), 1 file needs your decision, a.ts");
    expect(spoken).toContain("Will conflict with the task One (committed work), 1 file needs your decision, 1 resolved by GitWand, b.ts");
    expect(spoken).toContain("Will conflict with the task Two (committed work), 2 files need your decision, b.ts, d.ts, and 1 other task");
    expect(spoken).not.toContain("Four");
    done();
  });

  it("another task alone is enough; settled files are not", () => {
    const one = mount(null, { tasks: [{ path: "/b", title: "B", files: [file("b.ts", 1)], toDecide: 1 }], left: 0 });
    expect(one.host.querySelector(".ws-row__meeting")!.textContent?.trim()).toBe("1");
    one.done();
    const none = mount(null, { tasks: [{ path: "/b", title: "B", files: [file("b.ts", 0)], toDecide: 0 }], left: 3 });
    expect(none.host.querySelector(".ws-row__meeting")).toBeNull();
    none.done();
  });
});
