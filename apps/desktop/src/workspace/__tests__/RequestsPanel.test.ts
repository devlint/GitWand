// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, shallowRef } from "vue";
import RequestsPanel from "../RequestsPanel.vue";
import { ALLOW_ARM_MS } from "../permissionAnswers";
import { tw } from "../../utils/workspaceStrings";
import type { PendingRequest } from "../usePermissionRequests";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, strip } from "./cssRules";

const req = (id: string, receivedAt: number, tool: string, scope: string | null = "/wt"): PendingRequest => ({
  requestId: id.repeat(32).slice(0, 32),
  sessionId: 3,
  toolName: tool,
  summary: { text: `${tool} input`, detail: null, lineCount: null, truncated: false },
  receivedAt,
  scope,
  tabId: scope === null ? null : 7,
});
const labelOf = (r: PendingRequest) => ({ task: `task-${r.toolName}`, repo: "repo", agent: "Claude Code" });

const mounted: Array<() => void> = [];
function render(requests: PendingRequest[], now = 1_000 + 3 * 60_000) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const events: unknown[][] = [];
  const app = createApp({
    render: () =>
      h(RequestsPanel, {
        requests,
        labelOf,
        now,
        onAnswer: (...a: unknown[]) => events.push(["answer", ...a]),
        onGo: (...a: unknown[]) => events.push(["go", ...a]),
        onClose: () => events.push(["close"]),
      } as never),
  });
  app.mount(host);
  mounted.push(() => (app.unmount(), host.remove()));
  return { host, events };
}

