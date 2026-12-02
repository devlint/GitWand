// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { createApp, h, nextTick, reactive } from "vue";
import PermissionCard from "../PermissionCard.vue";
import { tw } from "../../utils/workspaceStrings";
import type { PendingRequest } from "../usePermissionRequests";

const request = (over: Partial<PendingRequest["summary"]> = {}): PendingRequest => ({
  requestId: "a".repeat(32),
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
  return { host, answers, state };
}
const button = (host: HTMLElement, text: string) =>
  [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === text) as HTMLButtonElement | undefined;

describe("PermissionCard", () => {
  afterEach(() => {
    while (mounted.length) mounted.pop()!.unmount();
  });

  it("says who asks for what, and that the terminal can answer too", () => {
    const { host } = render({ request: request() });
    expect(host.textContent).toContain(tw("perm.asks", "Claude Code", "Bash"));
    expect(host.textContent).toContain(tw("perm.alsoTerminal"));
    expect(host.querySelector("pre")?.textContent).toBe("rm -rf build");
  });

  it("Allow emits answer(allow)", () => {
    const { host, answers } = render({ request: request() });
    button(host, tw("perm.allow"))!.click();
    expect(answers).toEqual([["allow"]]);
  });

  it("Deny shows the reason field; Confirm sends the typed reason", async () => {
    const { host, answers } = render({ request: request() });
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
    const { host, answers } = render({ request: request() });
    button(host, tw("perm.deny"))!.click();
    await nextTick();
    const input = host.querySelector("input")!;
    input.value = "   ";
    input.dispatchEvent(new Event("input"));
    button(host, tw("perm.confirmDeny"))!.click();
    expect(answers).toEqual([["deny", undefined]]);
  });

  it("Esc in the reason cancels the deny, and goes no further", async () => {
    const { host, answers } = render({ request: request() });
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
    const { host, answers } = render({ request: request() });
    button(host, tw("perm.deny"))!.click();
    await nextTick();
    button(host, tw("perm.cancel"))!.click();
    await nextTick();
    expect(host.querySelector("input")).toBeNull();
    expect(answers).toEqual([]);
  });

  it("truncated: Allow is disabled and the card says to answer in the terminal", () => {
    const { host, answers } = render({ request: request({ truncated: true }) });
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
    const { host, answers } = render({ request: request() });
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

  it("busy: the buttons are disabled", () => {
    const { host } = render({ request: request(), busy: true });
    expect(button(host, tw("perm.allow"))!.disabled).toBe(true);
    expect(button(host, tw("perm.deny"))!.disabled).toBe(true);
  });

  it("stale click shows the note", async () => {
    const { host, state, answers } = render({ request: request() });
    button(host, tw("perm.allow"))!.click();
    state.stale = true;
    await nextTick();
    expect(host.textContent).toContain(tw("perm.notPending"));
    expect(button(host, tw("perm.allow"))).toBeUndefined();
    expect(answers).toEqual([["allow"]]);
  });

  it("shows the line count of a Write through a translated string", () => {
    expect(render({ request: request({ lineCount: 42 }) }).host.textContent).toContain(tw("perm.linesOther", 42));
    expect(render({ request: request({ lineCount: 1 }) }).host.textContent).toContain(tw("perm.linesOne"));
  });

  it("a summary past 6 lines is collapsed, with a toggle", async () => {
    const text = Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n");
    const { host } = render({ request: request({ text }) });
    const pre = host.querySelector("pre")!;
    expect(pre.classList.contains("ws-perm__summary--collapsed")).toBe(true);
    const toggle = button(host, tw("perm.showMore"))!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    toggle.click();
    await nextTick();
    expect(pre.classList.contains("ws-perm__summary--collapsed")).toBe(false);
    expect(button(host, tw("perm.showLess"))!.getAttribute("aria-expanded")).toBe("true");
  });

  it("a short summary has no toggle", () => {
    const { host } = render({ request: request() });
    expect(button(host, tw("perm.showMore"))).toBeUndefined();
  });

  it("the detail is shown with the text", () => {
    const { host } = render({ request: request({ detail: "@@ -1 +1 @@" }) });
    expect(host.querySelector("pre")?.textContent).toContain("@@ -1 +1 @@");
  });
});
