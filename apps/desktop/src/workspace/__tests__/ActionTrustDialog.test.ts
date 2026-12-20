// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import type { CatalogEntry } from "../actionCatalog";
import ActionTrustDialog from "../ActionTrustDialog.vue";
import { CONFIRM_GUARD_MS } from "../runLaunch";

function entry(fileName: string): CatalogEntry {
  return {
    key: fileName, source: "repository", name: fileName, description: null, agent: null, unknownAgent: null, level: null,
    maxTurns: null, maxBudgetUsd: null, instruction: "", startWithoutAsking: false, personalId: null,
    file: { name: fileName, hash: `hash-${fileName}` }, state: "untrusted", error: null, shadowedBy: null, sameNameAs: null,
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
  const payloads: unknown[] = [];
  const ids: unknown[] = [];
  const state = reactive({ items });
  app = createApp(
    defineComponent({
      render: () =>
        h(ActionTrustDialog, {
          entries: state.items,
          busy,
          id: 7,
          onTrust: (id: unknown, p: unknown) => {
            trusted++;
            ids.push(["trust", id]);
            payloads.push(p);
          },
          onCancel: (id: unknown) => {
            cancelled++;
            ids.push(["cancel", id]);
          },
        }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await nextTick();
  return { trusted: () => trusted, cancelled: () => cancelled, payloads, ids, state, unmount: async () => { app?.unmount(); app = null; await nextTick(); } };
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

  it("two files that differ only by case keep distinct list keys (no duplicate-key warning on update)", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const upper = { ...entry("Fix.md"), key: "fix" };
    const lower = { ...entry("fix.md"), key: "fix" };
    const state = reactive({ busy: false });
    app = createApp(
      defineComponent({
        render: () =>
          h(ActionTrustDialog, {
            entries: [
              { entry: upper, text: "upper" },
              { entry: lower, text: "lower" },
            ],
            busy: state.busy,
            id: 1,
          }),
      }),
    );
    const host = document.createElement("div");
    document.body.appendChild(host);
    app.mount(host);
    await nextTick();
    expect([...dlg().querySelectorAll("pre")].map((p) => p.textContent)).toEqual(["upper", "lower"]);
    state.busy = true;
    await nextTick();
    const duplicate = warn.mock.calls.some((c) => String(c[0]).includes("Duplicate keys"));
    warn.mockRestore();
    expect(duplicate).toBe(false);
  });

  it("Trust emits trust with the shown {key, hash} pairs", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "x" }]);
    await later();
    trustBtn().click();
    expect(m.trusted()).toBe(1);
    expect(m.payloads[0]).toEqual([{ key: "a.md", name: "a.md", hash: "hash-a.md" }]);
    expect(m.cancelled()).toBe(0);
  });

  it("Cancel emits exactly one cancel", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "x" }]);
    cancelBtn().click();
    expect(m.cancelled()).toBe(1);
    expect(m.trusted()).toBe(0);
  });

  it("Escape emits exactly one cancel", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "x" }]);
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await nextTick();
    expect(m.cancelled()).toBe(1);
    expect(m.trusted()).toBe(0);
  });

  it("echoes its id in both answers", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "x" }]);
    await later();
    trustBtn().click();
    expect(m.ids).toEqual([["trust", 7]]);
    app?.unmount();
    document.body.innerHTML = "";
    const c = await mount([{ entry: entry("a.md"), text: "x" }]);
    cancelBtn().click();
    expect(c.ids).toEqual([["cancel", 7]]);
  });

  it("unmounted without an answer, it cancels with its id; an answered dialog does not cancel again", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "x" }]);
    await m.unmount();
    expect(m.ids).toEqual([["cancel", 7]]);
    const n = await mount([{ entry: entry("a.md"), text: "x" }]);
    await later();
    trustBtn().click();
    await n.unmount();
    expect(n.ids).toEqual([["trust", 7]]);
    document.body.innerHTML = "";
    const c = await mount([{ entry: entry("a.md"), text: "x" }]);
    cancelBtn().click();
    await c.unmount();
    expect(c.ids).toEqual([["cancel", 7]]);
  });

  it("pins what was shown: a props change while open changes neither text nor payload", async () => {
    const m = await mount([{ entry: entry("a.md"), text: "original" }]);
    m.state.items = [{ entry: { ...entry("a.md"), file: { name: "a.md", hash: "NEW" } }, text: "swapped" }];
    await nextTick();
    expect(dlg().querySelector("pre")!.textContent).toBe("original");
    await later();
    trustBtn().click();
    expect(m.payloads[0]).toEqual([{ key: "a.md", name: "a.md", hash: "hash-a.md" }]);
  });

  it("shows the line count, singular and plural, 0 for an empty text", async () => {
    await mount([
      { entry: entry("a.md"), text: "" },
      { entry: entry("b.md"), text: "one" },
      { entry: entry("c.md"), text: "one\ntwo\n" },
    ]);
    const heads = [...dlg().querySelectorAll(".ws-trust__path")].map((h) => h.textContent);
    expect(heads[0]).toContain("0 lines");
    expect(heads[1]).toContain("1 line");
    expect(heads[1]).not.toContain("1 lines");
    expect(heads[2]).toContain("2 lines");
  });

  it("an entry with no file hash is neither shown nor emitted", async () => {
    const m = await mount([
      { entry: { ...entry("a.md"), file: null }, text: "unhashed" },
      { entry: entry("b.md"), text: "hashed" },
    ]);
    expect(dlg().textContent).not.toContain("unhashed");
    expect(dlg().querySelectorAll("pre")).toHaveLength(1);
    await later();
    trustBtn().click();
    expect(m.payloads[0]).toEqual([{ key: "b.md", name: "b.md", hash: "hash-b.md" }]);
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