describe("RequestsPanel", () => {
  afterEach(() => {
    while (mounted.length) mounted.pop()!();
  });

  it("lists the requests oldest first, with task, repository, agent and waiting time", () => {
    const { host } = render([req("b", 61_000, "Write"), req("a", 1_000, "Bash")]);
    const items = [...host.querySelectorAll(".ws-requests__item")];
    expect(items).toHaveLength(2);
    expect(items[0].textContent).toContain("task-Bash");
    expect(items[0].textContent).toContain("repo");
    expect(items[0].textContent).toContain("Claude Code");
    expect(items[0].textContent).toContain(tw("row.waitedMinutes", 3));
    expect(items[0].textContent).toContain(tw("perm.asks", "Claude Code", "Bash"));
    expect(items[1].textContent).toContain("task-Write");
    expect(items[1].textContent).toContain(tw("row.waitedMinutes", 2));
  });

  it("Go to tab emits go(scope, tabId)", () => {
    const { host, events } = render([req("a", 1_000, "Bash")]);
    const go = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === tw("perm.goToTab"))!;
    go.click();
    expect(events).toEqual([["go", "/wt", 7]]);
  });

  it("Go to tab is disabled for a request whose tab is unknown", () => {
    const { host } = render([req("a", 1_000, "Bash", null)]);
    const go = [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === tw("perm.goToTab"))!;
    expect(go.disabled).toBe(true);
  });

  it("Allow on a row emits answer with its id", () => {
    vi.useFakeTimers();
    try {
      const { host, events } = render([req("a", 1_000, "Bash")]);
      vi.advanceTimersByTime(ALLOW_ARM_MS);
      [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === tw("perm.allow"))!.click();
      expect(events).toEqual([["answer", "a".repeat(32), "allow", undefined]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the oldest removed: the next card's Allow is ignored for a moment, then taken", async () => {
    vi.useFakeTimers();
    try {
      const list = shallowRef([req("a", 1_000, "Bash"), req("b", 2_000, "Write")]);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const events: unknown[][] = [];
      const app = createApp({
        render: () =>
          h(RequestsPanel, {
            requests: list.value,
            labelOf,
            now: 0,
            onAnswer: (...a: unknown[]) => events.push(a),
          } as never),
      });
      app.mount(host);
      mounted.push(() => (app.unmount(), host.remove()));
      vi.advanceTimersByTime(ALLOW_ARM_MS);
      list.value = [list.value[1]];
      await nextTick();
      const allow = () =>
        [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === tw("perm.allow"))!.click();
      allow();
      expect(events).toEqual([]);
      vi.advanceTimersByTime(ALLOW_ARM_MS);
      allow();
      expect(events).toEqual([["b".repeat(32), "allow", undefined]]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("has the id the sidebar button's aria-controls names", () => {
    const { host } = render([req("a", 1_000, "Bash")]);
    expect(host.querySelector(".ws-requests")?.id).toBe("ws-requests-panel");
  });

  it("Esc emits close", () => {
    const { events } = render([req("a", 1_000, "Bash")]);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(events).toEqual([["close"]]);
  });

  it("Esc is left to a modal dialog open on top", () => {
    const { events } = render([req("a", 1_000, "Bash")]);
    for (const make of [
      () => {
        const d = document.createElement("div");
        d.setAttribute("role", "dialog");
        d.setAttribute("aria-modal", "true");
        return d;
      },
      () => {
        const d = document.createElement("div");
        d.setAttribute("role", "alertdialog");
        d.setAttribute("aria-modal", "true");
        return d;
      },
      () => {
        const d = document.createElement("dialog");
        d.setAttribute("open", "");
        return d;
      },
    ]) {
      const modal = make();
      document.body.appendChild(modal);
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      modal.remove();
    }
    expect(events).toEqual([]);
  });

  it("Esc in a deny reason cancels the deny but does not close", async () => {
    const { host, events } = render([req("a", 1_000, "Bash")]);
    [...host.querySelectorAll("button")].find((b) => b.textContent?.trim() === tw("perm.deny"))!.click();
    await nextTick();
    host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(events).toEqual([]);
  });

  it("a click outside emits close, a click inside does not", () => {
    const { host, events } = render([req("a", 1_000, "Bash")]);
    host.querySelector(".ws-requests")!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(events).toEqual([]);
    document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    expect(events).toEqual([["close"]]);
  });

  it("never takes the focus", async () => {
    render([req("a", 1_000, "Bash")]);
    await nextTick();
    expect(document.activeElement).toBe(document.body);
  });
});

describe("RequestsPanel — the list's spacing (source rule)", () => {
  const sfc = readFileSync(resolve(__dirname, "../RequestsPanel.vue"), "utf-8");
  const style = strip(sfc.slice(sfc.indexOf("<style scoped>") + 14));
  const list = style.match(/\n\.ws-requests__list \{([^}]*)\}/)?.[1] ?? "";

  it("stacks the cards apart from each other and from the panel's edges", () => {
    expect(list).toMatch(/display:\s*flex;/);
    expect(list).toMatch(/flex-direction:\s*column;/);
    // --space-4 is 8px.
    expect(list).toMatch(/\bgap:\s*var\(--space-4\);/);
    expect(list).toMatch(/\bpadding:\s*var\(--space-4\);/);
    expect(list).not.toMatch(/\bpadding:\s*0;/);
  });
});

describe("RequestsPanel — the new language", () => {
  it("the panel is a popover with the shared head", () => {
    const { host } = render([req("a", 1_000, "Bash")]);
    const root = host.querySelector("#ws-requests-panel")!;
    expect(root.classList.contains("ws-popover")).toBe(true);
    const head = root.querySelector(".ws-requests__head")!;
    expect(head.classList.contains("ws-pane-head")).toBe(true);
    expect(head.querySelector("h2")!.classList.contains("ws-pane-head__title")).toBe(true);
    expect(head.querySelector("button")!.classList.contains("ws-pane-head__close")).toBe(true);
    expect(head.querySelector(".ws-pane-head__icon")).toBeNull();
  });

  it("Go to tab is a small secondary, disabled without a tab", () => {
    const { host } = render([req("a", 1_000, "Bash"), req("b", 2_000, "Write", null)]);
    const [on, off] = [...host.querySelectorAll<HTMLButtonElement>(".ws-requests__go")];
    for (const b of [on, off]) {
      expect(b.classList.contains("ws-btn--secondary")).toBe(true);
      expect(b.classList.contains("ws-btn--sm")).toBe(true);
      expect(b.classList.contains("btn--ghost")).toBe(false);
      expect(b.classList.contains("btn--sm")).toBe(false);
    }
    expect(on.disabled).toBe(false);
    expect(off.disabled).toBe(true);
  });

  it("no scoped frame property is left on .ws-requests", () => {
    const sfc = readFileSync(resolve(__dirname, "../RequestsPanel.vue"), "utf-8");
    const body = ruleBodies(strip(sfc.slice(sfc.indexOf("<style scoped>") + 14)), ".ws-requests");
    for (const prop of ["background", "border", "border-radius", "box-shadow"]) expect(body, prop).not.toMatch(new RegExp(`(^|[;\\s])${prop}:`));
    expect(body).toContain("width: min(560px");
    expect(strip(sfc.slice(sfc.indexOf("<style scoped>") + 14))).not.toContain("--color-");
  });
});
