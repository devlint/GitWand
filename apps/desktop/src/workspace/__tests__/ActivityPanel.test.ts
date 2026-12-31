// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import ActivityPanel from "../ActivityPanel.vue";
import { tw } from "../../utils/workspaceStrings";
import type { FeedEntry, FeedKind } from "../activityFeed";
import { activityFilter } from "../activityFilter";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";

// Noon local time, so "yesterday" and "three days ago" stay on their own local days.
const NOW = new Date(2026, 11, 7, 12, 0, 0).getTime();
const HOUR = 60 * 60 * 1000;

const entry = (id: string, at: number, kind: FeedKind = "blocked", extra: Partial<FeedEntry> = {}): FeedEntry => ({
  id,
  at,
  kind,
  repoPath: "/repo",
  taskPath: `/wt/${id}`,
  title: `title-${id}`,
  body: `body-${id}`,
  read: false,
  ...extra,
});

const mounted: Array<() => void> = [];
function render(
  entries: FeedEntry[],
  labelOf: (e: FeedEntry) => { task: string; gone: boolean } = (e) => ({ task: `task-${e.id}`, gone: false }),
  now = NOW,
) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const events: unknown[][] = [];
  const list = shallowRef(entries);
  const label = shallowRef(labelOf);
  const app = createApp({
    render: () =>
      h(ActivityPanel, {
        entries: list.value,
        labelOf: label.value,
        now,
        onGo: (e: FeedEntry) => events.push(["go", e.id]),
        onLaunch: (e: FeedEntry) => events.push(["launch", e.id]),
        onMarkAllRead: (f: string) => events.push(["markAllRead", f]),
        onClear: (f: string) => events.push(["clear", f]),
        onClose: () => events.push(["close"]),
      } as never),
  });
  app.mount(host);
  mounted.push(() => (app.unmount(), host.remove()));
  return { host, events, list, label };
}
const rows = (host: Element) => [...host.querySelectorAll(".ws-activity__row")];
const buttonNamed = (host: Element, text: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text);

