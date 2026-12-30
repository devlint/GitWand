// @vitest-environment jsdom
/** What the page tells Rust, and when. Which texts count: `typedDrafts.test.ts`. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";

const h = vi.hoisted(() => ({ tauri: true, set: vi.fn(async (..._a: unknown[]) => {}) }));
vi.mock("../../utils/backend", () => ({ isTauri: () => h.tauri, quitUnsavedSet: h.set }));

import { countDrafts, isTyped, lostOnQuit, offerUnsavedWork, typedDrafts, unsavedNow, useTypedDraft } from "../../utils/unsavedWork";
import { useI18n } from "../useI18n";
import { useQuitReport } from "../useQuitReport";

const NOTHING = { files: 0, merge: false, prText: false, drafts: 0 };
const { setLocale } = useI18n();
let scope: EffectScope;
const reports = () => h.set.mock.calls.map(([unsaved, locale]) => ({ unsaved, locale }));
const last = () => reports().slice(-1)[0];

beforeEach(async () => {
  vi.useFakeTimers();
  h.tauri = true;
  h.set.mockReset().mockResolvedValue(undefined);
  setLocale("en");
  await nextTick();
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});
const start = () => scope.run(() => useQuitReport());
const later = async (ms = 300) => {
  await nextTick();
  await vi.advanceTimersByTimeAsync(ms);
};

describe("a typed text", () => {
  it("is words that were not there at the start", () => {
    expect([isTyped(""), isTyped("  \n "), isTyped("a"), isTyped(" a ", "a"), isTyped("b", "a"), isTyped("", "a")]).toEqual([
      false, false, true, false, true, false,
    ]);
  });

  it("counts as long as its component lives", () => {
    const text = ref("");
    const form = effectScope();
    form.run(() => useTypedDraft(() => isTyped(text.value)));
    expect(typedDrafts()).toBe(0);
    text.value = "a";
    expect(typedDrafts()).toBe(1);
    form.stop();
    expect(typedDrafts()).toBe(0);
  });

  it("is not in the questions about a folder, which do not even read it", () => {
    const read = vi.fn(() => true);
    scope.run(() => useTypedDraft(read));
    expect(unsavedNow()).toEqual({ files: [], merge: false, prText: false });
    expect(read).not.toHaveBeenCalled();
    expect(lostOnQuit().drafts).toBe(1);
  });
});

describe("the report", () => {
  it("is sent at start, even for nothing: Rust forgot the page before", () => {
    start();
    expect(reports()).toEqual([{ unsaved: NOTHING, locale: "en" }]);
  });

  it("holds counts and flags, never a name", async () => {
    const files = ref<string[]>([]);
    scope.run(() => offerUnsavedWork({ folders: () => [], what: () => ({ files: files.value, merge: true, prText: true }), mayForget: async () => null }));
    start();
    files.value = ["secret.ts", "b.ts"];
    await later();
    expect(last()!.unsaved).toEqual({ files: 2, merge: true, prText: true, drafts: 0 });
    expect(JSON.stringify(h.set.mock.calls)).not.toContain("secret");
  });

  it("follows an interface that starts after it, and one that goes away", async () => {
    start();
    const ui = effectScope();
    ui.run(() => offerUnsavedWork({ folders: () => [], what: () => ({ files: ["a"], merge: false, prText: false }), mayForget: async () => null }));
    await later();
    expect(last()!.unsaved).toEqual({ ...NOTHING, files: 1 });
    ui.stop();
    await later();
    expect(last()!.unsaved).toEqual(NOTHING);
  });

  it("is sent when the count changes, not on each key", async () => {
    const text = ref("");
    scope.run(() => useTypedDraft(() => isTyped(text.value)));
    start();
    await later();
    for (const key of "message") {
      text.value += key;
      await later();
    }
    expect(reports()).toHaveLength(2);
    expect(last()!.unsaved).toEqual({ ...NOTHING, drafts: 1 });
  });

  it("goes out at most every 300 ms, with the last state", async () => {
    const n = ref(0);
    scope.run(() => {
      const stop = countDrafts(() => n.value);
      start();
      return stop;
    });
    for (n.value = 1; n.value < 5; n.value++) await later(50);
    expect(reports()).toHaveLength(1);
    await later(300);
    expect(reports()).toHaveLength(2);
    expect(last()!.unsaved).toEqual({ ...NOTHING, drafts: 5 });
    n.value = 0;
    await later();
  });

  it("follows the language", async () => {
    start();
    setLocale("fr");
    await later();
    expect(last()).toEqual({ unsaved: NOTHING, locale: "fr" });
  });

  it("a failed call is made once more by itself, then waits for a change", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.set.mockRejectedValue(new Error("gone"));
    start();
    await later(60_000);
    expect(reports()).toHaveLength(2);
    expect(last()).toEqual({ unsaved: NOTHING, locale: "en" });
  });

  it("nothing is sent once stopped, not even the second try", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.set.mockRejectedValue(new Error("gone"));
    start();
    scope.stop();
    await later(60_000);
    expect(reports()).toHaveLength(1);
  });

  it("the clock set back does not hold a report", async () => {
    const on = ref(false);
    scope.run(() => useTypedDraft(() => on.value));
    start();
    await later();
    vi.setSystemTime(Date.now() - 3_600_000);
    on.value = true;
    await later();
    expect(reports()).toHaveLength(2);
  });

  it("a failed call is made again at the next change", async () => {
    const on = ref(false);
    scope.run(() => useTypedDraft(() => on.value));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    h.set.mockRejectedValueOnce(new Error("gone"));
    start();
    on.value = true;
    await later();
    expect(reports()).toHaveLength(2);
    expect(last()!.unsaved).toEqual({ ...NOTHING, drafts: 1 });
  });
});

describe("closing the tab of dev:web", () => {
  const closes = () => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return !e.defaultPrevented;
  };

  it("asks while something is typed, and only then", async () => {
    h.tauri = false;
    const text = ref("");
    scope.run(() => useTypedDraft(() => isTyped(text.value)));
    start();
    expect(closes()).toBe(true);
    text.value = "a";
    expect(closes()).toBe(false);
    text.value = "";
    expect(closes()).toBe(true);
  });

  it("never asks in the app", () => {
    scope.run(() => useTypedDraft(() => true));
    start();
    expect(closes()).toBe(true);
  });

  it("does not ask again about a reload already agreed to", async () => {
    vi.resetModules();
    h.tauri = false;
    const work = await import("../../utils/unsavedWork");
    const report = await import("../useQuitReport");
    scope.run(() => {
      work.useTypedDraft(() => true);
      report.useQuitReport();
    });
    expect(closes()).toBe(false);
    const reload = vi.fn();
    vi.stubGlobal("location", { reload });
    work.reloadAgreed();
    vi.unstubAllGlobals();
    expect(reload).toHaveBeenCalledOnce();
    expect(closes()).toBe(true);
  });
});
