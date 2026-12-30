import { describe, it, expect, afterEach, vi } from "vitest";
import en from "../../locales/workspace/en";
import fr from "../../locales/workspace/fr";
import ptBR from "../../locales/workspace/pt-BR";
import zhCN from "../../locales/workspace/zh-CN";
import { useI18n } from "../../composables/useI18n";
import { tw, twJoin, tabStatusText, loadWorkspaceStrings } from "../workspaceStrings";

// Spanish is the dictionary whose import is made to fail: the mock throws
// while `failEs.n` is above 0, then serves the real module.
const failEs = vi.hoisted(() => ({ n: 0, attempts: 0 }));
vi.mock("../../locales/workspace/es", async (importOriginal) => {
  failEs.attempts++;
  if (failEs.n > 0) {
    failEs.n--;
    throw new Error("chunk failed");
  }
  return importOriginal();
});

describe("workspace dictionaries", () => {
  it("each language has exactly the keys of en", async () => {
    const es = (await vi.importActual<{ default: object }>("../../locales/workspace/es")).default;
    for (const [code, dict] of Object.entries({ fr, es, "pt-BR": ptBR, "zh-CN": zhCN })) {
      expect(Object.keys(dict).sort(), code).toEqual(Object.keys(en).sort());
    }
  });
});

describe("permission request strings", () => {
  it("the English copy is the one fixed by the spec", () => {
    const e = en as Record<string, string>;
    expect({
      asks: e["perm.asks"],
      alsoTerminal: e["perm.alsoTerminal"],
      allow: e["perm.allow"],
      deny: e["perm.deny"],
      reason: e["perm.reason"],
      confirmDeny: e["perm.confirmDeny"],
      cancel: e["perm.cancel"],
      tooLong: e["perm.tooLong"],
      notPending: e["perm.notPending"],
      requests: e["perm.requests"],
      goToTab: e["perm.goToTab"],
      defaultReason: e["perm.defaultReason"],
      announce: e["perm.announce"],
    }).toEqual({
      asks: "{0} asks to use {1}",
      alsoTerminal: "You can also answer in the terminal.",
      allow: "Allow",
      deny: "Deny",
      reason: "Reason (optional)",
      confirmDeny: "Deny",
      cancel: "Cancel",
      tooLong: "Too long to show in full — answer in the terminal.",
      notPending: "Already answered.",
      requests: "Requests",
      goToTab: "Go to tab",
      defaultReason: "Denied from GitWand.",
      announce: "Permission request: {0}",
    });
  });

  it("all 5 locales carry every perm.* key, non-empty, with the placeholders of English", async () => {
    const es = (await vi.importActual<{ default: Record<string, string> }>("../../locales/workspace/es")).default;
    const e = en as Record<string, string>;
    const permKeys = Object.keys(e).filter((k) => k.startsWith("perm."));
    expect(permKeys.length).toBeGreaterThanOrEqual(13);
    const holes = (s: string) => (s.match(/\{\d\}/g) ?? []).sort();
    const dicts = { en: e, fr, es, "pt-BR": ptBR, "zh-CN": zhCN } as Record<string, Record<string, string>>;
    for (const [code, dict] of Object.entries(dicts)) {
      for (const k of permKeys) {
        expect(dict[k], `${code} ${k}`).toBeTruthy();
        expect(holes(dict[k]), `${code} ${k}`).toEqual(holes(e[k]));
      }
    }
  });
});

describe("placeholders", () => {
  it("every key of every locale has the placeholders of English (a wrong {n} index passes the key typing)", async () => {
    const es = (await vi.importActual<{ default: Record<string, string> }>("../../locales/workspace/es")).default;
    const e = en as Record<string, string>;
    const holes = (s: string) => [...new Set(s.match(/\{\d+\}/g) ?? [])].sort();
    const dicts = { fr, es, "pt-BR": ptBR, "zh-CN": zhCN } as Record<string, Record<string, string>>;
    const wrong: string[] = [];
    for (const [code, dict] of Object.entries(dicts)) {
      for (const k of Object.keys(e)) {
        if (holes(dict[k] ?? "").join() !== holes(e[k]).join()) wrong.push(`${code} ${k}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("status text separators", () => {
  const { setLocale } = useI18n();
  afterEach(() => setLocale("en"));
  const tab = { status: "blocked", statusSource: "hook", statusSince: 1_000_000 } as const;

  it("joins with ASCII commas in English and skips empty parts", () => {
    setLocale("en");
    expect(twJoin(["a", "", "b"])).toBe("a, b");
    const text = tabStatusText(tab);
    expect(text.startsWith("Needs an answer, since ")).toBe(true);
    expect(text.endsWith(", from Claude Code hooks")).toBe(true);
  });

  it("joins with the full-width comma in Chinese, with no ListFormat words", async () => {
    setLocale("zh-CN");
    await loadWorkspaceStrings("zh-CN");
    expect(twJoin(["a", "b"])).toBe("a，b");
    const text = tabStatusText(tab);
    expect(text.startsWith(zhCN["status.blocked"] + "，")).toBe(true);
    expect(text.endsWith("，" + zhCN["status.fromHooks"])).toBe(true);
  });
});

describe("tabStatusText source", () => {
  it("names the OSC status reports", () => {
    const text = tabStatusText({ status: "blocked", statusSource: "osc", statusSince: 1_000_000 });
    expect(text.endsWith(", from the agent's status reports")).toBe(true);
  });
});

describe("tw", () => {
  const { setLocale } = useI18n();
  afterEach(() => setLocale("en"));

  it("returns the English string at once", () => {
    setLocale("en");
    expect(tw("tasks")).toBe("Tasks");
  });

  it("replaces positional placeholders", () => {
    setLocale("en");
    expect(tw("preview.sessionsWarningOther", 3)).toBe("3 terminal sessions will be closed.");
  });

  it("returns the UI language's string once its dictionary has loaded", async () => {
    setLocale("fr");
    await loadWorkspaceStrings("fr");
    expect(tw("tasks")).toBe(fr.tasks);
    expect(tw("tasks")).not.toBe(en.tasks);
    expect(tw("preview.sessionsWarningOther", 2)).toBe(fr["preview.sessionsWarningOther"].replace("{0}", "2"));
  });

  it("loads the UI language's dictionary on its own, from the first string asked for", async () => {
    setLocale("pt-BR");
    expect(tw("tasks")).toBe(en.tasks);
    await vi.waitFor(() => expect(tw("tasks")).toBe(ptBR.tasks));
  });

  it("ends on the last language after two quick switches", async () => {
    setLocale("zh-CN");
    tw("tasks");
    setLocale("fr");
    tw("tasks");
    await vi.waitFor(() => expect(tw("tasks")).toBe(fr.tasks));
  });

  it("keeps English when the import fails, and a later call tries again", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      failEs.n = 1;
      failEs.attempts = 0;
      setLocale("es");
      expect(() => tw("tasks")).not.toThrow();
      // While the failing import is pending, no second one starts.
      tw("tasks");
      await loadWorkspaceStrings("es");
      expect(failEs.attempts).toBe(1);
      expect(tw("tasks")).toBe(en.tasks);
      // The failure is not cached: this call (or the one above) retried.
      await vi.waitFor(() => expect(tw("tasks")).not.toBe(en.tasks));
      expect(failEs.attempts).toBe(2);
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
