import { describe, it, expect, afterEach } from "vitest";
import en from "../../locales/workspace/en";
import fr from "../../locales/workspace/fr";
import es from "../../locales/workspace/es";
import ptBR from "../../locales/workspace/pt-BR";
import zhCN from "../../locales/workspace/zh-CN";
import { useI18n } from "../../composables/useI18n";
import { tw, loadWorkspaceStrings } from "../workspaceStrings";

describe("workspace dictionaries", () => {
  const DICTIONARIES = { fr, es, "pt-BR": ptBR, "zh-CN": zhCN } as const;
  for (const [code, dict] of Object.entries(DICTIONARIES)) {
    it(`${code} has exactly the keys of en`, () => {
      expect(Object.keys(dict).sort()).toEqual(Object.keys(en).sort());
    });
  }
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
    expect(tw("preview.sessionsWarning", 3)).toBe("3 terminal sessions will be closed.");
  });

  it("returns the UI language's string once its dictionary has loaded", async () => {
    setLocale("fr");
    await loadWorkspaceStrings("fr");
    expect(tw("title")).toBe(fr.title);
    expect(tw("title")).not.toBe(en.title);
    expect(tw("preview.sessionsWarning", 2)).toBe(fr["preview.sessionsWarning"].replace("{0}", "2"));
  });
});
