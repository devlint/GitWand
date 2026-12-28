// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive } from "vue";
import HomeView, { quietOpen } from "../HomeView.vue";
import type { FeedEntry } from "../activityFeed";
import type { HomeModel, HomeTaskGroup, TaskItem, UnownedItem } from "../homeItems";
import type { WorkspacePr } from "../prDiff";
import type { PendingRequest } from "../usePermissionRequests";
import { tw, twCount, twJoin } from "../../utils/workspaceStrings";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";

const NOW = new Date(2026, 11, 22, 12, 0, 0).getTime();
const MIN = 60_000;

const pr = (number: number, over: Partial<WorkspacePr> = {}) =>
  ({ number, title: `PR ${number}`, author: "bob", branch: "b", draft: false, repoPath: "/r1", repoName: "r1", ...over }) as WorkspacePr;
const place = (title: string) => ({ taskPath: `/wt/${title}`, repoPath: "/r1", title, repoName: "r1" });
const agent = (title: string, status: "blocked" | "yourTurn" = "yourTurn"): TaskItem => ({ ...place(title), kind: "agent", key: `agent:${title}`, status, tabId: 1, at: 1 });
const ci = (title: string, n = 12): TaskItem => ({ ...place(title), kind: "pr", key: `pr:/r1:${n}`, case: "ci", pr: pr(n), at: 1 });
const permission = (title: string, id = "p1", tabId: number | null = 1): TaskItem => ({
  ...place(title), kind: "permission", key: `perm:${id}`, at: 1,
  request: { requestId: id, sessionId: 1, toolName: "Bash", summary: { kind: "command", text: "ls", detail: null, lineCount: null, truncated: false }, receivedAt: 1, scope: `/wt/${title}`, tabId } as unknown as PendingRequest,
});
const review = (n = 812): UnownedItem => ({ kind: "review", key: `review:/r1:${n}`, pr: pr(n), repoName: "r1", at: 1 });
const group = (title: string, items: TaskItem[]): HomeTaskGroup => ({ ...place(title), items });
const entry = (id: string, at = NOW): FeedEntry => ({ id, at, kind: "ci-failed", repoPath: "/r1", taskPath: "/wt/a", title: `title-${id}`, body: "", read: false });
const quietRow = (title: string, over = {}) => ({ ...place(title), pr: null, files: null, idle: false, unreadable: false, ...over });
const model = (over: Partial<HomeModel> = {}): HomeModel => ({ forYou: [], unowned: [], notices: [], running: [], since: [], sinceMore: 0, quiet: [], count: 0, ...over });

const mounted: Array<() => void> = [];
function render(m: HomeModel, over: Record<string, unknown> = {}) {
  const host = document.body.appendChild(document.createElement("div"));
  const events: unknown[][] = [];
  const on = (name: string) => (...args: unknown[]) => void events.push([name, ...args]);
  const props = reactive<Record<string, unknown>>({
    model: m, resume: null, now: NOW, focusHeading: false, busy: new Set(), stale: new Set(),
    agentNameOf: () => "Claude Code", tabLabelOf: () => undefined, agentTypeName: (a: string) => a.toUpperCase(),
    agentOf: () => ({ name: "Claude Code", run: false }), feedLabelOf: () => ({ task: "a, r1", gone: false }),
    ...over,
  });
  const app = createApp({
    render: () =>
      h(HomeView, {
        ...props, onResume: on("resume"), onOpen: on("open"), onAnswer: on("answer"), onEntry: on("entry"), onMarkAllRead: on("markAllRead"),
        onActivity: on("activity"), onRunning: on("running"), onQuiet: on("quiet"), onFocused: on("focused"),
      } as never),
  });
  app.config.globalProperties.t = (k: string) => k;
  app.mount(host);
  mounted.push(() => (app.unmount(), host.remove()));
  const $ = <T extends HTMLElement>(sel: string) => host.querySelector<T>(sel);
  const all = (sel: string) => [...host.querySelectorAll<HTMLElement>(sel)];
  return { host, events, props, $, all, items: () => all(".ws-home__item") };
}
function press(key: string, init: KeyboardEventInit = {}, el: Element = document.activeElement!) {
  const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  el.dispatchEvent(e);
  return e;
}

beforeEach(() => {
  quietOpen.value = false;
});
afterEach(() => {
  mounted.splice(0).forEach((f) => f());
});

