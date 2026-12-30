// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, type App } from "vue";
import type { GuardRules, Guardrails } from "../../utils/backend-guardrails";
import { tw } from "../../utils/workspaceStrings";
import GuardrailsPane from "../GuardrailsPane.vue";

const OPEN: GuardRules = { push: "agent", commit: "agent" };
const NO_COMMIT: GuardRules = { push: "agent", commit: "blocked" };
let app: App | null = null;
let host: HTMLElement;
const onSet = vi.fn();

async function mount(data: Guardrails | null, more: Record<string, unknown> = {}) {
  host = document.createElement("div");
  document.body.appendChild(host);
  app = createApp({ render: () => h(GuardrailsPane, { data, error: null, saving: false, refusals: [], stale: false, onSet, ...more }) });
  app.mount(host);
  await nextTick();
}
afterEach(() => {
  app?.unmount();
  host.remove();
  onSet.mockClear();
});
const has = (sel: string) => host.querySelector(sel) !== null;
const radio = (rule: string, value: string) => host.querySelector<HTMLInputElement>(`[data-rule="${rule}"] input[value="${value}"]`)!;

describe("GuardrailsPane", () => {
  it("a choice changes that rule alone", async () => {
    await mount({ rules: NO_COMMIT, own: true, defaults: null });
    expect(radio("commit", "blocked").checked).toBe(true);
    radio("push", "blocked").click();
    expect(onSet).toHaveBeenCalledWith({ push: "blocked", commit: "blocked" });
  });

  it("says what a held rule does not cover, only once held", async () => {
    await mount({ rules: NO_COMMIT, own: true, defaults: null });
    expect(host.querySelector('[data-rule="commit"]')!.textContent).toContain(tw("guard.gapVibeCommit"));
    expect(host.querySelector('[data-rule="push"]')!.textContent).not.toContain(tw("guard.pushNote"));
  });

  it("guardrails that cannot be read show no choice", async () => {
    const onRetry = vi.fn();
    await mount(null, { error: "damaged", onRetry });
    expect(host.querySelector('[role="alert"]')!.textContent).toContain("damaged");
    expect(has("input")).toBe(false);
    host.querySelector<HTMLButtonElement>(".ws-guard__retry")!.click();
    expect(onRetry).toHaveBeenCalled();
  });

  it("offers the default only where it changes something", async () => {
    await mount({ rules: OPEN, own: false, defaults: null });
    expect([has(".ws-guard__default"), has(".ws-guard__follow"), has(".ws-guard__following")]).toEqual([false, false, false]);
    app!.unmount();
    await mount({ rules: OPEN, own: true, defaults: NO_COMMIT });
    expect([has(".ws-guard__default"), has(".ws-guard__follow"), has(".ws-guard__following")]).toEqual([true, true, false]);
    app!.unmount();
    await mount({ rules: NO_COMMIT, own: false, defaults: NO_COMMIT });
    expect([has(".ws-guard__default"), has(".ws-guard__follow"), has(".ws-guard__following")]).toEqual([false, false, true]);
  });

  it("lists what was refused", async () => {
    await mount({ rules: NO_COMMIT, own: true, defaults: null }, {
      stale: true,
      refusals: [
        { id: 2, sessionId: 1, cwd: "/a", rule: "other", command: "", at: 2 },
        { id: 1, sessionId: 1, cwd: "/a", rule: "commit", command: "cherry-pick", at: 1 },
      ],
    });
    const rows = [...host.querySelectorAll(".ws-guard__refusals li span")].map((e) => e.textContent);
    expect(rows).toEqual([tw("guard.refusedOther"), tw("guard.refused", "git cherry-pick")]);
    expect(has(".ws-guard__stale")).toBe(true);
  });
});
