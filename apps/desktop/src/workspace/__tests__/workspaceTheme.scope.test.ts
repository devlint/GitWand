/**
 * workspaceTheme.css must touch nothing outside the workspace: every rule is
 * under `.ws-root` (or a `.btn.ws-btn--*` modifier), the token remap covers
 * the aliases main.css derives, and only WorkspaceBody.vue imports it.
 */
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const SRC = resolve(__dirname, "../..");
const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");
const css = strip(readFileSync(resolve(__dirname, "../workspaceTheme.css"), "utf8"));

/** Selectors of every rule, `@media` bodies included. */
function selectors(source: string): string[] {
  const out: string[] = [];
  const walk = (s: string) => {
    let i = 0;
    while (i < s.length) {
      const open = s.indexOf("{", i);
      if (open < 0) break;
      const head = s.slice(i, open).trim();
      let depth = 1, j = open + 1;
      while (j < s.length && depth) { if (s[j] === "{") depth++; else if (s[j] === "}") depth--; j++; }
      const body = s.slice(open + 1, j - 1);
      if (head.startsWith("@")) walk(body);
      else out.push(...head.split(",").map((x) => x.trim()).filter(Boolean));
      i = j;
    }
  };
  walk(source);
  return out;
}

function ruleBodies(source: string, selector: string): string {
  let out = "";
  for (const m of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1].trim().replace(/\s+/g, " ").split(/\s*,\s*/).includes(selector)) out += m[2];
  }
  return out;
}

const inScope = (s: string) => /^(\[data-theme="light"\] )?\.ws-root(?![\w-])/.test(s) || /^\.btn\.ws-btn--/.test(s);

describe("workspaceTheme.css scope", () => {
  it("every rule is scoped to the workspace", () => {
    expect(selectors(css).filter((s) => !inScope(s))).toEqual([]);
  });

  it("the scope check rejects look-alike class names", () => {
    expect(inScope(".ws-root .x")).toBe(true);
    expect(inScope('[data-theme="light"] .ws-root')).toBe(true);
    for (const s of [".ws-root-foo .x", ".ws-rootx", ".btn.other", ".x .ws-root"]) expect(inScope(s), s).toBe(false);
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
    const declared = ruleBodies(css, ".ws-root");
    const missing = derived.filter((x) => !new RegExp(`${x}\\s*:`).test(declared));
    expect(missing).toEqual([]);
  });

  it("only WorkspaceBody.vue imports the stylesheet", () => {
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const p = join(dir, name);
        if (statSync(p).isDirectory()) { walk(p); continue; }
        if (!/\.(vue|ts|css|mjs)$/.test(name) || /\.test\.ts$/.test(name)) continue;
        if (readFileSync(p, "utf8").includes("workspaceTheme.css")) hits.push(relative(SRC, p));
      }
    };
    walk(SRC);
    expect(hits).toEqual(["workspace/WorkspaceBody.vue"]);
  });

  it("no pill radius anywhere in it", () => {
    expect(css).not.toContain("--radius-pill");
    expect(css).not.toContain("9999px");
    for (const m of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (/btn/.test(m[1])) expect(m[2], m[1].trim()).not.toMatch(/border-radius\s*:\s*50%/);
    }
  });
});
