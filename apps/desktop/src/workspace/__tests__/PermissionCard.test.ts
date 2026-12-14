// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, reactive, ref } from "vue";
import PermissionCard from "../PermissionCard.vue";
import { ALLOW_ARM_MS } from "../permissionAnswers";
import { useI18n } from "../../composables/useI18n";
import { loadWorkspaceStrings, tw } from "../../utils/workspaceStrings";
import fr from "../../locales/workspace/fr";
import type { PendingRequest } from "../usePermissionRequests";

// Each test its own request id: announcements are remembered per id.
let seq = 0;
const request = (over: Partial<PendingRequest["summary"]> = {}, id?: string): PendingRequest => ({
  requestId: id ?? String(++seq).padStart(32, "0"),
  sessionId: 3,
  toolName: "Bash",
  summary: { text: "rm -rf build", detail: null, lineCount: null, truncated: false, ...over },
  receivedAt: 1_000,
  scope: "/wt",
  tabId: 7,
});

const mounted: Array<{ unmount(): void; host: HTMLElement }> = [];
function render(props: Record<string, unknown>) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const answers: unknown[][] = [];
  const state = reactive({ ...props });
  const app = createApp({
    render: () =>
      h(PermissionCard, { agentName: "Claude Code", ...state, onAnswer: (...a: unknown[]) => answers.push(a) } as never),
  });
  app.mount(host);
  const entry = { unmount: () => (app.unmount(), host.remove()), host };
  mounted.push(entry);
  return { host, answers, state, unmount: entry.unmount };
}
/** Mounted and past the layout-shift guard. */
function ready(props: Record<string, unknown>) {
  const r = render(props);
  vi.advanceTimersByTime(ALLOW_ARM_MS);
  return r;
}
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