describe("HomeView: sections", () => {
  it("draws only non-empty sections", () => {
    const { all } = render(model({ quiet: [quietRow("a")] }));
    expect(all("[data-section]").map((s) => s.dataset.section)).toEqual(["quiet"]);
  });

  it("Resume names its task and repository; none without a remembered task", async () => {
    const v = render(model());
    expect(v.$(".ws-home__resume")).toBeNull();
    v.props.resume = { title: "fix", repoName: "r1" };
    await nextTick();
    expect(v.$(".ws-home__resume")!.textContent).toContain(tw("home.resume", "fix"));
    expect(v.$(".ws-home__resume")!.textContent).toContain("r1");
    v.$(".ws-home__resume")!.click();
    expect(v.events).toEqual([["resume"]]);
  });

  it("a repository being listed is said inside the home, beside the rest", async () => {
    const v = render(model({ quiet: [quietRow("a")] }), { listing: true });
    expect(v.$(".ws-home__listing")!.textContent).toBe(tw("loadingTasks"));
    expect(v.$('[data-section="quiet"]')).not.toBeNull();
    v.props.listing = false;
    await nextTick();
    expect(v.$(".ws-home__listing")!.textContent).toBe("");
  });

  it("the reading line replaces PR items, offline too; one failure line per repository", () => {
    const v = render(model({ notices: [{ kind: "reading" }, { kind: "offline" }, { kind: "failed", repoPath: "/r1", repoName: "r1" }, { kind: "failed", repoPath: "/r2", repoName: "r2" }] }));
    expect(v.$('[data-section="for-you"]')).not.toBeNull();
    expect(v.all(".ws-home__notice").map((n) => [n.dataset.notice, n.textContent])).toEqual([
      ["reading", tw("home.reading")],
      ["offline", tw("home.offline")],
      ["failed", tw("home.prsFailed", "r1")],
      ["failed", tw("home.prsFailed", "r2")],
    ]);
  });

  it("Running: the agents and for how long", () => {
    const run = (title: string, since: number) => ({ ...place(title), since, agents: ["claude"] });
    const v = render(model({ running: [run("a", NOW - 125 * MIN), run("b", NOW - 5 * MIN), run("c", NOW - 10), run("d", 0)] }));
    expect(v.all(".ws-home__running-row .ws-home__state").map((e) => e.textContent)).toEqual([
      twJoin(["CLAUDE", tw("home.running.hours", 2, 5)]),
      twJoin(["CLAUDE", tw("home.running.minutes", 5)]),
      twJoin(["CLAUDE", tw("home.running.justStarted")]),
      "CLAUDE",
    ]);
    v.$(".ws-home__running-row")!.click();
    expect(v.events).toEqual([["running", "/wt/a", "/r1"]]);
  });

  it("Since: Mark all as read emits markAllRead; a row emits entry; more emits activity", () => {
    const v = render(model({ since: [entry("a")], sinceMore: 4 }));
    v.$(".ws-home__mark-read")!.click();
    v.$(".ws-home__entry")!.click();
    expect(v.$(".ws-home__more")!.textContent!.trim()).toBe(tw("home.sinceMore", 4));
    v.$(".ws-home__more")!.click();
    expect(v.events.map((e) => e[0])).toEqual(["markAllRead", "entry", "activity"]);
    expect((v.events[1][1] as FeedEntry).id).toBe("a");
  });

  it("Since: a review's decision is said in words, not as the forge's code", () => {
    const v = render(model({ since: [{ ...entry("a"), kind: "review-decided", title: "APPROVED — #9: Fix it" }] }));
    expect(v.$(".ws-home__entry .ws-home__line")!.textContent).toBe("Approved — #9: Fix it");
  });

  it("an entry of another day carries its day", () => {
    const v = render(model({ since: [entry("a"), entry("b", NOW - 24 * 60 * MIN)] }));
    const [today, yesterday] = v.all(".ws-home__entry .ws-home__state").map((e) => e.textContent!);
    expect(yesterday.length).toBeGreaterThan(today.length);
    expect(yesterday).toContain(new Date(NOW - 24 * 60 * MIN).toLocaleDateString("en", { weekday: "short" }));
  });

  it("Quiet is collapsed and its toggle opens it; it stays open for the next visit", async () => {
    const rows = [
      quietRow("a", { files: 3, pr: { number: 12, draft: false, waiting: true } }),
      quietRow("b", { files: 0, idle: true, pr: { number: 13, draft: true, waiting: true } }),
      quietRow("c", { unreadable: true, files: 2 }),
      quietRow("d"),
    ];
    const v = render(model({ quiet: rows }));
    const toggle = v.$(".ws-home__quiet-toggle")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toContain(tw("home.quietCountOther", 4));
    expect(v.all(".ws-home__quiet-row")).toHaveLength(0);
    toggle.click();
    await nextTick();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(v.all(".ws-home__quiet-row .ws-home__state").map((e) => e.textContent)).toEqual([
      twJoin([twCount(3, "home.quiet.filesOne", "home.quiet.filesOther"), tw("home.quiet.prWaiting", 12)]),
      twJoin([tw("home.quiet.noChanges"), tw("home.quiet.prDraft", 13), tw("home.quiet.idle")]),
      tw("home.quiet.unreadable"),
      "",
    ]);
    v.$(".ws-home__quiet-row")!.click();
    expect(v.events).toEqual([["quiet", "/wt/a", "/r1"]]);
    expect(render(model({ quiet: rows })).all(".ws-home__quiet-row")).toHaveLength(4);
  });
});

