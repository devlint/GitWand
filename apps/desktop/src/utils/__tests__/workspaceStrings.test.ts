import { describe, it, expect, afterEach, vi } from "vitest";
import en from "../../locales/workspace/en";
import fr from "../../locales/workspace/fr";
import ptBR from "../../locales/workspace/pt-BR";
import zhCN from "../../locales/workspace/zh-CN";
import { useI18n } from "../../composables/useI18n";
import { tw, loadWorkspaceStrings } from "../workspaceStrings";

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

describe("tw", () => {
  const { setLocale } = useI18n();
  afterEach(() => setLocale("en"));

  it("returns the English string at once", () => {
    setLocale("en");
    expect(tw("title")).toBe("Workspace");
  });

  it("replaces positional placeholders", () => {
    setLocale("en");
    expect(tw("preview.sessionsWarningOther", 3)).toBe("3 terminal sessions will be closed.");
  });

  it("returns the UI language's string once its dictionary has loaded", async () => {
    setLocale("fr");
    await loadWorkspaceStrings("fr");
    expect(tw("title")).toBe(fr.title);
    expect(tw("title")).not.toBe(en.title);
    expect(tw("preview.sessionsWarningOther", 2)).toBe(fr["preview.sessionsWarningOther"].replace("{0}", "2"));
  });

  it("loads the UI language's dictionary on its own, from the first string asked for", async () => {
    setLocale("pt-BR");
    expect(tw("title")).toBe(en.title);
    await vi.waitFor(() => expect(tw("title")).toBe(ptBR.title));
  });

  it("ends on the last language after two quick switches", async () => {
    setLocale("zh-CN");
    tw("title");
    setLocale("fr");
    tw("title");
    await vi.waitFor(() => expect(tw("title")).toBe(fr.title));
  });

  it("keeps English when the import fails, and a later call tries again", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      failEs.n = 1;
      failEs.attempts = 0;
      setLocale("es");
      expect(() => tw("title")).not.toThrow();
      // While the failing import is pending, no second one starts.
      tw("title");
      await loadWorkspaceStrings("es");
      expect(failEs.attempts).toBe(1);
      expect(tw("title")).toBe(en.title);
      // The failure is not cached: this call (or the one above) retried.
      await vi.waitFor(() => expect(tw("title")).not.toBe(en.title));
      expect(failEs.attempts).toBe(2);
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
