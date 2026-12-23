/**
 * App.vue: the error banner is painted above the floating Files panel, which
 * covers the top of the view in its default place. jsdom does no stacking, so
 * this pins the rules.
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function zIndexOf(file: string, selector: string): number {
  const source = readFileSync(resolve(__dirname, "..", file), "utf-8");
  const rule = source.match(new RegExp(`\\n\\${selector} \\{([^}]*)\\}`))![1];
  expect(rule).toMatch(/\bposition:\s*(relative|absolute|fixed|sticky);/);
  return Number(rule.match(/\bz-index:\s*(\d+);/)?.[1] ?? 0);
}

describe("the classic error banner", () => {
  it("is above the floating panels, and below the header's menus and the dialogs", () => {
    const banner = zIndexOf("App.vue", ".error-toast");
    expect(banner).toBeGreaterThan(zIndexOf("components/FileExplorerPanel.vue", ".fe"));
    expect(banner).toBeGreaterThan(20); // TerminalPanel, floating
    expect(banner).toBeLessThan(50);
  });

  it("lets nothing show through: its tint lies on the page's own background", () => {
    const source = readFileSync(resolve(__dirname, "../App.vue"), "utf-8");
    expect(source.match(/\n\.error-toast \{([^}]*)\}/)![1]).toMatch(/background: .*, var\(--color-bg\);/);
  });

  it("shows a long message whole: its end says what to do", () => {
    const source = readFileSync(resolve(__dirname, "../App.vue"), "utf-8");
    expect(source.match(/\n\.error-toast-text \{([^}]*)\}/)![1]).not.toMatch(/nowrap|ellipsis/);
  });
});