describe("HomeView: For you", () => {
  it("every PR case has its line, a review its title too", () => {
    const item = (c: "review" | "ci" | "changes" | "conflicts" | "merge", n: number): TaskItem => ({ ...place("a"), kind: "pr", key: `pr:${n}`, case: c, pr: pr(n), at: 1 });
    const v = render(model({ forYou: [group("a", [item("review", 1), item("ci", 2), item("changes", 3), item("conflicts", 4), item("merge", 5)])] }));
    expect(v.all(".ws-home__line").map((e) => e.textContent)).toEqual([
      tw("home.item.review", 1, "PR 1"), tw("home.item.ci", 2), tw("home.item.changes", 3), tw("home.item.prConflicts", 4), tw("home.item.merge", 5),
    ]);
  });

  it("agents and conflicts; a background run is worded as in Activity", () => {
    const conflicts: TaskItem = { ...place("c"), kind: "conflicts", key: "c", count: 2, at: null };
    const v = render(model({ forYou: [group("a", [agent("a", "blocked")]), group("b", [agent("b")]), group("r", [agent("r")]), group("r2", [agent("r2", "blocked")]), group("c", [conflicts])] }), {
      agentOf: (i: TaskItem) => ({ name: "Codex", run: i.title.startsWith("r") }),
    });
    expect(v.all(".ws-home__line").map((e) => e.textContent)).toEqual([
      tw("feed.blocked", "Codex"), tw("feed.yourTurn", "Codex"), tw("feed.runYourTurnBare", "Codex"), tw("feed.runBlocked", "Codex"), twCount(2, "home.item.conflictsOne", "home.item.conflictsOther"),
    ]);
  });

  it("conflicts to come name the target", () => {
    const item: TaskItem = { ...place("m"), kind: "meeting", key: "m", count: 2, ref: "origin/main", at: null };
    const v = render(model({ forYou: [group("m", [item])] }));
    expect(v.all(".ws-home__line").map((e) => e.textContent)).toEqual(["2 files to decide when merging origin/main"]);
  });

  it("each item's name says its task or PR, and its repository", () => {
    const v = render(model({ forYou: [group("a", [permission("a"), ci("a")])], unowned: [review()] }));
    expect(v.items().map((i) => i.getAttribute("aria-label"))).toEqual([
      twJoin([tw("perm.asks", "Claude Code", "Bash"), "a", "r1"]),
      twJoin([tw("home.item.ci", 12), "a", "r1"]),
      twJoin([tw("home.item.review", 812, "PR 812"), "r1"]),
    ]);
    expect(v.$(".ws-home__make-task")!.getAttribute("aria-label")).toBe(twJoin([tw("home.makeTask"), "#812 PR 812", "r1"]));
  });

  it("arrows move through For you, Enter opens", () => {
    const v = render(model({ forYou: [group("a", [agent("a"), ci("a")]), group("b", [agent("b")])], unowned: [review()] }));
    const tabStops = () => v.items().map((i) => i.tabIndex);
    expect(tabStops()).toEqual([0, -1, -1, -1]);
    v.items()[0].focus();
    for (let i = 0; i < 3; i++) press("ArrowDown");
    expect(document.activeElement).toBe(v.items()[3]);
    press("ArrowDown");
    expect(document.activeElement).toBe(v.items()[3]);
    press("Home");
    expect(document.activeElement).toBe(v.items()[0]);
    press("ArrowUp");
    expect(document.activeElement).toBe(v.items()[0]);
    press("End");
    expect(document.activeElement).toBe(v.items()[3]);
    press("ArrowUp");
    // With a modifier it is a shortcut of the workspace.
    press("ArrowUp", { metaKey: true, altKey: true });
    expect(document.activeElement).toBe(v.items()[2]);
    expect(press("Enter").defaultPrevented).toBe(true);
    expect(v.events).toHaveLength(1);
    expect(v.events[0][0]).toBe("open");
    expect((v.events[0][1] as TaskItem).key).toBe("agent:b");
  });

  it("the focused item is the tab stop, and its neighbour once it is gone", async () => {
    const v = render(model({ forYou: [group("a", [agent("a")]), group("b", [agent("b")]), group("c", [agent("c")])] }));
    await attached();
    v.items()[1].focus();
    await nextTick();
    expect(v.items().map((i) => i.tabIndex)).toEqual([-1, 0, -1]);
    v.props.model = model({ forYou: [group("a", [agent("a")]), group("c", [agent("c")])] });
    await nextTick();
    expect(v.items().map((i) => i.tabIndex)).toEqual([-1, 0]);
    // The focus it held goes to the heading, never to nothing.
    expect(document.activeElement).toBe(v.$(".ws-home__title"));
  });

  it("an item going elsewhere takes no focus", async () => {
    const v = render(model({ forYou: [group("a", [agent("a")])] }));
    v.items()[0].focus();
    const field = v.host.appendChild(document.createElement("input"));
    field.focus();
    v.props.model = model();
    await nextTick();
    expect(document.activeElement).toBe(field);
  });

  it("Enter on an unowned item emits open, and the button reads Make it a task", () => {
    const v = render(model({ unowned: [review()] }));
    v.items()[0].focus();
    press("Enter");
    const button = v.$(".ws-home__make-task")!;
    expect(button.textContent!.trim()).toBe(tw("home.makeTask"));
    button.click();
    expect(v.events.map((e) => [e[0], (e[1] as UnownedItem).key])).toEqual([["open", "review:/r1:812"], ["open", "review:/r1:812"]]);
  });

  it("two items with one key are both drawn, one tab stop", async () => {
    const v = render(model({ forYou: [group("a", [ci("a")]), group("b", [ci("b"), { ...ci("b") }])] }));
    expect(v.items()).toHaveLength(3);
    v.items()[2].focus();
    await nextTick();
    expect(v.items().map((i) => i.tabIndex)).toEqual([-1, -1, 0]);
    v.props.model = model({ forYou: [group("b", [ci("b")])] });
    await nextTick();
    expect(v.items()).toHaveLength(1);
  });

  it("a permission is answered in its card; the card's keys are its own; Go to tab opens it", async () => {
    const v = render(model({ forYou: [group("a", [permission("a"), agent("a")])] }));
    const card = v.$(".ws-perm")!;
    const summary = card.querySelector<HTMLElement>(".ws-perm__summary")!;
    summary.focus();
    press("ArrowDown");
    press("Enter");
    expect(document.activeElement).toBe(summary);
    expect(v.events).toEqual([]);
    card.querySelector<HTMLElement>(".ws-btn--danger")!.click();
    await nextTick();
    card.querySelector<HTMLElement>(".ws-btn--danger")!.click();
    expect(v.events).toHaveLength(1);
    expect(v.events[0].slice(0, 1).concat(v.events[0].slice(2))).toEqual(["answer", "deny", undefined]);
    v.$(".ws-home__go")!.click();
    v.items()[0].focus();
    press("Enter");
    expect(v.events.slice(1).map((e) => [e[0], (e[1] as TaskItem).kind])).toEqual([["open", "permission"], ["open", "permission"]]);
  });

  it("no dismiss control on For you", () => {
    const v = render(model({ forYou: [group("a", [permission("a"), agent("a", "blocked"), ci("a")])], unowned: [review()], notices: [{ kind: "failed", repoPath: "/r1", repoName: "r1" }] }));
    for (const b of v.all('[data-section="for-you"] button')) {
      expect(`${b.textContent} ${b.getAttribute("aria-label") ?? ""}`).not.toMatch(/close|dismiss|hide|snooze/i);
    }
    for (const item of v.items()) {
      item.focus();
      press("Escape");
      press("Delete");
      press("Backspace");
    }
    expect(v.events).toEqual([]);
    expect(v.items()).toHaveLength(4);
  });
});

