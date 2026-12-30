import { describe, expect, it, vi } from "vitest";
import { confirmClear, createGoToEntry, feedLabel, feedTitle, isAgentKind, openUnreadCount } from "../feedNavigation";
import { twCount } from "../../utils/workspaceStrings";
import { notifyBody } from "../../composables/usePrActivityNotifications";
import { loadLocale, supportedLocales, type SupportedLocale } from "../../locales";
import { useI18n } from "../../composables/useI18n";
import type { FeedEntry, FeedKind } from "../activityFeed";
import type { Task, TaskGroup } from "../useTasks";

const entry = (kind: FeedKind, extra: Partial<FeedEntry> = {}): FeedEntry => ({
  id: "e1",
  at: 0,
  kind,
  repoPath: "/repo",
  taskPath: "/wt/a",
  title: "t",
  body: "",
  read: false,
  ...extra,
});

function deps(tab: { scope: string; tab: { id: number } } | null = null) {
  const calls: unknown[][] = [];
  return {
    calls,
    deps: {
      markRead: (id: string) => calls.push(["markRead", id]),
      select: (path: string, repoPath: string) => calls.push(["select", path, repoPath]),
      setMode: (path: string, mode: "session" | "files") => calls.push(["setMode", path, mode]),
      tabBySession: (id: number) => (calls.push(["tabBySession", id]), tab),
      setActive: (scope: string, tabId: number) => calls.push(["setActive", scope, tabId]),
      markTabRead: (scope: string, tabId: number) => calls.push(["markTabRead", scope, tabId]),
      close: () => calls.push(["close"]),
    },
  };
}

describe("isAgentKind", () => {
  it("agent kinds go to Session, the rest to Files", () => {
    for (const k of ["blocked", "your-turn", "agent-finished", "agent-failed", "bot-started", "bot-skipped"] as const)
      expect(isAgentKind(k)).toBe(true);
    for (const k of ["pr-new", "pr-closed", "ci-failed", "ci-passed", "review-requested", "review-decided", "pr-comment"] as const)
      expect(isAgentKind(k)).toBe(false);
  });
});

describe("createGoToEntry", () => {
  it("an agent entry whose tab is open: task selected, Session mode, the tab active and read, panel closed", () => {
    const { calls, deps: d } = deps({ scope: "/wt/a", tab: { id: 7 } });
    createGoToEntry(d)(entry("blocked", { sessionId: 3 }));
    expect(calls).toEqual([
      ["markRead", "e1"],
      ["select", "/wt/a", "/repo"],
      ["setMode", "/wt/a", "session"],
      ["tabBySession", 3],
      ["setActive", "/wt/a", 7],
      ["markTabRead", "/wt/a", 7],
      ["close"],
    ]);
  });

  it("a PR entry: Files mode, no tab looked up", () => {
    const { calls, deps: d } = deps({ scope: "/wt/a", tab: { id: 7 } });
    createGoToEntry(d)(entry("pr-new", { prNumber: 12 }));
    expect(calls).toEqual([["markRead", "e1"], ["select", "/wt/a", "/repo"], ["setMode", "/wt/a", "files"], ["close"]]);
  });

  it("an agent entry whose tab is gone: task selected, Session mode, no error", () => {
    const { calls, deps: d } = deps(null);
    expect(() => createGoToEntry(d)(entry("agent-finished", { sessionId: 3 }))).not.toThrow();
    expect(calls).toEqual([
      ["markRead", "e1"],
      ["select", "/wt/a", "/repo"],
      ["setMode", "/wt/a", "session"],
      ["tabBySession", 3],
      ["close"],
    ]);
  });

  it("a session now in another task's tab is not activated", () => {
    const { calls, deps: d } = deps({ scope: "/wt/other", tab: { id: 7 } });
    createGoToEntry(d)(entry("your-turn", { sessionId: 3 }));
    expect(calls.some((c) => c[0] === "setActive")).toBe(false);
  });

  it("a bot-skipped entry: its task selected in Session mode", () => {
    const { calls, deps: d } = deps(null);
    createGoToEntry(d)(entry("bot-skipped", { prNumber: 7 }));
    expect(calls).toEqual([["markRead", "e1"], ["select", "/wt/a", "/repo"], ["setMode", "/wt/a", "session"], ["close"]]);
  });

  it("a bot-started entry whose run tab is open: that tab active", () => {
    const { calls, deps: d } = deps({ scope: "/wt/a", tab: { id: 9 } });
    createGoToEntry(d)(entry("bot-started", { sessionId: 5 }));
    expect(calls).toContainEqual(["setMode", "/wt/a", "session"]);
    expect(calls).toContainEqual(["setActive", "/wt/a", 9]);
  });

  it("an agent entry without a session: no tab looked up", () => {
    const { calls, deps: d } = deps({ scope: "/wt/a", tab: { id: 7 } });
    createGoToEntry(d)(entry("blocked"));
    expect(calls.some((c) => c[0] === "tabBySession")).toBe(false);
  });
});

const task = (path: string, extra: Partial<Task> = {}): Task => ({ path, branch: "feat", head: "abc1234", name: null, ...extra }) as Task;
const group = (repoPath: string, name: string, tasks: Task[]): TaskGroup => ({ repoPath, name, tasks }) as unknown as TaskGroup;

