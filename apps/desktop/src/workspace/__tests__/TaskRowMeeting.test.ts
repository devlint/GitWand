// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { createApp } from "vue";
import type { TaskMeeting } from "../taskMeeting";
import TaskRow from "../TaskRow.vue";

const task = { repoPath: "/r", path: "/r/a", branch: "a", head: "", isMain: false, isLocked: false, error: null };
const summary = { live: 0, unread: false, agents: [], status: null, since: null, tabId: null } as never;

function mount(meeting: TaskMeeting | null) {
  const host = document.createElement("div");
  const app = createApp(TaskRow, { task, selected: false, summary, now: 0, meeting });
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
});