/** Past the millisecond the listeners were attached in: Vue drops a bubbled event of that one. */
const attached = () => new Promise((r) => setTimeout(r, 5));

describe("HomeView: the focus when the model moves", () => {
  it("groups reordered: the focused item keeps the focus, without scrolling", async () => {
    const v = render(model({ forYou: [group("a", [agent("a")]), group("b", [agent("b")])] }));
    await attached();
    const b = v.items()[1];
    b.focus();
    await nextTick();
    const focus = vi.spyOn(b, "focus");
    v.props.model = model({ forYou: [group("b", [agent("b")]), group("a", [agent("a")])] });
    await nextTick();
    expect(v.items()[0]).toBe(b);
    expect(document.activeElement).toBe(b);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    expect(v.items().map((i) => i.tabIndex)).toEqual([0, -1]);
  });

  it("a deny reason being typed keeps its field, text and caret as the cards change around it", async () => {
    const [a, b] = [group("a", [permission("a", "p1")]), group("b", [permission("b", "p2")])];
    const v = render(model({ forYou: [a, b, group("c", [agent("c")])] }));
    await attached();
    v.all(".ws-perm")[1].querySelector<HTMLElement>(".ws-btn--danger")!.click();
    await nextTick();
    const field = v.$<HTMLInputElement>(".ws-perm__reason")!;
    field.focus();
    field.value = "not in here";
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.setSelectionRange(4, 6, "backward");
    const same = () => {
      expect(document.activeElement).toBe(field);
      expect([field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]).toEqual(["not in here", 4, 6, "backward"]);
    };
    // Moved to the top, then a's permission answered elsewhere.
    v.props.model = model({ forYou: [group("c", [agent("c")]), b, a] });
    await nextTick();
    same();
    v.props.model = model({ forYou: [b, group("c", [agent("c")])] });
    await nextTick();
    same();
    press("Enter", {}, field);
    expect(v.events.map((e) => [e[0], ...e.slice(2)])).toEqual([["answer", "deny", "not in here"]]);
  });

  it("the element gone, its item still there: the item", async () => {
    const v = render(model({ forYou: [group("a", [permission("a")])] }));
    await attached();
    v.$(".ws-home__go")!.focus();
    v.props.model = model({ forYou: [group("a", [permission("a", "p1", null)])] });
    await nextTick();
    expect(v.$(".ws-home__go")).toBeNull();
    expect(document.activeElement).toBe(v.items()[0]);
  });

  it("Deny pressed: its button goes, the focus stays in the card", async () => {
    const v = render(model({ forYou: [group("a", [permission("a")])] }));
    await attached();
    const deny = v.$(".ws-perm .ws-btn--danger")!;
    deny.focus();
    deny.click();
    await nextTick();
    expect(v.$(".ws-perm__reason")).not.toBeNull();
    expect(document.activeElement).toBe(v.items()[0]);
  });

  it("a button disabled while its answer is sent: the focus comes back with it, or goes to the heading with its card", async () => {
    const v = render(model({ forYou: [group("a", [permission("a", "p1")])] }));
    await attached();
    const deny = v.$<HTMLButtonElement>(".ws-perm .ws-btn--danger")!;
    const sending = async () => {
      deny.focus();
      v.props.busy = new Set(["p1"]);
      await nextTick();
      expect(deny.disabled).toBe(true);
      // What a browser does to a focused button once it is disabled; jsdom does not.
      deny.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
      vi.spyOn(document, "activeElement", "get").mockReturnValue(document.body);
    };
    await sending();
    const focus = vi.spyOn(deny, "focus");
    v.props.busy = new Set();
    await nextTick();
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    vi.restoreAllMocks();
    await sending();
    v.props.model = model();
    await nextTick();
    vi.restoreAllMocks();
    expect(document.activeElement).toBe(v.$(".ws-home__title"));
  });

  it("a focus the user gave up is not taken back", async () => {
    const v = render(model({ forYou: [group("a", [agent("a")]), group("b", [agent("b")])] }));
    await attached();
    v.items()[1].focus();
    v.items()[1].blur();
    v.props.model = model({ forYou: [group("b", [agent("b")]), group("a", [agent("a")])] });
    await nextTick();
    expect(document.activeElement).toBe(document.body);
  });

  it("nothing is taken from a dialog, nor while one is open", async () => {
    const v = render(model({ forYou: [group("a", [agent("a")]), group("b", [agent("b")])] }));
    await attached();
    v.items()[1].focus();
    const dialog = document.body.appendChild(document.createElement("div"));
    dialog.setAttribute("aria-modal", "true");
    const field = dialog.appendChild(document.createElement("input"));
    field.focus();
    v.props.model = model({ forYou: [group("b", [agent("b")]), group("a", [agent("a")])] });
    await nextTick();
    expect(document.activeElement).toBe(field);
    field.blur();
    v.props.model = model();
    await nextTick();
    expect(document.activeElement).toBe(document.body);
    dialog.remove();
  });
});

