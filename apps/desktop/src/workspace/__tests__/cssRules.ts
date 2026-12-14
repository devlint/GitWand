/** CSS-source helpers shared by the workspace stylesheet tests (jsdom resolves no cascade). */

/** The source without its comments. */
export const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");

/**
 * A selector list split at its top-level commas: the ones inside `(…)` (`:is`,
 * `:not`), `[…]` or a quoted string stay. Depth never goes below 0.
 */
export function splitSelectorList(list: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0, quote = "";
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth = Math.max(0, depth - 1);
    else if (c === "," && depth === 0) { out.push(list.slice(from, i)); from = i + 1; }
  }
  out.push(list.slice(from));
  return out.map((x) => x.trim()).filter(Boolean);
}

/** The text between the parenthesis that opens at `open` and its balanced close. */
export function balancedParens(s: string, open: number): string {
  let depth = 0;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")" && --depth === 0) return s.slice(open + 1, i);
  }
  throw new Error("unbalanced parenthesis");
}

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
      else out.push(...splitSelectorList(head));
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
    if (splitSelectorList(m[1].trim().replace(/\s+/g, " ")).includes(selector)) out += m[2];
  }
  return out;
}

/** The body of the SFC's scoped `<style>` block. */
export function styleOf(sfc: string): string {
  return /<style scoped[^>]*>([\s\S]*?)<\/style>/.exec(sfc)?.[1] ?? "";
}
