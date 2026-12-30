// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApp, type App } from "vue";
import SessionStatusBar from "../SessionStatusBar.vue";
import { tw } from "../../utils/workspaceStrings";
import { useI18n } from "../../composables/useI18n";
import type { StatusChips } from "../sessionChrome";
import type { FreshnessView } from "../useBranchFreshness";

let app: App | null = null;
const host = document.createElement("div");
document.body.appendChild(host);
afterEach(() => {
  app?.unmount();
  app = null;
  host.innerHTML = "";
});
/** What each element's v-tooltip was given. */
const tooltips = new Map<Element, unknown>();
function mount(chips: StatusChips | null, onRestore?: () => void, restoreOpens?: boolean, extra: Record<string, unknown> = {}) {
  app = createApp(SessionStatusBar, { chips, onRestore, ...(restoreOpens === undefined ? {} : { restoreOpens }), ...extra });
  app.directive("tooltip", {
    mounted: (el, b) => void tooltips.set(el, b.value),
    updated: (el, b) => void tooltips.set(el, b.value),
  });
  app.mount(host);
  return host.querySelector<HTMLElement>(".ws-statusbar")!;
}

describe("SessionStatusBar", () => {
  it("the agent chip shows icon, name and status", () => {
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "Working" }, restorePoints: null });
    const chip = bar.querySelector(".ws-statusbar__agent")!;
    expect(chip.classList.contains("ws-statusbar__chip")).toBe(true);
    expect(chip.querySelector("svg")).not.toBeNull();
    expect(chip.textContent).toContain("Claude Code");
    expect(chip.querySelector(".ws-statusbar__status")!.textContent).toBe("· Working");
  });

  it("hides the separator dot and the icon from screen readers", () => {
    for (const type of ["claude", "codex", "opencode", "antigravity", "vibe"] as const) {
      const bar = mount({ agent: { type, name: "N", status: "Working" }, restorePoints: null });
      expect(bar.querySelector(".ws-statusbar__status > span")!.getAttribute("aria-hidden")).toBe("true");
      expect(bar.querySelector(".ws-statusbar__agent")!.firstElementChild!.getAttribute("aria-hidden")).toBe("true");
      app?.unmount();
      host.innerHTML = "";
    }
  });

  it("leaves the status out when there is none", () => {
    const bar = mount({ agent: { type: "codex", name: "Codex", status: "" }, restorePoints: null });
    expect(bar.querySelector(".ws-statusbar__status")).toBeNull();
  });

  it("says how long a working agent has been silent, in words", () => {
    const chips: StatusChips = { agent: { type: "claude", name: "Claude Code", status: "Working" }, restorePoints: null };
    expect(mount(chips).querySelector(".ws-statusbar__silent")).toBeNull();
    app?.unmount();
    const chip = mount(chips, undefined, undefined, { silent: 6 }).querySelector(".ws-statusbar__silent")!;
    expect(chip.textContent).toBe("No output for 6 min");
    expect(tooltips.get(chip)).toBe(tw("statusBar.silentTip"));
  });

  it("Interrupt and Stop emit; a refused one says why and does nothing", () => {
    const onInterrupt = vi.fn();
    const onStop = vi.fn();
    const chips: StatusChips = { agent: { type: "claude", name: "Claude Code", status: "Working", model: "claude-opus-4-8" }, restorePoints: null };
    const bar = mount(chips, undefined, undefined, { controls: { interrupt: { why: "" }, stop: { busy: false }, line: "" }, onInterrupt, onStop });
    expect(bar.querySelector(".ws-statusbar__model")!.textContent).toContain("claude-opus-4-8");
    bar.querySelector<HTMLElement>(".ws-statusbar__interrupt")!.click();
    bar.querySelector<HTMLElement>(".ws-statusbar__stop")!.click();
    expect(onInterrupt).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
    app?.unmount();
    host.innerHTML = "";
    const refused = mount(chips, undefined, undefined, { controls: { interrupt: { why: "The agent is not working." }, stop: { busy: true }, line: "No reaction" }, onInterrupt, onStop });
    const interrupt = refused.querySelector<HTMLElement>(".ws-statusbar__interrupt")!;
    expect(interrupt.getAttribute("aria-disabled")).toBe("true");
    expect(interrupt.getAttribute("aria-label")).toContain("The agent is not working.");
    expect(tooltips.get(interrupt)).toBe(interrupt.getAttribute("aria-label"));
    interrupt.click();
    refused.querySelector<HTMLElement>(".ws-statusbar__stop")!.click();
    expect(onInterrupt).toHaveBeenCalledTimes(1);
    expect(onStop).toHaveBeenCalledTimes(1);
    expect(refused.querySelector('[role="status"]')!.textContent).toBe("No reaction");
  });

  it("without controls or a model: neither buttons nor chip", () => {
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "Working" }, restorePoints: null });
    expect(bar.querySelector("button")).toBeNull();
    expect(bar.children.length).toBe(1);
    expect(bar.textContent!.replace(/\s+/g, " ").trim()).toBe("Claude Code· Working");
  });

  it("the bar is a labelled group", () => {
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "" }, restorePoints: null });
    expect(bar.getAttribute("role")).toBe("group");
    expect(bar.getAttribute("aria-label")).toBe(tw("statusBar.label"));
    expect(tw("statusBar.label")).toBe("Session status");
  });

  it("source: chips take the small radius, never a pill", () => {
    const src = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8");
    const style = src.slice(src.indexOf("<style"));
    const chip = style.match(/\.ws-statusbar__chip \{([^}]*)\}/)![1];
    expect(chip).toMatch(/border-radius:\s*var\(--ws-radius-sm\)/);
    expect(style).not.toMatch(/--radius-pill|9999px/);
  });

  it("the chip opens the restore view and says how many", () => {
    let opened = 0;
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "" }, restorePoints: 3 }, () => opened++);
    const chip = bar.querySelector<HTMLButtonElement>("button.ws-statusbar__restore")!;
    expect(chip.type).toBe("button");
    expect(chip.classList.contains("ws-statusbar__chip")).toBe(true);
    expect(chip.getAttribute("aria-label")).toBe("3 restore points, show");
    expect(chip.querySelector("svg")).not.toBeNull();
    expect(chip.textContent).toContain("3");
    chip.click();
    expect(opened).toBe(1);
    const one = mount({ agent: null, restorePoints: 1 });
    expect(one.querySelector(".ws-statusbar__restore")!.getAttribute("aria-label")).toBe("1 restore point, show");
  });

  it("the restore view able to open: the chip is a button (explicitly)", () => {
    let opened = 0;
    const bar = mount({ agent: null, restorePoints: 2 }, () => opened++, true);
    const chip = bar.querySelector<HTMLButtonElement>("button.ws-statusbar__restore")!;
    expect(chip).not.toBeNull();
    expect(chip.classList.contains("ws-statusbar__restore--static")).toBe(false);
    expect(tooltips.get(chip)).toBe("2 restore points, show");
    chip.click();
    expect(opened).toBe(1);
  });

  it("the restore view unable to open (rail disabled): the count is plain text, never a dead button", () => {
    let opened = 0;
    const bar = mount({ agent: { type: "claude", name: "Claude Code", status: "" }, restorePoints: 3 }, () => opened++, false);
    expect(bar.querySelector("button")).toBeNull();
    const chip = bar.querySelector<HTMLElement>(".ws-statusbar__restore")!;
    expect(chip.tagName).toBe("SPAN");
    // The same look: the chip classes, the icon and the count.
    expect([...chip.classList]).toEqual(expect.arrayContaining(["ws-statusbar__chip", "ws-statusbar__restore", "ws-statusbar__restore--static"]));
    expect(chip.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(chip.querySelector('span[aria-hidden="true"]')!.textContent).toBe("3");
    // Not interactive: no tab stop, no role, no "show" in what it says.
    expect(chip.hasAttribute("tabindex")).toBe(false);
    expect(chip.hasAttribute("role")).toBe(false);
    expect(chip.querySelector(".ws-statusbar__sr")!.textContent).toBe("3 restore points");
    // The same hover hint as the button, without its "show".
    expect(tooltips.get(chip)).toBe("3 restore points");
    chip.click();
    expect(opened).toBe(0);
    const one = mount({ agent: null, restorePoints: 1 }, undefined, false);
    expect(one.querySelector(".ws-statusbar__sr")!.textContent).toBe("1 restore point");
  });

  it("source: only the button chip takes the pointer and the hover colour", () => {
    const style = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
    const css = style.slice(style.indexOf("<style"));
    expect(css).toMatch(/\nbutton\.ws-statusbar__restore \{[^}]*cursor:\s*pointer;/);
    expect(css).toMatch(/\nbutton\.ws-statusbar__restore:hover \{/);
    expect(css).not.toMatch(/\n\.ws-statusbar__restore:hover/);
    expect(css.match(/\n\.ws-statusbar__restore \{([^}]*)\}/)![1]).not.toMatch(/cursor/);
    expect(css).toMatch(/\n\.ws-statusbar__restore--static \{[^}]*cursor:\s*default;/);
  });

  it("source: WorkspaceBody lets the chip open the view only while the rail is enabled", () => {
    const body = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf-8");
    const tag = body.match(/<SessionStatusBar[\s\S]*?\/>/)![0];
    expect(tag).toMatch(/:restore-opens="railState\.disabledReason === null"/);
    expect(tag).toMatch(/@restore="showRestoreView"/);
  });

  it("with a count and a shell tab, the bar shows the restore chip alone", () => {
    const bar = mount({ agent: null, restorePoints: 2 });
    expect(bar.querySelector(".ws-statusbar__agent")).toBeNull();
    expect(bar.children.length).toBe(1);
    expect(bar.querySelector(".ws-statusbar__restore")).not.toBeNull();
  });

  it("no chip without a count", () => {
    const bar = mount({ agent: { type: "claude", name: "C", status: "" }, restorePoints: null });
    expect(bar.querySelector(".ws-statusbar__restore")).toBeNull();
  });

  it("source: the button chip has a focus ring, and only the button", () => {
    const src = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8");
    const css = src.slice(src.indexOf("<style"));
    expect(css).toMatch(/\nbutton\.ws-statusbar__restore:focus-visible \{/);
    expect(css).not.toMatch(/\n\.ws-statusbar__restore(?:--static)?:focus-visible/);
  });
});