describe("PermissionCard", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    while (mounted.length) mounted.pop()!.unmount();
    vi.useRealTimers();
  });

  it("says who asks for what, and that the terminal can answer too", () => {
    const { host } = render({ request: request() });
    expect(host.textContent).toContain(tw("perm.asks", "Claude Code", "Bash"));
    expect(host.textContent).toContain(tw("perm.alsoTerminal"));
    expect(host.querySelector("pre")?.textContent).toBe("rm -rf build");
  });

  it("names the tab that asked when given its label, and says nothing without one", () => {
    const { host, state } = render({ request: request(), tabLabel: "Claude Code" });
    expect(host.querySelector(".ws-perm__tab")?.textContent).toBe(tw("perm.inTab", "Claude Code"));
    state.tabLabel = undefined;
    return nextTick().then(() => expect(host.querySelector(".ws-perm__tab")).toBeNull());
  });

  it("Allow emits answer(allow)", () => {
    const { host, answers } = ready({ request: request() });
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([["allow"]]);
  });

  it("a new card ignores Allow for the first moment, then takes it", () => {
    const { host, answers } = render({ request: request() });
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([]);
    vi.advanceTimersByTime(ALLOW_ARM_MS - 1);
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([]);
    vi.advanceTimersByTime(1);
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([["allow"]]);
  });

  it("a card that moved (the one above it went) ignores Allow for the first moment again", async () => {
    const { host, answers, state } = ready({ request: request(), position: 1 });
    state.position = 0;
    await nextTick();
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([]);
    vi.advanceTimersByTime(ALLOW_ARM_MS);
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([["allow"]]);
  });

  it("Deny shows the reason field; Confirm sends the typed reason", async () => {
    const { host, answers } = ready({ request: request() });
    expect(host.querySelector("input")).toBeNull();
    button(host, tw("perm.deny"))!.click();
    await nextTick();
    expect(answers).toEqual([]);
    const input = host.querySelector("input")!;
    expect(input.getAttribute("placeholder") ?? input.getAttribute("aria-label")).toBe(tw("perm.reason"));
    input.value = "typed reason";
    input.dispatchEvent(new Event("input"));
    button(host, tw("perm.confirmDeny"))!.click();
    expect(answers).toEqual([["deny", "typed reason"]]);
  });

  it("an empty reason emits deny with no reason (the parent fills the default)", async () => {
    const { host, answers } = ready({ request: request() });
    button(host, tw("perm.deny"))!.click();
    await nextTick();
    const input = host.querySelector("input")!;
    input.value = "   ";
    input.dispatchEvent(new Event("input"));
    button(host, tw("perm.confirmDeny"))!.click();
    expect(answers).toEqual([["deny", undefined]]);
  });

  it("Esc in the reason cancels the deny, and goes no further", async () => {
    const { host, answers } = ready({ request: request() });
    let escapedOut = false;
    const outer = (e: KeyboardEvent) => e.key === "Escape" && (escapedOut = true);
    document.addEventListener("keydown", outer);
    button(host, tw("perm.deny"))!.click();
    await nextTick();
    host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    document.removeEventListener("keydown", outer);
    expect(host.querySelector("input")).toBeNull();
    expect(button(host, tw("perm.allow"))).toBeDefined();
    expect(answers).toEqual([]);
    expect(escapedOut).toBe(false);
  });

  it("Cancel hides the reason field", async () => {
    const { host, answers } = ready({ request: request() });
    button(host, tw("perm.deny"))!.click();
    await nextTick();
    button(host, tw("perm.cancel"))!.click();
    await nextTick();
    expect(host.querySelector("input")).toBeNull();
    expect(answers).toEqual([]);
  });

  it("truncated: Allow is disabled and the card says to answer in the terminal", () => {
    const { host, answers } = ready({ request: request({ truncated: true }) });
    const allow = button(host, tw("perm.allow"))!;
    expect(allow.disabled).toBe(true);
    allow.click();
    expect(answers).toEqual([]);
    expect(host.textContent).toContain(tw("perm.tooLong"));
    expect(button(host, tw("perm.deny"))!.disabled).toBe(false);
  });

  it("never takes the focus on mount, has no autofocus", async () => {
    const { host } = render({ request: request() });
    await nextTick();
    expect(document.activeElement).toBe(document.body);
    expect(host.querySelector("[autofocus]")).toBeNull();
  });

  it("no keyboard shortcut allows: Enter or y on the card does nothing", () => {
    const { host, answers } = ready({ request: request() });
    for (const key of ["Enter", "y", "a"]) {
      host.firstElementChild!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
      document.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    }
    expect(answers).toEqual([]);
  });

  it("announces the request politely", async () => {
    const { host } = render({ request: request() });
    await nextTick();
    const live = host.querySelector('[aria-live="polite"]');
    expect(live?.textContent?.trim()).toBe(tw("perm.announce", "Bash: rm -rf build"));
  });

  it("announces a request once: not again in a second card nor after a remount", async () => {
    const r = request();
    const first = render({ request: r });
    const second = render({ request: r });
    await nextTick();
    expect(first.host.querySelector('[aria-live="polite"]')?.textContent?.trim()).toBe(
      tw("perm.announce", "Bash: rm -rf build"),
    );
    expect(second.host.querySelector('[aria-live="polite"]')?.textContent?.trim()).toBe("");
    first.unmount();
    const again = render({ request: r });
    await nextTick();
    expect(again.host.querySelector('[aria-live="polite"]')?.textContent?.trim()).toBe("");
  });

  it("busy: the buttons are disabled", () => {
    const { host } = ready({ request: request(), busy: true });
    expect(button(host, tw("perm.allow"))!.disabled).toBe(true);
    expect(button(host, tw("perm.deny"))!.disabled).toBe(true);
  });

  it("stale click shows the note", async () => {
    const { host, state, answers } = ready({ request: request() });
    button(host, tw("perm.allow"))!.click();
    state.stale = true;
    await nextTick();
    expect(host.textContent).toContain(tw("perm.notPending"));
    expect(button(host, tw("perm.allow"))).toBeUndefined();
    expect(answers).toEqual([["allow"]]);
  });

  describe("line count", () => {
    const { setLocale } = useI18n();
    afterEach(() => setLocale("en"));
    const linesOf = (n: number) =>
      render({ request: request({ lineCount: n }) }).host.querySelector(".ws-perm__lines")?.textContent?.trim();

    it("English: 1 is singular, 0 and 2 plural", () => {
      setLocale("en");
      expect([linesOf(0), linesOf(1), linesOf(2)]).toEqual(["0 lines", "1 line", "2 lines"]);
    });

    it("French: 0 and 1 are singular, 2 plural", async () => {
      setLocale("fr");
      await loadWorkspaceStrings("fr");
      expect([linesOf(0), linesOf(1), linesOf(2)]).toEqual([
        fr["perm.linesOne"].replace("{0}", "0"),
        fr["perm.linesOne"].replace("{0}", "1"),
        fr["perm.linesOther"].replace("{0}", "2"),
      ]);
    });
  });

  it("a summary past 6 lines is collapsed, with a toggle that says how many lines are hidden", async () => {
    const text = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");
    const { host } = render({ request: request({ text }) });
    const pre = host.querySelector("pre")!;
    expect(pre.classList.contains("ws-perm__summary--collapsed")).toBe(true);
    const toggle = button(host, tw("perm.moreLinesOther", 3))!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    await nextTick();
    expect(pre.classList.contains("ws-perm__summary--collapsed")).toBe(false);
    expect(button(host, tw("perm.showLess"))!.getAttribute("aria-expanded")).toBe("true");
  });

  it("one hidden line is singular", () => {
    const text = Array.from({ length: 7 }, (_, i) => `line ${i}`).join("\n");
    const { host } = render({ request: request({ text }) });
    expect(button(host, tw("perm.moreLinesOne", 1))).toBeDefined();
  });

  it("collapsed: Allow stays disabled until the summary is expanded, then arms after the guard", async () => {
    const text = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");
    const { host, answers } = ready({ request: request({ text }) });
    const allow = () => button(host, tw("perm.allow"))!;
    expect(allow().disabled).toBe(true);
    expect(host.textContent).toContain(tw("perm.expandToAllow"));
    allow().click();
    vi.advanceTimersByTime(ALLOW_ARM_MS);
    allow().click();
    expect(answers).toEqual([]);
    button(host, tw("perm.moreLinesOther", 3))!.click();
    await nextTick();
    expect(allow().disabled).toBe(false);
    expect(host.textContent).not.toContain(tw("perm.expandToAllow"));
    // Just expanded: the layout moved, the guard runs again.
    allow().click();
    expect(answers).toEqual([]);
    vi.advanceTimersByTime(ALLOW_ARM_MS);
    allow().click();
    expect(answers).toEqual([["allow"]]);
    // Collapsed again: disabled again.
    button(host, tw("perm.showLess"))!.click();
    await nextTick();
    expect(allow().disabled).toBe(true);
  });

  it("a short summary has no toggle and Allow is not held back", () => {
    const { host } = ready({ request: request() });
    expect(host.querySelector(".ws-perm__toggle")).toBeNull();
    expect(button(host, tw("perm.allow"))!.disabled).toBe(false);
    expect(host.textContent).not.toContain(tw("perm.expandToAllow"));
  });

  it("shows bidi and control characters as visible escapes", () => {
    const { host } = render({ request: request({ text: "rm \u202Egnp.exe", detail: "a\u0007b" }) });
    expect(host.querySelector("pre")?.textContent).toBe("rm ⟨U+202E⟩gnp.exe\n\na⟨U+0007⟩b");
  });

  it("the detail is shown with the text", () => {
    const { host } = render({ request: request({ detail: "@@ -1 +1 @@" }) });
    expect(host.querySelector("pre")?.textContent).toContain("@@ -1 +1 @@");
  });
  it("a layout change around the card ignores Allow for the first moment again", async () => {
    const { host, answers, state } = ready({ request: request(), layout: "a" });
    state.layout = "b";
    await nextTick();
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([]);
    vi.advanceTimersByTime(ALLOW_ARM_MS);
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([["allow"]]);
  });

  it("reports its shape when it expands or opens the reason field", async () => {
    const text = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");
    const shapes: unknown[] = [];
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp({
      render: () =>
        h(PermissionCard, {
          agentName: "Claude Code",
          request: request({ text }),
          onShape: (sh: unknown) => shapes.push(sh),
        } as never),
    });
    app.mount(host);
    mounted.push({ unmount: () => (app.unmount(), host.remove()), host });
    button(host, tw("perm.moreLinesOther", 3))!.click();
    await nextTick();
    button(host, tw("perm.deny"))!.click();
    await nextTick();
    expect(shapes).toEqual([
      { expanded: false, denying: false, stale: false },
      { expanded: true, denying: false, stale: false },
      { expanded: true, denying: true, stale: false },
    ]);
  });

  it("reports its shape when it turns stale (its action row becomes a note)", async () => {
    const shapes: unknown[] = [];
    const stale = ref(false);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const app = createApp({
      render: () =>
        h(PermissionCard, {
          agentName: "Claude Code",
          request: request(),
          stale: stale.value,
          onShape: (sh: unknown) => shapes.push(sh),
        } as never),
    });
    app.mount(host);
    mounted.push({ unmount: () => (app.unmount(), host.remove()), host });
    stale.value = true;
    await nextTick();
    await nextTick();
    expect(shapes).toEqual([
      { expanded: false, denying: false, stale: false },
      { expanded: false, denying: false, stale: true },
    ]);
  });

  describe("the warm card (visual language)", () => {
    it("the agent's icon tile when the agent is known", () => {
      const { host } = render({ request: request(), agent: "claude" });
      const tile = host.querySelector(".ws-perm__agent");
      expect(tile).not.toBeNull();
      expect(tile!.getAttribute("aria-hidden")).toBe("true");
      expect(tile!.querySelector("svg")).not.toBeNull();
      expect(host.querySelector(".ws-perm__icon")).toBeNull();
      const plain = render({ request: request() }).host;
      expect(plain.querySelector(".ws-perm__icon")).not.toBeNull();
      expect(plain.querySelector(".ws-perm__agent")).toBeNull();
      const none = render({ request: request(), agent: null }).host;
      expect(none.querySelector(".ws-perm__icon")).not.toBeNull();
      expect(none.querySelector(".ws-perm__agent")).toBeNull();
    });

    it("Deny comes before Allow; Allow is the only primary", () => {
      const { host } = ready({ request: request() });
      const buttons = [...host.querySelectorAll<HTMLButtonElement>(".ws-perm__actions button")];
      expect(buttons.map((b) => b.textContent?.trim())).toEqual([tw("perm.deny"), tw("perm.allow")]);
      expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(1);
      expect(host.querySelector(".ws-btn--primary")!.textContent?.trim()).toBe(tw("perm.allow"));
      const deny = buttons[0];
      expect(deny.classList.contains("btn")).toBe(true);
      expect(deny.classList.contains("ws-btn--danger")).toBe(true);
      expect(deny.classList.contains("ws-btn--plain")).toBe(true);
      expect(deny.classList.contains("ws-btn--sm")).toBe(true);
      expect(buttons[1].classList.contains("ws-btn--sm")).toBe(true);
    });

    it("no Always button", async () => {
      const text = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");
      const { host } = ready({ request: request({ text }) });
      const known = new Set([
        tw("perm.allow"),
        tw("perm.deny"),
        tw("perm.confirmDeny"),
        tw("perm.cancel"),
        tw("perm.showLess"),
        tw("perm.moreLinesOther", 3),
      ]);
      const texts = () => [...host.querySelectorAll("button")].map((b) => b.textContent?.trim() ?? "");
      for (const t of texts()) expect(known.has(t), t).toBe(true);
      button(host, tw("perm.deny"))!.click();
      await nextTick();
      for (const t of texts()) expect(known.has(t), t).toBe(true);
    });

    it("deny flow: Confirm is a boxed danger, Cancel secondary", async () => {
      const { host } = ready({ request: request() });
      button(host, tw("perm.deny"))!.click();
      await nextTick();
      const confirm = button(host, tw("perm.confirmDeny"))!;
      expect([...confirm.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--danger", "ws-btn--sm"]));
      expect(confirm.classList.contains("ws-btn--plain")).toBe(false);
      const cancel = button(host, tw("perm.cancel"))!;
      expect([...cancel.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--secondary", "ws-btn--sm"]));
      expect(host.querySelectorAll(".ws-btn--primary")).toHaveLength(0);
    });

    it("the more-lines toggle is a small link", () => {
      const text = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");
      const { host } = render({ request: request({ text }) });
      const toggle = host.querySelector(".ws-perm__toggle")!;
      expect([...toggle.classList]).toEqual(expect.arrayContaining(["btn", "ws-btn--link", "ws-btn--sm"]));
      expect(toggle.classList.contains("btn--ghost")).toBe(false);
    });
  });
});
