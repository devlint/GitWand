// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp } from "vue";
import zhCN from "../../locales/workspace/zh-CN";
import { useI18n } from "../../composables/useI18n";
import { loadWorkspaceStrings } from "../../utils/workspaceStrings";
import TaskRow from "../TaskRow.vue";

const task = { repoPath: "/r", path: "/r/a", branch: "a", head: "", isMain: false, isLocked: false, error: null };
const summary = { live: 1, unread: false, agents: [], status: "blocked", since: 0, tabId: 1 } as const;

function spoken(extra: Record<string, unknown> = {}) {
  const host = document.createElement("div");
  const app = createApp(TaskRow, { task, selected: false, summary, now: 120_000, ...extra });
  app.directive("tooltip", {});
  app.mount(host);
  const text = host.querySelector(".ws-row__sr")?.textContent ?? "";
  app.unmount();
  return text.trim();
}

describe("TaskRow spoken text", () => {
  const { setLocale } = useI18n();
  afterEach(() => setLocale("en"));

  it("separates the waiting text, minutes and live count with commas", () => {
    setLocale("en");
    expect(spoken()).toBe("needs an answer, 2 min, 1 live session");
  });

  it("says how long a working agent has been silent", () => {
    setLocale("en");
    expect(spoken({ summary: { ...summary, status: "working" }, silent: 6 })).toBe("working, No output for 6 min, 1 live session");
  });

  it("uses the full-width comma in Chinese", async () => {
    setLocale("zh-CN");
    await loadWorkspaceStrings("zh-CN");
    const text = spoken();
    expect(text.startsWith(zhCN["row.needsAnswer"] + "，")).toBe(true);
    expect(text).toContain("，" + zhCN["liveOne"]);
  });
});