// ─── Branch freshness: the remote chip, Pull / Push, the target chip, the line ───────────

const AT = new Date(2026, 11, 15, 14, 2).getTime();
function fresh(over: Partial<FreshnessView> = {}): FreshnessView {
  return {
    remote: { kind: "up-to-date", stale: false, lastOk: AT },
    remoteRef: "origin/main",
    target: null,
    pull: { offer: null, refusal: null },
    push: { offered: false, refusal: null },
    busy: null,
    line: null,
    ...over,
  };
}
/** Mounts the bar with freshness only (no agent, no restore chip); records the emits. */
function mountFresh(f: FreshnessView, uncommitted: number | null = null) {
  const emitted: Array<[string, ...unknown[]]> = [];
  const bar = mount(null, undefined, undefined, {
    freshness: f,
    uncommitted,
    onRefresh: () => emitted.push(["refresh"]),
    onPull: (a: boolean) => emitted.push(["pull", a]),
    onPush: (a: boolean) => emitted.push(["push", a]),
    onOpenIntegration: () => emitted.push(["openIntegration"]),
  });
  return { bar, emitted };
}
const remoteChip = (bar: HTMLElement) => bar.querySelector<HTMLButtonElement>("button.ws-statusbar__remote")!;
const text = (el: Element) => el.textContent!.replace(/\s+/g, " ").trim();
/** The time as the component formats it: the UI locale ("en" here), never the system's. */
const time = new Date(AT).toLocaleTimeString(useI18n().locale.value, { hour: "2-digit", minute: "2-digit" });

