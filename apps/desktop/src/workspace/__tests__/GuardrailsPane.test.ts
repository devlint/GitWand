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
  app = createApp({ render: () => h(GuardrailsPane, { root: "/repo/task", data, error: null, saving: false, refusals: [], moves: [], stale: false, onSet, ...more }) });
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

  it("lists what was noticed afterwards, with both commits", async () => {
    const at = { sessionId: 1, cwd: "/a", from: "1111111aaaa", to: "2222222bbbb", at: 0 };
    await mount({ rules: NO_COMMIT, own: true, defaults: null }, { moves: [{ id: 2, branch: "main", count: 1, ...at }, { id: 1, branch: null, count: 3, ...at }] });
    const rows = [...host.querySelectorAll(".ws-guard__moves li > span")].map((x) => x.textContent);
    expect(rows).toEqual([`${tw("guard.movedBranch", "main")} 1111111 → 2222222`, `${tw("guard.movedCommitOther", 3)} 1111111 → 2222222`]);
    expect(host.querySelector(".ws-guard__moves")!.textContent).toContain(tw("guard.movesNote"));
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

  const add = async (rule: string, text: string) => {
    const input = host.querySelector<HTMLInputElement>(`[data-rule="${rule}"] input`)!;
    input.value = text;
    input.dispatchEvent(new Event("input"));
    host.querySelector(`[data-rule="${rule}"] form`)!.dispatchEvent(new Event("submit", { cancelable: true }));
    await nextTick();
    return input;
  };

  it("adds and removes files and commands, the rest of the rules kept", async () => {
    const rules: GuardRules = { ...NO_COMMIT, paths: ["docs/"], deny: [{ match: "exact", text: "make" }] };
    await mount({ rules, own: true, defaults: null });
    expect((await add("paths", "/repo/task/src/")).value).toBe("");
    expect(onSet).toHaveBeenLastCalledWith({ ...rules, paths: ["docs/", "src/"] });
    await add("deny", " gh pr ");
    expect(onSet).toHaveBeenLastCalledWith({ ...rules, deny: [...rules.deny!, { match: "prefix", text: "gh pr" }] });
    host.querySelector<HTMLButtonElement>('[data-rule="paths"] .ws-guardlist__remove')!.click();
    expect(onSet).toHaveBeenLastCalledWith({ ...rules, paths: [] });
    expect(host.querySelector('[data-rule="deny"]')!.textContent).toContain(tw("guard.gapListsAgents"));
  });

  it("a text that is no rule stays in the field, with why", async () => {
    await mount({ rules: OPEN, own: false, defaults: null });
    expect((await add("paths", "../x")).value).toBe("../x");
    expect(host.querySelector('[data-rule="paths"] [role="alert"]')!.textContent).toBe(tw("guard.errorPath"));
    expect(onSet).not.toHaveBeenCalled();
    // Nothing set: no gap to own up to.
    expect(host.querySelector('[data-rule="paths"]')!.textContent).not.toContain(tw("guard.gapListsAgents"));
  });

  it("paths alone cannot become the default", async () => {
    await mount({ rules: { ...OPEN, paths: ["docs/"] }, own: true, defaults: null });
    expect(has(".ws-guard__default")).toBe(false);
  });
});