describe("feedLabel", () => {
  const join = (parts: readonly string[]) => parts.join(" · ");
  it("an open task: its title and its repository", () => {
    const groups = [group("/repo", "repo", [task("/wt/a", { name: "Fix login" })])];
    expect(feedLabel(entry("blocked"), groups, join)).toEqual({ task: "Fix login · repo", gone: false });
  });

  it("a worktree in two groups: the group of the entry's repository", () => {
    const groups = [group("/other", "other", [task("/wt/a")]), group("/repo", "repo", [task("/wt/a")])];
    expect(feedLabel(entry("blocked"), groups, join)).toEqual({ task: "feat · repo", gone: false });
  });

  it("listed only under another repository: that one", () => {
    const groups = [group("/other", "other", [task("/wt/a")])];
    expect(feedLabel(entry("blocked"), groups, join)).toEqual({ task: "feat · other", gone: false });
  });

  it("a task that is gone: the folder name, gone", () => {
    expect(feedLabel(entry("blocked", { taskPath: "/wt/old-task/" }), [], join)).toEqual({ task: "old-task", gone: true });
    expect(feedLabel(entry("blocked", { taskPath: "C:\\wt\\win" }), [], join)).toEqual({ task: "win", gone: true });
  });
});

describe("confirmClear", () => {
  it("asks with the count, clears only on yes", async () => {
    const clear = vi.fn();
    const confirm = vi.fn().mockResolvedValue(false);
    await confirmClear({ count: 3, confirm, clear });
    expect(confirm).toHaveBeenCalledTimes(1);
    const asked = confirm.mock.calls[0][0];
    expect(asked.message).toBe(twCount(3, "feed.clearMessageOne", "feed.clearMessageOther"));
    expect(asked.danger).toBe(true);
    expect(clear).not.toHaveBeenCalled();
    confirm.mockResolvedValue(true);
    await confirmClear({ count: 3, confirm, clear });
    expect(clear).toHaveBeenCalledTimes(1);
  });

  it("clear waits for the answer", async () => {
    const clear = vi.fn();
    let answer!: (ok: boolean) => void;
    const done = confirmClear({ count: 1, confirm: () => new Promise((r) => (answer = r)), clear });
    await Promise.resolve();
    expect(clear).not.toHaveBeenCalled();
    answer(true);
    await done;
    expect(clear).toHaveBeenCalledTimes(1);
  });
});

describe("openUnreadCount", () => {
  const entries = [
    entry("blocked", { id: "a", taskPath: "/wt/a" }),
    entry("ci-failed", { id: "b", taskPath: "/wt/gone" }),
    entry("pr-new", { id: "c", taskPath: "/wt/a", read: true }),
    entry("pr-comment", { id: "d", taskPath: "/wt/b", repoPath: "/elsewhere" }),
  ];
  it("counts the unread entries of open tasks only (any repository listing them)", () => {
    const groups = [group("/repo", "repo", [task("/wt/a"), task("/wt/b")])];
    expect(openUnreadCount(entries, groups)).toBe(2);
  });
  it("a gone task's unread entries count again once it is back", () => {
    const groups = [group("/repo", "repo", [task("/wt/a"), task("/wt/b"), task("/wt/gone")])];
    expect(openUnreadCount(entries, groups)).toBe(3);
  });
  it("nothing open: nothing counts", () => {
    expect(openUnreadCount(entries, [])).toBe(0);
  });
});

describe("feedTitle", () => {
  /** An entry as the sink stores it: the title is text, in the language of its day. */
  const decided = (detail: string, prTitle = "Fix it") =>
    entry("review-decided", { title: notifyBody({ kind: "review-decided", detail, prNumber: 900, prTitle, prUrl: "u", repoName: "r", author: "a" }) });
  const WORDS: Record<SupportedLocale, [string, string]> = {
    en: ["Approved", "Changes requested"],
    fr: ["Approuvée", "Modifications demandées"],
    es: ["Aprobada", "Cambios solicitados"],
    "pt-BR": ["Aprovada", "Mudanças solicitadas"],
    "zh-CN": ["已批准", "需要修改"],
  };

  it.each(supportedLocales)("says a review's decision in words: %s", async (code) => {
    const i18n = useI18n();
    try {
      await loadLocale(code);
      i18n.setLocale(code);
      await vi.waitFor(() => expect(feedTitle(decided("APPROVED"))).toMatch(new RegExp(`^${WORDS[code][0]} — #900`)));
      expect(feedTitle(decided("CHANGES_REQUESTED"))).toMatch(new RegExp(`^${WORDS[code][1]} — #900.*Fix it$`));
    } finally {
      i18n.setLocale("en");
    }
  });

  it("an unknown code, another kind and a PR titled like a code keep their text", () => {
    for (const code of ["DISMISSED", "APPROVED_BY_BOT", "constructor"]) expect(feedTitle(decided(code))).toBe(decided(code).title);
    expect(feedTitle(entry("pr-new", { title: "APPROVED — #1: x" }))).toBe("APPROVED — #1: x");
    expect(feedTitle(decided("APPROVED", "APPROVED — again"))).toBe("Approved — #900: APPROVED — again");
  });
});
