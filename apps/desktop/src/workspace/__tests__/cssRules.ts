/** CSS-source helpers shared by the workspace stylesheet tests (jsdom resolves no cascade). */

/** The source without its comments. */
export const strip = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");

/** A selector list split at its top-level commas: the ones inside `:is(…)` / `:not(…)` stay. */
export function splitSelectorList(list: string): string[] {
  const out: string[] = [];
  let depth = 0, from = 0;
  for (let i = 0; i < list.length; i++) {
    if (list[i] === "(") depth++;
    else if (list[i] === ")") depth--;
    else if (list[i] === "," && depth === 0) { out.push(list.slice(from, i)); from = i + 1; }
  }
  out.push(list.slice(from));
  return out.map((x) => x.trim()).filter(Boolean);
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
