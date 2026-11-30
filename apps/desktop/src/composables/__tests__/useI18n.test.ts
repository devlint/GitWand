import { describe, it, expect } from "vitest";
import { t } from "../useI18n";

describe("t — positional interpolation", () => {
  it("replaces every occurrence of a placeholder, not only the first", () => {
    // en: "Rebase {0} onto {1}, then fast-forward {1}."
    expect(t("mergeBack.previewIntro.rebase", "task/x", "main")).toBe(
      "Rebase task/x onto main, then fast-forward main.",
    );
  });

  it("inserts an argument holding $ patterns as text", () => {
    // `$'`, `$&` and `$$` would be replacement patterns for a string replacement.
    expect(t("settings.git.templateImportFailed", "~/tmpl$'x.txt $& $$")).toBe(
      "Could not import the commit template: ~/tmpl$'x.txt $& $$",
    );
  });

  it("does not substitute a placeholder found inside an argument", () => {
    expect(t("mergeBack.previewIntro.rebase", "task/{1}", "main")).toBe(
      "Rebase task/{1} onto main, then fast-forward main.",
    );
  });

  it("leaves a non-canonical placeholder such as {01} as text", () => {
    expect(t("settings.git.templateImportFailed", "a{01}b")).toBe("Could not import the commit template: a{01}b");
  });
});
