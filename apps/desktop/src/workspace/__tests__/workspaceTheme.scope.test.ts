/**
 * workspaceTheme.css, workspaceTerminal.css and workspaceFiles.css must touch nothing outside the
 * workspace: every rule is under `.ws-root` (or a `.btn.ws-btn--*` modifier),
 * the token remap covers the aliases main.css derives, and only
 * WorkspaceBody.vue imports them. workspaceTerminal.css restyles the shared
 * terminal strip, so its rules sit under `.ws-root .ws-surface` (or the frame).
 * workspaceFiles.css restyles the shared Files internals (editor area, tree),
 * so its rules sit under `.ws-root .ws-files`.
 * integrationSteps.css (Integration mode's steps) sits under `.ws-root .ws-integration`;
 * it loads with the lazy IntegrationMode chunk, so its three step components import it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { ruleBodies, selectors, strip } from "./cssRules";

const SRC = resolve(__dirname, "../..");
const SHEETS = ["workspaceTheme.css", "workspaceTerminal.css", "workspaceFiles.css"] as const;
const read = (name: string) => strip(readFileSync(resolve(__dirname, "..", name), "utf8"));
const css = read("workspaceTheme.css");

/** A workspaceTerminal.css selector: under `.ws-root .ws-surface`, the surfaces column or the frame's cards. */
const under = /^(\[data-theme="light"\] )?\.ws-root \.ws-(surface|surfaces|surfaces--bar|surfaces--perms|frame-perms)(?![\w-])/;

/** A workspaceFiles.css selector: under `.ws-root .ws-files`, Files mode's root. */
const underFiles = /^(\[data-theme="light"\] )?\.ws-root \.ws-files(?![\w-])/;

/** An integrationSteps.css selector: under `.ws-root .ws-integration`, Integration mode's root. */
const underIntegration = /^(\[data-theme="light"\] )?\.ws-root \.ws-integration(?![\w-])/;

const inScope = (s: string) => /^(\[data-theme="light"\] )?\.ws-(root|modal)(?![\w-])/.test(s) || /^\.btn\.ws-btn--/.test(s);