describe("HomeView: the heading's focus", () => {
  it("a focus request that scrolls back to the top makes Allow wait again", async () => {
    const v = render(model({ forYou: [group("a", [permission("a")])] }));
    const allow = v.$(".ws-perm .ws-btn--primary")!;
    await vi.waitFor(() => expect(allow.getAttribute("aria-disabled")).toBeNull());
    v.$(".ws-home")!.scrollTop = 120;
    v.props.focusHeading = true;
    await nextTick();
    await nextTick();
    await nextTick();
    expect(v.$(".ws-home")!.scrollTop).toBe(0);
    expect(allow.getAttribute("aria-disabled")).toBe("true");
    allow.click();
    expect(v.events.map((e) => e[0])).toEqual(["focused"]);
  });

  it("the heading gets focus when focusHeading, mounted or later", async () => {
    const v = render(model(), { focusHeading: true });
    await nextTick();
    await nextTick();
    const heading = v.$("h2.ws-home__title")!;
    expect(heading.getAttribute("tabindex")).toBe("-1");
    expect(document.activeElement).toBe(heading);
    expect(v.events).toEqual([["focused"]]);
    heading.blur();
    v.props.focusHeading = false;
    await nextTick();
    expect(document.activeElement).toBe(document.body);
    v.props.focusHeading = true;
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(heading);
  });

  it.each([
    ["a rename", '<input class="ws-row__rename">', true],
    ["a text being written", "<textarea></textarea>", true],
    ["a dialog's button", '<div role="dialog" aria-modal="true"><button></button></div>', true],
    ["a button", "<button></button>", false],
    ["a field of a view that is hidden", '<div style="display: none"><textarea></textarea></div>', false],
  ])("the home lands while the focus is on %s", async (_what, html, kept) => {
    const other = document.createElement("div");
    other.innerHTML = html;
    document.body.append(other);
    const el = other.querySelector<HTMLElement>("input, textarea, button")!;
    el.focus();
    expect(document.activeElement).toBe(el);
    const v = render(model(), { focusHeading: true });
    await nextTick();
    await nextTick();
    expect(document.activeElement).toBe(kept ? el : v.$(".ws-home__title"));
    // Settled either way: the heading does not take it later.
    expect(v.events).toEqual([["focused"]]);
    other.remove();
  });

  it("not asked: the focus is left alone", async () => {
    render(model());
    await nextTick();
    expect(document.activeElement).toBe(document.body);
  });
});

