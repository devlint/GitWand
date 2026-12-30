// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "vue";
import { twCount } from "../../utils/workspaceStrings";
import TaskRow from "../TaskRow.vue";

const task = { repoPath: "/r", path: "/r/a", branch: "a", head: "", isMain: false, isLocked: false, error: null };
const quiet = { live: 0, unread: false, agents: [], status: "idle", since: null, tabId: null } as never;

function render(props: Record<string, unknown>) {
  const host = document.createElement("div");
  const app = createApp(TaskRow, { task, selected: false, summary: quiet, now: 0, ...props });
  app.directive("tooltip", {});
  app.mount(host);
  return { host, mark: () => host.querySelector(".ws-row__feed"), unmount: () => app.unmount() };
}

describe("TaskRow feed mark", () => {
  it("shows the count with a plural-aware label when unread and not selected", () => {
    const { mark, unmount } = render({ feedUnread: 2 });
    expect(mark()?.textContent?.trim()).toBe("2");
    expect(mark()?.getAttribute("aria-label")).toBe(twCount(2, "feed.unreadOne", "feed.unreadOther"));
    unmount();
  });

  it("uses the singular label for one", () => {
    const { mark, unmount } = render({ feedUnread: 1 });
    expect(mark()?.getAttribute("aria-label")).toBe(twCount(1, "feed.unreadOne", "feed.unreadOther"));
    unmount();
  });

  it("caps the visible count at 99+", () => {
    const { mark, unmount } = render({ feedUnread: 150 });
    expect(mark()?.textContent?.trim()).toBe("99+");
    unmount();
  });

  it("is hidden when the row is selected", () => {
    const { mark, unmount } = render({ feedUnread: 2, selected: true });
    expect(mark()).toBeNull();
    unmount();
  });

  it("is hidden at 0 or when the prop is absent", () => {
    const zero = render({ feedUnread: 0 });
    expect(zero.mark()).toBeNull();
    zero.unmount();
    const absent = render({});
    expect(absent.mark()).toBeNull();
    absent.unmount();
  });

  it("is independent of the output dot", () => {
    const unread = { ...(quiet as object), unread: true } as never;
    const a = render({ feedUnread: 0, summary: unread });
    expect(a.host.querySelector(".ws-row__unread")).not.toBeNull();
    expect(a.mark()).toBeNull();
    const b = render({ feedUnread: 3, summary: quiet });
    expect(b.host.querySelector(".ws-row__unread")).toBeNull();
    expect(b.mark()).not.toBeNull();
    const c = render({ feedUnread: 3, summary: unread });
    expect(c.host.querySelector(".ws-row__unread")).not.toBeNull();
    expect(c.mark()).not.toBeNull();
    a.unmount();
    b.unmount();
    c.unmount();
  });

  it("the mark's colour is the workspace link colour, readable on the dark ground", () => {
    const src = readFileSync(resolve(__dirname, "../TaskRow.vue"), "utf8");
    const rule = /\.ws-row__feed\s*\{([^}]*)\}/.exec(src)![1];
    expect(rule).toMatch(/color:\s*var\(--ws-link\);/);
    expect(rule).not.toMatch(/--color-accent/);
  });
});