describe("workspaceTheme.css scope", () => {
  it.each(SHEETS)("every rule is scoped to the workspace (%s)", (name) => {
    expect(selectors(read(name)).filter((s) => !inScope(s))).toEqual([]);
  });

  it("every workspaceTerminal.css rule is under .ws-root .ws-surface", () => {
    const all = selectors(read("workspaceTerminal.css"));
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((s) => !under.test(s))).toEqual([]);
  });

  it("the terminal scope check rejects look-alike class names", () => {
    for (const s of [".ws-root .ws-surface .tp__tab", ".ws-root .ws-surfaces .ws-surface", ".ws-root .ws-surfaces--bar .ws-surface .tp__host", '[data-theme="light"] .ws-root .ws-surface .tp__host']) {
      expect(under.test(s), s).toBe(true);
    }
    for (const s of [".ws-root .ws-surface-foo .x", ".ws-root .ws-surfaces--barx", ".ws-root .ws-frame-permsx", ".ws-root .x .ws-surface"]) {
      expect(under.test(s), s).toBe(false);
    }
  });

  it("every workspaceFiles.css rule is under .ws-root .ws-files", () => {
    const all = selectors(read("workspaceFiles.css"));
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((s) => !underFiles.test(s))).toEqual([]);
  });

  it("the files scope check rejects look-alike class names", () => {
    for (const s of [".ws-root .ws-files .fe__tab", '[data-theme="light"] .ws-root .ws-files .ftp__row', ".ws-root .ws-files:focus-within .x"]) {
      expect(underFiles.test(s), s).toBe(true);
    }
    for (const s of [".ws-root .ws-filesx .fe__tab", ".ws-root .ws-files-old .fe__tab", ".ws-root .x .ws-files .fe__tab", ".fe__tab"]) {
      expect(underFiles.test(s), s).toBe(false);
    }
  });

  it("--gw-vt-ansi is set only under the light theme", () => {
    const sheet = read("workspaceTerminal.css");
    let seen = 0;
    for (const m of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/--gw-vt-ansi\s*:/.test(m[2])) continue;
      seen++;
      for (const s of m[1].split(",").map((x) => x.trim())) expect(s).toMatch(/^\[data-theme="light"\] \.ws-root /);
    }
    expect(seen).toBeGreaterThan(0);
  });

  it("the scope check rejects look-alike class names", () => {
    expect(inScope(".ws-root .x")).toBe(true);
    expect(inScope('[data-theme="light"] .ws-root')).toBe(true);
    expect(inScope(".ws-modal.base-modal-overlay .base-modal")).toBe(true);
    for (const s of [".ws-root-foo .x", ".ws-rootx", ".btn.other", ".x .ws-root", ".ws-modalx", ".ws-modal-foo .x", ".x .ws-modal"]) expect(inScope(s), s).toBe(false);
  });

  it("the remap covers every alias main.css derives from a remapped token", () => {
    const remapped = [
      "--color-bg", "--color-bg-secondary", "--color-bg-tertiary", "--color-border", "--color-border-strong",
      "--color-text", "--color-text-muted", "--color-text-subtle", "--color-accent", "--color-accent-hover",
      "--color-accent-soft", "--color-accent-text", "--color-focus-ring",
    ];
    const main = strip(readFileSync(resolve(SRC, "assets/main.css"), "utf8"));
    const blocks = ruleBodies(main, ":root") + ruleBodies(main, '[data-theme="dark"]') + ruleBodies(main, '[data-theme="light"]');
    const derived: string[] = [];
    for (const d of blocks.matchAll(/(--color-[\w-]+)\s*:\s*([^;]*var\((--color-[\w-]+)[^;]*);/g)) {
      const refs = [...d[2].matchAll(/var\((--color-[\w-]+)/g)].map((r) => r[1]);
      if (refs.some((r) => remapped.includes(r)) && !remapped.includes(d[1])) derived.push(d[1]);
    }
    expect(derived.length).toBeGreaterThan(0);
    for (const root of [".ws-root", ".ws-modal"]) {
      const declared = ruleBodies(css, root);
      const missing = derived.filter((x) => !new RegExp(`${x}\\s*:`).test(declared));
      expect(missing, root).toEqual([]);
    }
  });

  it.each(SHEETS)("only WorkspaceBody.vue imports %s", (sheet) => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { if (name !== "__tests__") walk(p); continue; }
        if (!/\.(vue|ts|css|mjs)$/.test(name) || /\.test\.ts$/.test(name)) continue;
        if (readFileSync(p, "utf8").includes(sheet)) hits.push(relative(SRC, p));
      }
    };
    walk(SRC);
    expect(hits).toEqual(["workspace/WorkspaceBody.vue"]);
  });

  it.each(SHEETS)("no pill radius in %s", (name) => {
    const css = read(name);
    expect(css).not.toContain("--radius-pill");
    expect(css).not.toContain("9999px");
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/btn/.test(m[1])) expect(m[2], m[1].trim()).not.toMatch(/border-radius\s*:\s*50%/);
    }
  });

  it("every integrationSteps.css rule is under .ws-root .ws-integration", () => {
    const all = selectors(read("integrationSteps.css"));
    expect(all.length).toBeGreaterThan(0);
    expect(all.filter((s) => !underIntegration.test(s))).toEqual([]);
  });

  it("the integration scope check rejects look-alike class names", () => {
    for (const s of [".ws-root .ws-integration", ".ws-root .ws-integration .im__line", '[data-theme="light"] .ws-root .ws-integration .im__dot']) {
      expect(underIntegration.test(s), s).toBe(true);
    }
    for (const s of [".ws-root .ws-integrationx", ".ws-root .ws-integration-old .im__line", ".ws-root .x .ws-integration", ".im__line"]) {
      expect(underIntegration.test(s), s).toBe(false);
    }
  });

  it("only the three step components import integrationSteps.css", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { if (name !== "__tests__") walk(p); continue; }
        if (!/\.(vue|ts|css|mjs)$/.test(name) || /\.test\.ts$/.test(name)) continue;
        if (readFileSync(p, "utf8").includes("integrationSteps.css")) hits.push(relative(SRC, p));
      }
    };
    walk(SRC);
    expect(hits.sort()).toEqual(["workspace/IntegrationMerge.vue", "workspace/IntegrationMode.vue", "workspace/IntegrationPublish.vue"]);
  });

  it("no pill radius in integrationSteps.css", () => {
    const sheet = read("integrationSteps.css");
    expect(sheet).not.toContain("--radius-pill");
    expect(sheet).not.toContain("9999px");
    for (const m of sheet.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      // Circles only for the step dots (non-interactive marks).
      if (!/\.im__dot\s*$/.test(m[1].trim())) expect(m[2], m[1].trim()).not.toMatch(/border-radius\s*:\s*50%/);
    }
  });
  it("pane-head rules follow the order: base, then close, then close:hover", () => {
    const heads = selectors(css);
    const at = (sel: string) => heads.indexOf(sel);
    const base = at(".ws-root .ws-pane-head");
    const close = at(".ws-root .ws-pane-head__close");
    const hover = at(".ws-root .ws-pane-head__close:hover:not(:disabled)");
    expect(base).toBeGreaterThanOrEqual(0);
    expect(close).toBeGreaterThan(base);
    expect(hover).toBeGreaterThan(close);
  });

  // Each entry: the component, its class prefix, and the head selectors it must not style itself.
  // Tasks 5 and 6 append ActivityPanel.vue and RequestsPanel.vue.
  const HEAD_OWNERS: [string, string, string[]][] = [
    ["GitTreePane.vue", ".ws-tree", ["__head", "__title", "__close"]],
    ["PrPane.vue", ".ws-pr", ["__head", "__title", "__close"]],
    ["RestorePane.vue", ".ws-restore", ["__head", "__title", "__close"]],
    ["ActivityPanel.vue", ".ws-activity", ["__head", "__heading", "__close"]],
    ["RequestsPanel.vue", ".ws-requests", ["__head", "__title", "__close"]],
  ];
  it.each(HEAD_OWNERS)("no scoped head rule is left in %s", (file, prefix, heads) => {
    const src = readFileSync(resolve(__dirname, "..", file), "utf8");
    const scoped = strip(/<style scoped[^>]*>([\s\S]*?)<\/style>/.exec(src)?.[1] ?? "");
    for (const h of heads) expect(selectors(scoped).filter((s) => s.startsWith(prefix + h)), prefix + h).toEqual([]);
  });

  it("the popover frame is in workspaceTheme.css under .ws-root", () => {
    const body = ruleBodies(css, ".ws-root .ws-popover");
    for (const d of ["var(--ws-panel)", "var(--ws-line-strong)", "var(--ws-radius-panel)", "var(--ws-popover-shadow)", "var(--ws-text)"]) {
      expect(body, d).toContain(d);
    }
  });

  it("the three pane bodies use workspace variables, the error line the danger text", () => {
    for (const [file] of HEAD_OWNERS.slice(0, 3)) {
      const src = readFileSync(resolve(__dirname, "..", file), "utf8");
      const scoped = strip(/<style scoped[^>]*>([\s\S]*?)<\/style>/.exec(src)?.[1] ?? "");
      // `:deep()` rules target the embedded views' own classes and may use their tokens.
      const own = scoped.replace(/[^{}]*:deep\([^{}]*\{[^{}]*\}/g, "");
      expect(own, file).not.toContain("--color-");
    }
    const tree = strip(/<style scoped[^>]*>([\s\S]*?)<\/style>/.exec(readFileSync(resolve(__dirname, "../GitTreePane.vue"), "utf8"))?.[1] ?? "");
    expect(ruleBodies(tree, ".ws-tree__error")).toContain("color: var(--ws-danger-text)");
  });
});