// jsdom lays nothing out: the rules here, their effect in a browser.
describe("HomeView: layout", () => {
  const source = (file: string) => strip(readFileSync(resolve(__dirname, "..", file), "utf8"));
  const css = source("HomeView.vue");

  it("Go to tab ends the card's title row", () => {
    const v = render(model({ forYou: [group("a", [permission("a")])] }));
    const title = v.$(".ws-perm__title")!;
    expect(title.lastElementChild).toBe(v.$(".ws-home__go"));
    expect(v.$(".ws-perm")!.querySelector("button")).toBe(v.$(".ws-home__go"));
    expect(ruleBodies(css, ".ws-home__go")).toContain("margin-left: auto");
  });

  it("a card's focus ring is inside it, and its reason field has the workspace's", () => {
    expect(ruleBodies(css, ".ws-home__item--card:focus-visible")).toContain("outline-offset: -2px");
    expect(ruleBodies(source("PermissionCard.vue"), ".ws-perm__reason:focus-visible")).toContain("var(--ws-focus)");
  });

  it("the heading, focused by program only, has no ring", () => {
    expect(ruleBodies(css, ".ws-home__title:focus")).toContain("outline: none");
    expect(ruleBodies(css, ".ws-home__title:focus-visible")).toBe("");
  });

  it("in a narrow centre, a pull request's title takes the row and its button the line under the text", () => {
    const narrow = /@container \(max-width: \d+px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? "";
    expect(ruleBodies(narrow, ".ws-home__unowned .ws-home__line")).toContain("flex-basis: calc(100% - 18px)");
    expect(ruleBodies(narrow, ".ws-home__unowned .ws-home__make-task")).toContain("margin-left: 18px");
  });
});
