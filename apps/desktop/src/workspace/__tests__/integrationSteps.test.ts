/**
 * integrationSteps.css — Integration mode's steps as cards on a rail (v4 visual
 * language, slice 6). Source rules: jsdom resolves no cascade, so the sheet is
 * read as text and its rules checked by selector (the scope prefix included).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ruleBodies, splitSelectorList, strip } from "./cssRules";

const P = ".ws-root .ws-integration";
const css = strip(readFileSync(resolve(__dirname, "../integrationSteps.css"), "utf8"));
const body = (sel: string) => ruleBodies(css, sel).replace(/\s+/g, " ");
const has = (sel: string, decl: string) => body(sel).includes(decl);

/** The index of the first rule whose selector list includes `sel`. */
function ruleIndex(sel: string): number {
  let i = 0;
  for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (splitSelectorList(m[1].trim().replace(/\s+/g, " ")).includes(sel)) return i;
    i++;
  }
  return -1;
}

describe("integrationSteps.css", () => {
  it("the current card is warm, the later card is dashed with no opacity", () => {
    expect(has(`${P} .im__step[data-state="current"] .im__card`, "background: linear-gradient(135deg, var(--ws-perm-bg), var(--ws-inset) 60%)")).toBe(true);
    expect(has(`${P} .im__step[data-state="current"] .im__card`, "border-color: var(--ws-step-cur-border)")).toBe(true);
    expect(has(`${P} .im__step[data-state="later"] .im__card`, "background: transparent")).toBe(true);
    expect(has(`${P} .im__step[data-state="later"] .im__card`, "border-style: dashed")).toBe(true);
    expect(has(`${P} .im__step[data-state="later"] .im__title`, "color: var(--ws-text-muted)")).toBe(true);
    expect(css).not.toMatch(/opacity\s*:/);
    expect(has(`${P} .im__card`, "border-radius: var(--ws-radius-panel)")).toBe(true);
    expect(has(`${P} .im__card`, "background: var(--ws-inset)")).toBe(true);
    expect(has(`${P} .im__card`, "border: 1px solid var(--ws-line)")).toBe(true);
  });

  it("dots: 28 px circles, current and done colours", () => {
    for (const d of ["width: 28px", "height: 28px", "border-radius: 50%", "background: var(--ws-step-dot-bg)", "color: var(--ws-step-dot-text)"]) {
      expect(has(`${P} .im__dot`, d), d).toBe(true);
    }
    expect(has(`${P} .im__rail`, "width: 28px")).toBe(true);
    expect(has(`${P} .im__rail-line`, "background: var(--ws-trunk)")).toBe(true);
    expect(has(`${P} .im__step[data-state="current"] .im__dot`, "background: var(--ws-step-cur-dot-bg)")).toBe(true);
    expect(has(`${P} .im__step[data-state="current"] .im__dot`, "color: var(--ws-step-cur-dot-text)")).toBe(true);
    expect(has(`${P} .im__step[data-state="done"] .im__dot`, "background: var(--ws-step-done-dot-bg)")).toBe(true);
    expect(has(`${P} .im__step[data-state="done"] .im__dot`, "color: var(--ws-step-done-dot-text)")).toBe(true);
    // The old step separator and the indent under the number are gone: the rail carries them.
    expect(has(`${P} .im__step`, "border: none")).toBe(true);
    expect(body(`${P} .im__step`)).not.toContain("border-bottom");
    expect(has(`${P} .im__step-body`, "padding-left: 0")).toBe(true);
  });

  it("colour modifiers follow .im__line in the sheet", () => {
    const line = ruleIndex(`${P} .im__line`);
    expect(line).toBeGreaterThanOrEqual(0);
    for (const m of [".im__muted", ".im__alert", ".im__fail", ".im__warn"]) {
      expect(ruleIndex(`${P} ${m}`), m).toBeGreaterThan(line);
    }
    expect(has(`${P} .im__muted`, "color: var(--ws-text-muted)")).toBe(true);
    expect(has(`${P} .im__alert`, "color: var(--ws-danger-text)")).toBe(true);
    expect(has(`${P} .im__fail`, "color: var(--ws-danger-text)")).toBe(true);
    expect(has(`${P} .im__warn`, "color: var(--ws-waiting-text)")).toBe(true);
    const status = ruleIndex(`${P} .im__status`);
    expect(status).toBeGreaterThanOrEqual(0);
    expect(ruleIndex(`${P} .im__status--publish:empty`)).toBeGreaterThan(status);
    expect(has(`${P} .im__status--publish:empty`, "display: none")).toBe(true);
  });

  it("the PR form's base label is pushed right in the sheet, after .im__muted (whose margin: 0 would win)", () => {
    const muted = ruleIndex(`${P} .im__muted`);
    expect(muted).toBeGreaterThanOrEqual(0);
    expect(ruleIndex(`${P} .im__base`)).toBeGreaterThan(muted);
    expect(has(`${P} .im__base`, "margin-left: auto")).toBe(true);
    expect(has(`${P} .im__base`, "font-family: var(--font-mono)")).toBe(true);
    // The scoped block no longer sets the margin or the font: at (0,2,0) it lost to .im__muted's (0,3,0).
    const src = readFileSync(resolve(__dirname, "../IntegrationPublish.vue"), "utf8");
    const scoped = (/<style scoped>([\s\S]*?)<\/style>/.exec(src)?.[1] ?? "").replace(/\/\*[\s\S]*?\*\//g, "");
    const base = /(?:^|\})\s*\.im__base\s*\{([^}]*)\}/.exec(scoped)?.[1] ?? "";
    expect(base).not.toMatch(/margin|font-family/);
  });

  it("only step 2's status box hides when empty: the other boxes are focus fallbacks", () => {
    expect(ruleIndex(`${P} .im__status:empty`)).toBe(-1);
    expect(css).not.toMatch(/\.im__status:empty/);
    // The modifier is on step 2's box only (IntegrationMode's and IntegrationMerge's boxes take the focus).
    for (const [file, n] of [["IntegrationPublish.vue", 1], ["IntegrationMode.vue", 0], ["IntegrationMerge.vue", 0]] as const) {
      const src = readFileSync(resolve(__dirname, "..", file), "utf8");
      expect(src.match(/class="im__status im__status--publish"/g)?.length ?? 0, file).toBe(n);
    }
  });

  it("the visually hidden pattern is whole", () => {
    for (const d of ["position: absolute", "width: 1px", "height: 1px", "margin: -1px", "padding: 0", "border: 0", "overflow: hidden", "clip: rect(0 0 0 0)", "white-space: nowrap"]) {
      expect(has(`${P} .im__sr`, d), d).toBe(true);
    }
  });

  it("no --color- token, no transition or animation", () => {
    expect(css).not.toContain("--color-");
    expect(css).not.toMatch(/transition\s*:/);
    expect(css).not.toMatch(/animation\s*:/);
    expect(css).not.toContain("@keyframes");
  });

  it("the root sits on the centre panel: transparent, padded, scrolling", () => {
    expect(has(P, "background: transparent")).toBe(true);
    expect(has(P, "padding: 4px 24px 24px")).toBe(true);
    expect(has(P, "overflow-y: auto")).toBe(true);
    expect(has(`${P} .im__steps`, "flex: 1 1 420px")).toBe(true);
    expect(has(`${P} .im__body`, "flex-wrap: wrap")).toBe(true);
  });

  it("PR chips: 6 px boxes, one tone each, the link inside takes the chip's colour", () => {
    for (const d of ["display: inline-flex", "align-items: center", "gap: 4px", "padding: 2px 8px", "border-radius: 6px", "font-size: var(--font-size-xs)", "font-weight: 600"]) {
      expect(has(`${P} .im__chip`, d), d).toBe(true);
    }
    const tones: Array<[string, string, string]> = [
      ["open", "var(--ws-pr-chip-bg)", "var(--ws-pr-text)"],
      ["draft", "var(--ws-seg-count-bg)", "var(--ws-text-secondary)"],
      ["closed", "var(--ws-danger-bg)", "var(--ws-danger-text)"],
      ["merged", "var(--ws-badge-r-bg)", "var(--ws-badge-r-text)"],
    ];
    for (const [t, bg, fg] of tones) {
      const sel = `${P} .im__chip[data-tone="${t}"]`;
      expect(has(sel, `background: ${bg}`), t).toBe(true);
      expect(has(sel, `color: ${fg}`), t).toBe(true);
    }
    expect(has(`${P} .im__chip .im__chip-link`, "padding: 0 2px")).toBe(true);
    expect(has(`${P} .im__chip .im__chip-link`, "color: inherit")).toBe(true);
    // After .im__link, which it overrides at a higher specificity anyway.
    expect(ruleIndex(`${P} .im__chip .im__chip-link`)).toBeGreaterThan(ruleIndex(`${P} .im__link`));
    // The ring inside a chip is the chip's text colour (pinned at 3:1 on each tint in the contrast test).
    expect(has(`${P} .im__chip .im__chip-link:focus-visible`, "outline-color: currentColor")).toBe(true);
    expect(ruleIndex(`${P} .im__chip .im__chip-link:focus-visible`)).toBeGreaterThan(ruleIndex(`${P} .im__link:focus-visible`));
  });

  it("the Draft checkbox follows the theme's colour scheme", () => {
    const sel = `${P} .im__check input`;
    expect(has(sel, "color-scheme: dark")).toBe(true);
    expect(has(`[data-theme="light"] ${sel}`, "color-scheme: light")).toBe(true);
  });
});