describe("SessionStatusBar — freshness", () => {
  it("with freshness alone (no chips) the bar still renders", () => {
    const { bar } = mountFresh(fresh());
    expect(bar).not.toBeNull();
    expect(bar.querySelector(".ws-statusbar__agent")).toBeNull();
    expect(remoteChip(bar)).not.toBeNull();
  });

  it("counts in words, only the non-zero parts, pull first; the name says what is shown", () => {
    const counts = (ahead: number, behind: number) => mountFresh(fresh({ remote: { kind: "counts", ahead, behind, stale: false, lastOk: AT } })).bar;
    const parts = (bar: HTMLElement) => [...remoteChip(bar).querySelectorAll(".ws-statusbar__part")].map(text);
    expect(parts(counts(3, 2))).toEqual(["2 commits to pull from origin/main", "3 commits to push to origin/main"]);
    expect(parts(counts(0, 4))).toEqual(["4 commits to pull from origin/main"]);
    const bar = counts(1, 0);
    expect(parts(bar)).toEqual(["1 commit to push to origin/main"]);
    expect(bar.querySelector(".ws-statusbar__remote b")!.textContent).toBe("1 commit");
    expect(remoteChip(bar).getAttribute("aria-label")).toContain("1 commit to push to origin/main.");
  });

  it("Pull and Push carry their counts; not while they run, nor when unpublished", () => {
    const over = { pull: { offer: { kind: "ff" }, refusal: null }, push: { offered: true, refusal: null } } as Partial<FreshnessView>;
    const labels = (o: Partial<FreshnessView>) => {
      const { bar } = mountFresh(fresh({ ...over, ...o }));
      return [text(bar.querySelector(".ws-statusbar__pull")!), text(bar.querySelector(".ws-statusbar__push")!)];
    };
    const remote = { kind: "counts", ahead: 3, behind: 2, stale: false, lastOk: AT } as const;
    expect(labels({ remote })).toEqual(["Pull2", "Push3"]);
    expect(labels({ remote, busy: "push" })).toEqual(["Pull2", tw("integration.pushing")]);
    expect(labels({ remote, busy: "pull" })).toEqual([tw("freshness.pulling"), "Push3"]);
    expect(labels({ remote: { kind: "unpublished" } })).toEqual(["Pull", "Push"]);
  });

  it("the files left to commit: none, one, several; nothing when not known", () => {
    const files = (n: number | null) => mountFresh(fresh(), n).bar.querySelector(".ws-statusbar__files")?.textContent;
    expect(files(0)).toBe("Nothing to commit");
    expect(files(1)).toBe("1 file to commit");
    expect(files(4)).toBe("4 files to commit");
    expect(files(null)).toBeUndefined();
  });

  it("up to date: a check, its words for screen readers, the last check time in the tooltip", () => {
    const { bar } = mountFresh(fresh());
    const chip = remoteChip(bar);
    expect(chip.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(chip.getAttribute("aria-label")).toContain(tw("statusBar.upToDate", "origin/main"));
    expect(String(tooltips.get(chip))).toContain(tw("freshness.lastChecked", time));
  });

  it("state colours: up to date says so in green, behind is amber, stale or ahead is neither", () => {
    let { bar } = mountFresh(fresh());
    expect(remoteChip(bar).classList.contains("ws-statusbar__remote--ok")).toBe(true);
    // The word beside the check, not the check alone (hidden: the label already says it).
    expect(text(remoteChip(bar))).toBe(tw("statusBar.upToDate", "origin/main"));
    expect(remoteChip(bar).querySelector(".ws-statusbar__part")!.getAttribute("aria-hidden")).toBe("true");
    ({ bar } = mountFresh(fresh({ remote: { kind: "counts", ahead: 1, behind: 2, stale: false, lastOk: AT } })));
    expect(remoteChip(bar).classList.contains("ws-statusbar__remote--behind")).toBe(true);
    expect(remoteChip(bar).classList.contains("ws-statusbar__remote--ok")).toBe(false);
    ({ bar } = mountFresh(fresh({ remote: { kind: "counts", ahead: 1, behind: 0, stale: false, lastOk: AT } })));
    expect(remoteChip(bar).className).not.toMatch(/--ok|--behind/);
    // A count kept from before a failed fetch stays muted: no state colour.
    ({ bar } = mountFresh(fresh({ remote: { kind: "counts", ahead: 0, behind: 2, stale: true, lastOk: AT } })));
    expect(remoteChip(bar).className).not.toMatch(/--ok|--behind/);
    ({ bar } = mountFresh(fresh({ remote: { kind: "up-to-date", stale: true, lastOk: AT } })));
    expect(remoteChip(bar).className).not.toMatch(/--ok|--behind/);
  });

  it("Pull is the primary button when it can run; refused or busy it is secondary", () => {
    const offer = { kind: "ff" } as FreshnessView["pull"]["offer"];
    const behind = { kind: "counts", ahead: 0, behind: 2, stale: false, lastOk: AT } as const;
    const pullBtn = (bar: HTMLElement) => bar.querySelector<HTMLButtonElement>(".ws-statusbar__pull")!;
    let { bar } = mountFresh(fresh({ remote: behind, pull: { offer, refusal: null } }));
    expect(pullBtn(bar).classList.contains("ws-btn--primary")).toBe(true);
    expect(pullBtn(bar).classList.contains("ws-btn--secondary")).toBe(false);
    ({ bar } = mountFresh(fresh({ remote: behind, pull: { offer, refusal: { kind: "agent-working" } as FreshnessView["pull"]["refusal"] } })));
    expect(pullBtn(bar).classList.contains("ws-btn--secondary")).toBe(true);
    expect(pullBtn(bar).classList.contains("ws-btn--primary")).toBe(false);
    ({ bar } = mountFresh(fresh({ remote: behind, pull: { offer, refusal: null }, busy: "pull" })));
    expect(pullBtn(bar).classList.contains("ws-btn--secondary")).toBe(true);
  });

  it("source: the bar's text is one step brighter than muted; state colours use the theme's pairs", () => {
    const src = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8");
    const css = src.slice(src.indexOf("<style"));
    expect(css).toMatch(/\n\.ws-statusbar \{[^}]*color:\s*var\(--ws-text-secondary\);/);
    expect(css).toMatch(/\.ws-statusbar__remote--ok:hover[^{]*\{[^}]*color:\s*var\(--ws-pr-text\);/);
    expect(css).toMatch(/\.ws-statusbar__remote--behind[^{]*\.ws-statusbar__part--pull \{[^}]*color:\s*var\(--ws-waiting-text\);/);
  });

  it("the remote chip's name and tooltip are one text: the state is read once", () => {
    const { bar } = mountFresh(fresh({ remote: { kind: "counts", ahead: 1, behind: 2, stale: false, lastOk: AT } }));
    const chip = remoteChip(bar);
    expect(useI18n().locale.value).toBe("en");
    expect(chip.getAttribute("aria-label")).toBe(
      tw("freshness.remoteLabel", `2 commits to pull from origin/main. 1 commit to push to origin/main. ${tw("freshness.lastChecked", time)} ${tw("freshness.checkNow")}`),
    );
    expect(tooltips.get(chip)).toBe(chip.getAttribute("aria-label"));
  });

  it("unpublished: Not pushed", () => {
    const { bar } = mountFresh(fresh({ remote: { kind: "unpublished" } }));
    expect(text(remoteChip(bar))).toBe(tw("freshness.notPushed"));
  });

  it("unknown: why in words (an ellipsis before the first check), never a 0, and the same in the tooltip", () => {
    for (const reason of ["no-fetch-yet", "offline", "no-remote", "failed"] as const) {
      const { bar } = mountFresh(fresh({ remote: { kind: "unknown", reason, lastOk: null } }));
      const chip = remoteChip(bar);
      expect(chip.textContent).not.toMatch(/0/);
      const key = { "no-fetch-yet": "freshness.state.noFetchYet", offline: "freshness.state.offline", "no-remote": "freshness.state.noRemote", failed: "freshness.state.failed" }[reason] as Parameters<typeof tw>[0];
      expect(text(chip)).toBe(reason === "no-fetch-yet" ? "…" : tw(key));
      expect(String(tooltips.get(chip))).toContain(tw(key));
      expect(chip.getAttribute("aria-label")).toContain(tw(key));
      app?.unmount();
      host.innerHTML = "";
    }
  });

  it("stale: muted by a class, and the tooltip says the fetch failed", () => {
    const { bar } = mountFresh(fresh({ remote: { kind: "counts", ahead: 0, behind: 2, stale: true, lastOk: AT } }));
    const chip = remoteChip(bar);
    expect(chip.classList.contains("ws-statusbar__chip--stale")).toBe(true);
    expect(String(tooltips.get(chip))).toContain(tw("freshness.lastCheckedFailed", time));
    const live = mountFresh(fresh()).bar;
    expect(remoteChip(live).classList.contains("ws-statusbar__chip--stale")).toBe(false);
  });

  it("a click on the remote chip asks for a refresh", () => {
    const { bar, emitted } = mountFresh(fresh());
    remoteChip(bar).click();
    expect(emitted).toEqual([["refresh"]]);
  });

  it("Pull and Push show only when offered", () => {
    let { bar } = mountFresh(fresh());
    expect(bar.querySelector(".ws-statusbar__pull")).toBeNull();
    expect(bar.querySelector(".ws-statusbar__push")).toBeNull();
    ({ bar } = mountFresh(fresh({ pull: { offer: { kind: "ff" }, refusal: null }, push: { offered: true, refusal: null } })));
    expect(text(bar.querySelector(".ws-statusbar__pull")!)).toBe(tw("freshness.pull"));
    expect(text(bar.querySelector(".ws-statusbar__push")!)).toBe(tw("integration.push"));
    ({ bar } = mountFresh(fresh({ pull: { offer: { kind: "rebase" }, refusal: null } })));
    expect(text(bar.querySelector(".ws-statusbar__pull")!)).toBe(tw("freshness.pullRebase"));
  });

  it("Pull and Push emit without anyway", () => {
    const { bar, emitted } = mountFresh(fresh({ pull: { offer: { kind: "ff" }, refusal: null }, push: { offered: true, refusal: null } }));
    bar.querySelector<HTMLButtonElement>(".ws-statusbar__pull")!.click();
    bar.querySelector<HTMLButtonElement>(".ws-statusbar__push")!.click();
    expect(emitted).toEqual([["pull", false], ["push", false]]);
  });

  it("a refused Pull is disabled (still focusable) with the refusal as its tooltip, and does nothing", () => {
    const { bar, emitted } = mountFresh(fresh({ pull: { offer: { kind: "ff" }, refusal: { kind: "agent-working" } } }));
    const pull = bar.querySelector<HTMLButtonElement>(".ws-statusbar__pull")!;
    expect(pull.getAttribute("aria-disabled")).toBe("true");
    expect(pull.disabled).toBe(false);
    expect(tooltips.get(pull)).toBe(tw("freshness.pullAgentWorking"));
    pull.click();
    expect(emitted).toEqual([]);
    expect(bar.querySelector(".ws-statusbar__anyway")).toBeNull();
  });

  it("a rebase refused for an unknown agent offers Pull anyway", () => {
    const { bar, emitted } = mountFresh(fresh({ pull: { offer: { kind: "rebase" }, refusal: { kind: "agent-unknown" } } }));
    const anyway = bar.querySelector<HTMLButtonElement>(".ws-statusbar__anyway")!;
    expect(text(anyway)).toBe(tw("freshness.pullAnyway"));
    anyway.click();
    expect(emitted).toEqual([["pull", true]]);
  });

  it("a push refused for an agent working is disabled with Integration's sentence, no anyway", () => {
    const { bar, emitted } = mountFresh(fresh({ push: { offered: true, refusal: { kind: "agent-working" } } }));
    const push = bar.querySelector<HTMLButtonElement>(".ws-statusbar__push")!;
    expect(push.getAttribute("aria-disabled")).toBe("true");
    expect(tooltips.get(push)).toBe(tw("integration.pushAgentWorking"));
    push.click();
    expect(emitted).toEqual([]);
    expect(bar.querySelector(".ws-statusbar__anyway")).toBeNull();
  });

  it("a push refused for an unknown agent offers Push anyway, which emits push with true", () => {
    const { bar, emitted } = mountFresh(fresh({ push: { offered: true, refusal: { kind: "agent-unknown" } } }));
    const anyway = bar.querySelector<HTMLButtonElement>(".ws-statusbar__anyway")!;
    expect(text(anyway)).toBe(tw("integration.pushAnyway"));
    anyway.click();
    expect(emitted).toEqual([["push", true]]);
  });

  it("busy: the buttons do nothing, the running one says so", () => {
    const { bar, emitted } = mountFresh(
      fresh({ busy: "pull", pull: { offer: { kind: "ff" }, refusal: null }, push: { offered: true, refusal: null } }),
    );
    const pull = bar.querySelector<HTMLButtonElement>(".ws-statusbar__pull")!;
    expect(text(pull)).toBe(tw("freshness.pulling"));
    expect(pull.getAttribute("aria-disabled")).toBe("true");
    pull.click();
    bar.querySelector<HTMLButtonElement>(".ws-statusbar__push")!.click();
    remoteChip(bar).click();
    expect(emitted).toEqual([]);
    const pushing = mountFresh(fresh({ busy: "push", push: { offered: true, refusal: null } })).bar;
    expect(text(pushing.querySelector(".ws-statusbar__push")!)).toBe(tw("integration.pushing"));
  });

  it("the target chip: short name and count, the full ref in its name and tooltip, opens Integration", () => {
    const { bar, emitted } = mountFresh(fresh({ target: { ref: "origin/main", label: "main", behind: 5, stale: false } }));
    const chip = bar.querySelector<HTMLButtonElement>("button.ws-statusbar__target")!;
    expect(chip.type).toBe("button");
    expect(text(chip)).toBe("main +5");
    expect(chip.getAttribute("aria-label")).toBe(tw("freshness.targetLabel", "origin/main", tw("freshness.targetOther", 5)));
    expect(tooltips.get(chip)).toBe(chip.getAttribute("aria-label"));
    expect(chip.classList.contains("ws-statusbar__chip--stale")).toBe(false);
    chip.click();
    expect(emitted).toEqual([["openIntegration"]]);
    const none = mountFresh(fresh()).bar;
    expect(none.querySelector(".ws-statusbar__target")).toBeNull();
  });

  it("a stale target is muted like a stale remote chip", () => {
    const { bar } = mountFresh(fresh({ target: { ref: "origin/main", label: "main", behind: 1, stale: true } }));
    const chip = bar.querySelector<HTMLButtonElement>(".ws-statusbar__target")!;
    expect(chip.classList.contains("ws-statusbar__chip--stale")).toBe(true);
    expect(String(tooltips.get(chip))).toContain(tw("freshness.targetStale"));
    expect(chip.getAttribute("aria-label")).toBe(tooltips.get(chip));
  });

  it("a local target shows its own name", () => {
    const { bar } = mountFresh(fresh({ target: { ref: "release/2", label: "release/2", behind: 2, stale: false } }));
    expect(text(bar.querySelector(".ws-statusbar__target")!)).toBe("release/2 +2");
  });

  it("a busy remote chip does nothing, and (source) loses its pointer and hover tint", () => {
    const { bar, emitted } = mountFresh(fresh({ busy: "fetch" }));
    const chip = remoteChip(bar);
    expect(chip.getAttribute("aria-disabled")).toBe("true");
    expect(chip.getAttribute("aria-busy")).toBe("true");
    chip.click();
    expect(emitted).toEqual([]);
    // No invitation to click while it does nothing; the state words stay.
    expect(chip.getAttribute("aria-label")).not.toContain(tw("freshness.checkNow"));
    expect(chip.getAttribute("aria-label")).toBe(tw("freshness.remoteLabel", `Up to date with origin/main. ${tw("freshness.lastChecked", time)}`));
    expect(tooltips.get(chip)).toBe(chip.getAttribute("aria-label"));
    const css = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(css).toMatch(/button\.ws-statusbar__remote:hover:not\(\[aria-disabled="true"\]\)/);
    expect(css).toMatch(/\nbutton\.ws-statusbar__remote\.ws-statusbar__action\[aria-disabled="true"\] \{[^}]*color:\s*var\(--ws-text-muted\);[^}]*cursor:\s*not-allowed;/);
  });

  it("the line: a notice is a status, an error an alert", () => {
    let { bar } = mountFresh(fresh({ line: { text: "Nothing to push", kind: "notice" } }));
    let line = bar.querySelector<HTMLElement>(".ws-statusbar__line")!;
    expect(line.getAttribute("role")).toBe("status");
    expect(line.classList.contains("ws-statusbar__line--error")).toBe(false);
    expect(text(line)).toBe("Nothing to push");
    ({ bar } = mountFresh(fresh({ line: { text: "The pull failed: x", kind: "error" } })));
    line = bar.querySelector<HTMLElement>(".ws-statusbar__line")!;
    expect(line.getAttribute("role")).toBe("alert");
    expect(line.classList.contains("ws-statusbar__line--error")).toBe(true);
    expect(mountFresh(fresh()).bar.querySelector(".ws-statusbar__line")).toBeNull();
  });

  it("the line is a new element when its kind changes, so the new live region is announced", async () => {
    const { nextTick, reactive } = await import("vue");
    const f = reactive(fresh({ line: { text: "Nothing to push", kind: "notice" } }));
    const bar = mount(null, undefined, undefined, { freshness: f });
    const before = bar.querySelector(".ws-statusbar__line");
    f.line = { text: "The push failed: x", kind: "error" };
    await nextTick();
    const after = bar.querySelector(".ws-statusbar__line")!;
    expect(after).not.toBe(before);
    expect(after.getAttribute("role")).toBe("alert");
  });

  it("source: every freshness button has a focus ring; stale mutes by colour, never opacity", () => {
    const src = readFileSync(resolve(__dirname, "../SessionStatusBar.vue"), "utf-8").replace(/\/\*[\s\S]*?\*\//g, "");
    const css = src.slice(src.indexOf("<style"));
    expect(css).toMatch(/\.ws-statusbar__action:focus-visible[^{]*\{[^}]*outline:\s*2px solid var\(--color-focus-ring\)/);
    const stale = css.match(/\n\.ws-statusbar__chip--stale \{([^}]*)\}/)![1];
    expect(stale).toMatch(/color:\s*var\(--ws-/);
    expect(css).not.toMatch(/opacity/);
    // The line uses tokens, never a raw colour.
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  it("source: WorkspaceBody wires the bar's freshness and its events", () => {
    const body = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf-8");
    const tag = body.match(/<SessionStatusBar[\s\S]*?\/>/)![0];
    expect(tag).toMatch(/:freshness="/);
    expect(tag).toMatch(/@refresh="/);
    expect(tag).toMatch(/@pull="/);
    expect(tag).toMatch(/@push="/);
    expect(tag).toMatch(/@open-integration="/);
  });
});