describe("ActivityPanel", () => {
  afterEach(() => {
    while (mounted.length) mounted.pop()!();
    activityFilter.value = "all";
  });

  describe("filters", () => {
    const chip = (host: Element, id: string) => host.querySelector<HTMLButtonElement>(`[data-filter="${id}"]`)!;
    const count = (host: Element, id: string) => chip(host, id).querySelector(".ws-activity__count")?.textContent ?? null;
    const shown = (host: Element) => rows(host).map((r) => r.getAttribute("data-entry"));
    const mixed = () => [
      entry("agent", NOW - 1),
      entry("bot", NOW - 2, "bot-skipped", { read: true }),
      entry("pr", NOW - 3, "review-requested"),
      entry("ci", NOW - 4, "ci-failed", { read: true }),
    ];

    it("shows the kinds of the one chosen, and keeps it when the panel opens again", async () => {
      const { host } = render(mixed());
      expect(shown(host)).toEqual(["agent", "bot", "pr", "ci"]);
      for (const [id, want] of [["agents", ["agent", "bot"]], ["pr", ["pr"]], ["ci", ["ci"]]] as const) {
        chip(host, id).click();
        await nextTick();
        expect(shown(host)).toEqual(want);
        expect(chip(host, id).getAttribute("aria-pressed")).toBe("true");
        expect(host.querySelectorAll('[aria-pressed="true"]')).toHaveLength(1);
      }
      mounted.pop()!();
      expect(shown(render(mixed()).host)).toEqual(["ci"]);
    });

    it("counts the unread of each, whatever is shown, as the bell does", async () => {
      const { host } = render(mixed(), (e) => ({ task: e.id, gone: e.id === "pr" }));
      chip(host, "ci").click();
      await nextTick();
      expect(["all", "agents", "pr", "ci"].map((id) => count(host, id))).toEqual(["1", "1", null, null]);
    });

    it("Mark all read and Clear cover what is shown", async () => {
      const { host, events } = render(mixed());
      chip(host, "ci").click();
      await nextTick();
      expect(buttonNamed(host, tw("feed.markAllRead"))!.disabled).toBe(true);
      buttonNamed(host, tw("feed.clear"))!.click();
      expect(events).toEqual([["clear", "ci"]]);
    });

    it("says when a filter has nothing, the filters still there; none on an empty feed", async () => {
      const { host, list } = render([entry("a", NOW)]);
      chip(host, "ci").click();
      await nextTick();
      expect(host.textContent).toContain(tw("feed.filterEmpty"));
      expect(chip(host, "agents")).not.toBeNull();
      expect(buttonNamed(host, tw("feed.clear"))!.disabled).toBe(true);
      list.value = [];
      await nextTick();
      expect(host.textContent).toContain(tw("feed.empty"));
      expect(chip(host, "all")).toBeNull();
    });
  });

  it("has the id the bell's aria-controls names", () => {
    const { host } = render([]);
    expect(host.querySelector(".ws-activity")?.id).toBe("ws-activity-panel");
  });

  it("empty: Nothing yet", () => {
    const { host } = render([]);
    expect(host.textContent).toContain(tw("feed.empty"));
    expect(rows(host)).toHaveLength(0);
  });

  it("lists newest first, grouped by day: Today, Yesterday, then the date", () => {
    const older = NOW - 3 * 24 * HOUR;
    const { host } = render([
      entry("old", older),
      entry("today", NOW - HOUR),
      entry("yday", NOW - 24 * HOUR),
      entry("today2", NOW - 2 * HOUR),
    ]);
    const heads = [...host.querySelectorAll(".ws-activity__day")].map((d) => d.textContent?.trim());
    expect(heads).toHaveLength(3);
    expect(heads[0]).toBe(tw("feed.today"));
    expect(heads[1]).toBe(tw("feed.yesterday"));
    expect(heads[2]).not.toBe(tw("feed.today"));
    expect(heads[2]).not.toBe(tw("feed.yesterday"));
    expect(heads[2]).toBeTruthy();
    expect(rows(host).map((r) => r.getAttribute("data-entry"))).toEqual(["today", "today2", "yday", "old"]);
  });

  it("a row shows time, task label, title and body; no body when empty", () => {
    const at = NOW - HOUR;
    const { host } = render([entry("a", at), entry("b", at - HOUR, "pr-new", { body: "" })]);
    const [a, b] = rows(host);
    expect(a.querySelector(".ws-activity__time")?.textContent?.trim()).toBeTruthy();
    expect(a.querySelector(".ws-activity__task")?.textContent).toContain("task-a");
    expect(a.querySelector(".ws-activity__title")?.textContent).toContain("title-a");
    expect(a.querySelector(".ws-activity__body")?.textContent).toContain("body-a");
    expect(b.querySelector(".ws-activity__body")).toBeNull();
    expect(a.querySelector("svg")).not.toBeNull();
  });

  it("a review's decision is said in words, not as the forge's code", () => {
    const { host } = render([entry("a", NOW, "review-decided", { title: "CHANGES_REQUESTED — #9: Fix it" })]);
    expect(host.querySelector(".ws-activity__title")!.textContent).toBe("Changes requested — #9: Fix it");
  });

  it("unread rows carry the unread class", () => {
    const { host } = render([entry("a", NOW - HOUR), entry("b", NOW - 2 * HOUR, "blocked", { read: true })]);
    const [a, b] = rows(host);
    expect(a.classList.contains("ws-activity__row--unread")).toBe(true);
    expect(b.classList.contains("ws-activity__row--unread")).toBe(false);
  });

  it("click goes: a row emits go with its entry", () => {
    const { host, events } = render([entry("a", NOW - HOUR)]);
    const row = rows(host)[0];
    expect(row.tagName).toBe("BUTTON");
    (row as HTMLButtonElement).click();
    expect(events).toEqual([["go", "a"]]);
  });

  it("a gone task's row is not a button, emits nothing, says no longer open", () => {
    const { host, events } = render([entry("a", NOW - HOUR)], (e) => ({ task: `task-${e.id}`, gone: true }));
    const row = rows(host)[0] as HTMLElement;
    expect(row.tagName).not.toBe("BUTTON");
    expect(row.querySelector("button")).toBeNull();
    expect(row.textContent).toContain(tw("feed.gone"));
    expect(row.classList.contains("ws-activity__row--gone")).toBe(true);
    row.click();
    expect(events).toEqual([]);
  });

  it("gone task row becomes clickable when the task is back", async () => {
    const { host, label, events } = render([entry("a", NOW - HOUR)], (e) => ({ task: `task-${e.id}`, gone: true }));
    expect(rows(host)[0].tagName).not.toBe("BUTTON");
    label.value = (e) => ({ task: `task-${e.id}`, gone: false });
    await nextTick();
    const row = rows(host)[0] as HTMLButtonElement;
    expect(row.tagName).toBe("BUTTON");
    expect(row.textContent).not.toContain(tw("feed.gone"));
    row.click();
    expect(events).toEqual([["go", "a"]]);
  });

  it("Mark all read emits markAllRead; Clear emits clear", () => {
    const { host, events } = render([entry("a", NOW - HOUR)]);
    buttonNamed(host, tw("feed.markAllRead"))!.click();
    buttonNamed(host, tw("feed.clear"))!.click();
    expect(events).toEqual([["markAllRead", "all"], ["clear", "all"]]);
  });

  it("Mark all read and Clear are disabled when there is nothing", () => {
    const { host } = render([]);
    expect(buttonNamed(host, tw("feed.markAllRead"))!.disabled).toBe(true);
    expect(buttonNamed(host, tw("feed.clear"))!.disabled).toBe(true);
  });

  it("Mark all read is disabled when everything is read", () => {
    const { host } = render([entry("a", NOW - HOUR, "blocked", { read: true })]);
    expect(buttonNamed(host, tw("feed.markAllRead"))!.disabled).toBe(true);
    expect(buttonNamed(host, tw("feed.clear"))!.disabled).toBe(false);
  });

  it("Esc emits close and returns the focus to the bell", () => {
    const bell = document.createElement("button");
    bell.setAttribute("data-activity-toggle", "");
    document.body.appendChild(bell);
    try {
      const { events } = render([entry("a", NOW - HOUR)]);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(events).toEqual([["close"]]);
      expect(document.activeElement).toBe(bell);
    } finally {
      bell.remove();
    }
  });

  it("the close button emits close and returns the focus to the bell", () => {
    const bell = document.createElement("button");
    bell.setAttribute("data-activity-toggle", "");
    document.body.appendChild(bell);
    try {
      const { host, events } = render([]);
      host.querySelector<HTMLButtonElement>(".ws-activity__close")!.click();
      expect(events).toEqual([["close"]]);
      expect(document.activeElement).toBe(bell);
    } finally {
      bell.remove();
    }
  });

  it("Esc already handled, or under a modal dialog, is not ours", () => {
    const { events } = render([entry("a", NOW - HOUR)]);
    const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    handled.preventDefault();
    document.dispatchEvent(handled);
    const modal = document.createElement("div");
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    document.body.appendChild(modal);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    modal.remove();
    expect(events).toEqual([]);
  });

  it("a click outside emits close, a click inside or on the bell does not", () => {
    const bell = document.createElement("button");
    bell.setAttribute("data-activity-toggle", "");
    document.body.appendChild(bell);
    try {
      const { host, events } = render([entry("a", NOW - HOUR)]);
      host.querySelector(".ws-activity")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      bell.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      expect(events).toEqual([]);
      document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      expect(events).toEqual([["close"]]);
    } finally {
      bell.remove();
    }
  });

  it("a click in a modal dialog on top (Clear's question) does not close", () => {
    const { events } = render([entry("a", NOW - HOUR)]);
    const modal = document.createElement("div");
    modal.setAttribute("aria-modal", "true");
    const button = document.createElement("button");
    modal.appendChild(button);
    document.body.appendChild(modal);
    try {
      button.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      expect(events).toEqual([]);
    } finally {
      modal.remove();
    }
  });

  it("never takes the focus on opening", async () => {
    const elsewhere = document.createElement("input");
    document.body.appendChild(elsewhere);
    try {
      elsewhere.focus();
      render([entry("a", NOW - HOUR)]);
      await nextTick();
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it("Esc or a click outside leaves the focus where it is (a terminal keeps it)", () => {
    const bell = document.createElement("button");
    bell.setAttribute("data-activity-toggle", "");
    const terminal = document.createElement("textarea");
    document.body.append(bell, terminal);
    try {
      const { events } = render([entry("a", NOW - HOUR)]);
      terminal.focus();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(events).toEqual([["close"]]);
      expect(document.activeElement).toBe(terminal);
      terminal.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
      expect(events).toEqual([["close"], ["close"]]);
      expect(document.activeElement).toBe(terminal);
    } finally {
      bell.remove();
      terminal.remove();
    }
  });

  it("Esc with the focus in the panel gives it to the bell", () => {
    const bell = document.createElement("button");
    bell.setAttribute("data-activity-toggle", "");
    document.body.appendChild(bell);
    try {
      const { host } = render([entry("a", NOW - HOUR)]);
      (rows(host)[0] as HTMLButtonElement).focus();
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      expect(document.activeElement).toBe(bell);
    } finally {
      bell.remove();
    }
  });

  it("an entry recorded after midnight while open is under Today", () => {
    const lateEvening = new Date(2026, 11, 6, 23, 0, 0).getTime();
    const afterMidnight = new Date(2026, 11, 7, 0, 30, 0).getTime();
    const { host } = render([entry("new", afterMidnight), entry("old", lateEvening - HOUR)], undefined, lateEvening);
    const heads = [...host.querySelectorAll(".ws-activity__day")].map((d) => d.textContent?.trim());
    expect(heads).toEqual([tw("feed.today"), tw("feed.yesterday")]);
  });

  it("asks each row's label once per render", () => {
    let calls = 0;
    render([entry("a", NOW - HOUR), entry("b", NOW - 2 * HOUR)], (e) => (calls++, { task: `task-${e.id}`, gone: false }));
    expect(calls).toBe(2);
  });

  it("an unread row says so to a screen reader", () => {
    const { host } = render([entry("a", NOW - HOUR), entry("b", NOW - 2 * HOUR, "blocked", { read: true })]);
    const [a, b] = rows(host);
    expect(a.querySelector(".ws-activity__sr")?.textContent).toBe(tw("feed.unreadRow"));
    expect(b.querySelector(".ws-activity__sr")).toBeNull();
  });

  it("the panel is a popover with the shared head", () => {
    const { host } = render([entry("a", NOW - HOUR)]);
    expect(host.querySelector("#ws-activity-panel")?.classList.contains("ws-popover")).toBe(true);
    const head = host.querySelector(".ws-activity__head");
    expect(head?.classList.contains("ws-pane-head")).toBe(true);
    expect(head?.querySelector(".ws-pane-head__icon")?.getAttribute("aria-hidden")).toBe("true");
    expect(head?.querySelector(".ws-activity__heading")?.classList.contains("ws-pane-head__title")).toBe(true);
    expect(head?.querySelector(".ws-activity__close")?.classList.contains("ws-pane-head__close")).toBe(true);
  });

  it("Mark all read and Clear are small secondary buttons", () => {
    const { host } = render([entry("a", NOW - HOUR)]);
    for (const text of [tw("feed.markAllRead"), tw("feed.clear")]) {
      const b = buttonNamed(host, text)!;
      expect(b.classList.contains("ws-btn--secondary"), text).toBe(true);
      expect(b.classList.contains("ws-btn--sm"), text).toBe(true);
      expect(b.classList.contains("btn--ghost"), text).toBe(false);
    }
  });

  it("empty: the empty state with the bell", () => {
    const { host } = render([]);
    const empty = host.querySelector(".ws-empty.ws-activity__empty")!;
    expect(empty.textContent).toContain(tw("feed.empty"));
    expect(empty.querySelector("button")).toBeNull();
    expect(empty.querySelector(".ws-empty__icon svg")).not.toBeNull();
  });

  it("each row carries its tone", () => {
    const { host } = render([
      entry("a", NOW - HOUR, "blocked"),
      entry("b", NOW - 2 * HOUR, "ci-failed"),
      entry("c", NOW - 3 * HOUR, "pr-closed"),
    ]);
    expect(rows(host).map((r) => r.getAttribute("data-tone"))).toEqual(["waiting", "danger", "idle"]);
  });

  describe("run it by hand", () => {
    const launch = { key: "fix-ci", prNumber: 7, prUrl: "https://github.com/o/r/pull/7", headSha: "abc123" };
    const skipped = (id: string, extra: Partial<FeedEntry> = {}) =>
      entry(id, NOW - HOUR, "bot-skipped", { launch, actionName: "Fix the CI", ...extra });
    const launchButton = (host: Element) => host.querySelector<HTMLButtonElement>(".ws-activity__launch");

    it("an entry with launch shows Run <Action>…; a click emits launch with the entry, not go", () => {
      const { host, events } = render([skipped("a")]);
      const btn = launchButton(host)!;
      expect(btn).not.toBeNull();
      expect(btn.textContent?.trim()).toBe(tw("feed.launchByHand", "Fix the CI"));
      expect(btn.textContent?.trim()).toBe("Run Fix the CI…");
      expect(btn.classList.contains("ws-btn--secondary")).toBe(true);
      expect(btn.classList.contains("ws-btn--sm")).toBe(true);
      btn.click();
      expect(events).toEqual([["launch", "a"]]);
    });

    it("an entry without launch shows no button", () => {
      const { host } = render([entry("a", NOW - HOUR, "bot-skipped"), entry("b", NOW - 2 * HOUR, "blocked")]);
      expect(launchButton(host)).toBeNull();
      expect(host.querySelectorAll("li button:not(.ws-activity__row)")).toHaveLength(0);
    });

    it("the button sits in the row's item, after the row, never inside it", () => {
      const { host } = render([skipped("a")]);
      const row = rows(host)[0];
      expect(row.querySelector("button")).toBeNull();
      const btn = launchButton(host)!;
      expect(btn.parentElement?.tagName).toBe("LI");
      expect(btn.parentElement).toBe(row.parentElement);
      expect(row.nextElementSibling).toBe(btn);
    });

    it("without an action name, the button names the key", () => {
      const { host } = render([skipped("a", { actionName: undefined })]);
      expect(launchButton(host)!.textContent?.trim()).toBe(tw("feed.launchByHand", "fix-ci"));
    });

    it("a gone task's entry shows no button", () => {
      const { host } = render([skipped("a")], (e) => ({ task: `task-${e.id}`, gone: true }));
      expect(launchButton(host)).toBeNull();
    });

    it("a bot-started row carries the working tone", () => {
      const { host } = render([entry("a", NOW - HOUR, "bot-started")]);
      expect(rows(host)[0].getAttribute("data-tone")).toBe("working");
    });
  });

  it("no --alert class is left", () => {
    const { host } = render([entry("a", NOW - HOUR, "blocked"), entry("b", NOW - 2 * HOUR, "ci-failed")]);
    expect(host.querySelector(".ws-activity__row--alert")).toBeNull();
  });
});

describe("ActivityPanel source", () => {
  const src = readFileSync(resolve(__dirname, "../ActivityPanel.vue"), "utf8");
  const style = strip(/<style scoped[^>]*>([\s\S]*?)<\/style>/.exec(src)![1]);

  it("no scoped frame property is left on .ws-activity", () => {
    const body = ruleBodies(style, ".ws-activity");
    for (const p of ["background", "border", "border-radius", "box-shadow"]) {
      expect(body, p).not.toMatch(new RegExp(`(^|[;\\s])${p}\\s*:`));
    }
  });

  it("a gone task is muted by colour, never opacity", () => {
    expect(ruleBodies(style, ".ws-activity__row--gone .ws-activity__task")).toContain("color: var(--ws-text-muted)");
    expect(style).not.toContain("opacity");
  });

  it("the tone rules use the status-ring variables", () => {
    const tone = (t: string) => ruleBodies(style, `.ws-activity__row[data-tone="${t}"] .ws-activity__icon`);
    expect(tone("waiting")).toContain("var(--ws-waiting-ring)");
    expect(tone("you")).toContain("var(--ws-you)");
    expect(tone("pr")).toContain("var(--ws-pr-ring)");
    expect(tone("danger")).toContain("var(--ws-danger-text)");
    expect(tone("working")).toContain("var(--ws-working)");
  });

  it("no --color- token, no pill, no transition or animation", () => {
    expect(style).not.toContain("--color-");
    expect(style).not.toContain("--radius-pill");
    expect(style).not.toContain("9999px");
    expect(style).not.toMatch(/transition|animation/);
  });
});
