/** CSS-source helpers shared by the workspace stylesheet tests (jsdom resolves no cascade). */

/** The source without its comments. */
export const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");

/** Selectors of every rule, `@media` bodies included. */
export function selectors(source: string): string[] {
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

/** The declarations of every rule whose selector list includes `selector`. */
export function ruleBodies(source: string, selector: string): string {
  let out = "";
  for (const m of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (m[1].trim().replace(/\s+/g, " ").split(/\s*,\s*/).includes(selector)) out += m[2];
  }
  return out;
}
