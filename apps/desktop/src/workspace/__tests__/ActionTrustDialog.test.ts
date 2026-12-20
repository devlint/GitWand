// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, type App } from "vue";
import type { CatalogEntry } from "../actionCatalog";
import ActionTrustDialog from "../ActionTrustDialog.vue";
import { CONFIRM_GUARD_MS } from "../runLaunch";

function entry(fileName: string): CatalogEntry {
  return {
    key: fileName, source: "repository", name: fileName, description: null, agent: null, level: null,
    maxTurns: null, maxBudgetUsd: null, instruction: "", startWithoutAsking: false, personalId: null,
    file: { name: fileName, hash: "h" }, state: "untrusted", error: null, shadowedBy: null, sameNameAs: null,
  };
}

let app: App | null = null;
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

async function mount(items: { entry: CatalogEntry; text: string }[], busy = false) {
  let trusted = 0;
  let cancelled = 0;
  app = createApp(
    defineComponent({
      render: () => h(ActionTrustDialog, { entries: items, busy, onTrust: () => trusted++, onCancel: () => cancelled++ }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await nextTick();
  return { trusted: () => trusted, cancelled: () => cancelled };
}
const dlg = () => document.querySelector<HTMLElement>(".base-modal")!;
const trustBtn = () => dlg().querySelector<HTMLButtonElement>(".bm-btn--primary")!;
const cancelBtn = () => dlg().querySelector<HTMLButtonElement>(".bm-btn--ghost")!;
const later = () => new Promise((r) => setTimeout(r, CONFIRM_GUARD_MS + 20));

describe("ActionTrustDialog", () => {
  it("shows each file's path and full text", async () => {
    await mount([
      { entry: entry("a.md"), text: "---\nname: A\n---\nfirst body" },
      { entry: entry("b.md"), text: "second body" },
    ]);
    const t = dlg().textContent!;
    expect(t).toContain(".gitwand/actions/a.md");
    expect(t).toContain(".gitwand/actions/b.md");
    const pres = [...dlg().querySelectorAll("pre")].map((p) => p.textContent);
    expect(pres[0]).toBe("---\nname: A\n---\nfirst body");
    expect(pres[1]).toBe("second body");
  });

  it("renders markup as text", async () => {
    await mount([{ entry: entry("a.md"), text: "<img src=x onerror=alert(1)>" }]);
    expect(dlg().querySelector("img")).toBeNull();
    expect(dlg().querySelector("pre")!.textContent).toContain("<img src=x");
  });

  it("marks invisible characters and says so", async () => {
    await mount([{ entry: entry("a.md"), text: "a\u200Bb" }]);
    expect(dlg().querySelector("pre")!.textContent).toBe("a⟨U+200B⟩b");
    expect(dlg().querySelector(".ws-trust__note")).not.toBeNull();
  });

  it("has no invisible note for plain text", async () => {
    await mount([{ entry: entry("a.md"), text: "plain" }]);
    expect(dlg().querySelector(".ws-trust__note")).toBeNull();
  });

  it("Trust emits trust, Cancel emits cancel, Escape cancels", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "x" }]);
    await later();
    trustBtn().click();
    expect(m.trusted()).toBe(1);
    cancelBtn().click();
    expect(m.cancelled()).toBe(1);
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    expect(m.cancelled()).toBeGreaterThanOrEqual(2);
  });

  it("ignores a click right after it appears (double click) and a later double click", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "x" }]);
    trustBtn().click();
    expect(m.trusted()).toBe(0);
    await later();
    trustBtn().dispatchEvent(new MouseEvent("click", { detail: 2, bubbles: true }));
    expect(m.trusted()).toBe(0);
    trustBtn().dispatchEvent(new MouseEvent("click", { detail: 1, bubbles: true }));
    expect(m.trusted()).toBe(1);
  });

  it("focuses Cancel, and a repeated key on Trust is refused", async () => {
    await mount([{ entry: entry("a.md"), text: "x" }]);
    await nextTick();
    expect(document.activeElement).toBe(cancelBtn());
    const ev = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
    trustBtn().dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(true);
  });

  it("disables Trust while busy", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "x" }], true);
    await later();
    expect(trustBtn().disabled).toBe(true);
    trustBtn().click();
    expect(m.trusted()).toBe(0);
  });
});
