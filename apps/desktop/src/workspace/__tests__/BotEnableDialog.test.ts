// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import BotEnableDialog from "../BotEnableDialog.vue";
import type { BotEntry } from "../botCatalog";
import { CONFIRM_GUARD_MS } from "../runLaunch";
import en from "../../locales/workspace/en";

const entry: BotEntry = {
  file: "fix-ci-bot.md", hash: "h", text: "t", name: "CI fixer", description: null, on: "ci-failed", actionKey: "fix-ci",
  perDay: 3, action: null, actionId: "builtin:fix-ci", state: "off", level: null, error: null, runsToday: 0, blockedVariable: null,
};

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

async function mount(over: Record<string, unknown> = {}) {
  const ev: Record<string, unknown[][]> = {};
  const rec = (n: string) => (...a: unknown[]) => void (ev[n] ??= []).push(a);
  app = createApp(
    defineComponent({
      render: () =>
        h(BotEnableDialog, {
          entry, botText: "---\non: ci-failed\naction: fix-ci\n---\n", actionText: "Fix the CI.", actionLabel: "Its Action: Fix the CI (built in)",
          suggested: null, current: null, busy: false, error: null, ...over,
          onEnable: rec("enable"), onCancel: rec("cancel"),
        }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await nextTick();
  return ev;
}
const root = () => document.body;
const turnOn = () => [...root().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim() === en["bot.enableButton"])!;
const radio = (v: string) => root().querySelector<HTMLInputElement>(`input[type=radio][value="${v}"]`)!;
const afterGuard = () => vi.advanceTimersByTime(CONFIRM_GUARD_MS + 1);

describe("BotEnableDialog", () => {
  it("shows the title, the intro, the trigger, both files as text, the limit, the already-failing and consent sentences, in order", async () => {
    await mount({ botText: "<img src=x onerror=alert(1)>", actionText: "<script>x</script>" });
    expect(root().querySelector(".base-modal")!.textContent).toContain(en["bot.enableTitle"]);
    const text = root().textContent!;
    const order = [
      en["bot.enableIntro"], en["bot.trigger.ciFailed"], "The Bot: .gitwand/bots/fix-ci-bot.md", "<img src=x onerror=alert(1)>",
      "Its Action: Fix the CI (built in)", "<script>x</script>", "At most 3 runs a day.", en["bot.enableAlready"], en["bot.enableConsent"],
      en["bot.enableLevel"],
    ];
    let at = -1;
    for (const s of order) {
      const i = text.indexOf(s, at + 1);
      expect(i, s).toBeGreaterThan(at);
      at = i;
    }
    expect(root().querySelector("img")).toBeNull();
    expect(root().querySelector("script")).toBeNull();
    expect(root().querySelectorAll("pre")).toHaveLength(2);
  });

  it("marks invisible characters", async () => {
    await mount({ botText: "a\u200Bb", actionText: "c\u200Bd" });
    const pres = [...root().querySelectorAll("pre")].map((p) => p.textContent!);
    for (const p of pres) expect(p).not.toContain("\u200B");
    expect(pres[0]).toContain("⟨U+200B⟩");
  });

  it("perDay 1 reads in the singular", async () => {
    await mount({ entry: { ...entry, perDay: 1 } });
    expect(root().textContent).toContain(en["bot.perDayOne"]);
  });

  it("the default level is the current one; else the suggestion, with its line; else read", async () => {
    await mount({ suggested: "read" });
    expect(radio("read").checked).toBe(true);
    expect(root().textContent).toContain(en["action.suggestsRead"]);
    app!.unmount();
    document.body.innerHTML = "";
    await mount({ suggested: "read", current: "write" });
    expect(radio("write").checked).toBe(true);
    app!.unmount();
    document.body.innerHTML = "";
    await mount({ suggested: "write" });
    expect(radio("write").checked).toBe(true);
    app!.unmount();
    document.body.innerHTML = "";
    // An Action that states no level: the safer one for an unattended run (M3).
    await mount();
    expect(radio("read").checked).toBe(true);
    expect(root().textContent).not.toContain(en["action.suggestsRead"]);
    expect(root().textContent).toContain(en["run.levelWrite"]);
    expect(root().textContent).toContain(en["run.levelRead"]);
  });

  it("Turn on emits the chosen level, after the guard", async () => {
    vi.useFakeTimers();
    const ev = await mount({ suggested: "write" });
    turnOn().click();
    expect(ev.enable).toBeUndefined();
    afterGuard();
    radio("read").click();
    await nextTick();
    turnOn().click();
    expect(ev.enable).toEqual([["read"]]);
  });

  it("Escape and Cancel cancel", async () => {
    const ev = await mount();
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(ev.cancel).toHaveLength(1);
    [...root().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim() === "Cancel")!.click();
    expect(ev.cancel).toHaveLength(2);
  });

  it("busy disables Turn on; the error is shown as an alert", async () => {
    vi.useFakeTimers();
    const ev = await mount({ busy: true, error: en["bot.changedSinceShown"] });
    afterGuard();
    expect(turnOn().disabled).toBe(true);
    turnOn().click();
    expect(ev.enable).toBeUndefined();
    expect(root().querySelector("[role=alert]")!.textContent).toBe(en["bot.changedSinceShown"]);
  });
});
