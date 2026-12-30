/**
 * What keeps the code from growing back while it is taken apart: how long a
 * file may be, and which files reach into another domain. Pure: the tree comes
 * from the caller. `src/__tests__/limits.test.ts` compares with `limits.json`.
 */

/** A file `limits.json` does not list stays under this many lines. */
export const MAX_LINES = 1500;
/** Lines a listed file may take before its ceiling is an issue: a fix is not a debate. */
const ROOM = 50;
/** A ceiling this far above its file has to come down. */
export const SLACK = 250;

/** Sources with a length limit. Not the dictionaries: they are data, and every string adds a line to each. */
export function isLimited(path) {
  if (/(^|\/)(__tests__|__fixtures__|test-utils)\//.test(path) || /(\.(test|spec)\.\w+|\.d\.m?ts|(^|[/_])tests\.rs)$/.test(path)) {
    return false;
  }
  return (
    /^[^/]+\.mjs$/.test(path) ||
    /^src-tauri\/src\/.+\.rs$/.test(path) ||
    (/^src\/.+\.(vue|ts|css)$/.test(path) && !path.startsWith("src/locales/"))
  );
}

/** A Rust file without its test modules, each closed by the first `}` in column 0. */
function withoutRustTests(text) {
  const out = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (/^#\[cfg\((test|all\(test,.*\))\)\]$/.test(lines[i])) {
      let at = i + 1;
      while (lines[at]?.startsWith("#[")) at++;
      if (/^(pub(\(\w+\))? )?mod \w+ \{$/.test(lines[at] ?? "")) {
        while (at < lines.length && lines[at] !== "}") at++;
        i = at;
        continue;
      }
    }
    out.push(lines[i]);
  }
  return out.join("\n");
}

/** Lines of a file. The test modules of a Rust one are free: a test is never one too many. */
export function lineCount(path, text) {
  const code = text.replace(/\r\n/g, "\n");
  return (path.endsWith(".rs") ? withoutRustTests(code) : code).replace(/\n$/, "").split("\n").length;
}

/** The ceiling to list for a file of `lines` lines. */
export const ceilingFor = (lines) => Math.ceil((lines + ROOM) / 100) * 100;

/** `lines` and `ceilings`: `{ path: number }`. What to do, one sentence each. */
export function sizeProblems(lines, ceilings) {
  const out = [];
  for (const [path, n] of Object.entries(lines)) {
    const max = ceilings[path];
    if (max === undefined) {
      if (n > MAX_LINES) out.push(`${path}: ${n} lines, a file stays under ${MAX_LINES}. Split it.`);
    } else if (n > max) {
      out.push(`${path}: ${n} lines, its ceiling is ${max}. Put the new code in a file of its own.`);
    } else if (n <= MAX_LINES - ROOM) {
      out.push(`${path}: ${n} lines, back under ${MAX_LINES}. Remove it from map/limits.json.`);
    } else if (max - n > SLACK) {
      out.push(`${path}: ${n} lines. Lower its ceiling to ${ceilingFor(n)} in map/limits.json.`);
    }
  }
  for (const path of Object.keys(ceilings)) {
    if (!(path in lines)) out.push(`${path}: gone. Remove it from map/limits.json.`);
  }
  return out;
}

/**
 * The files that import from another domain, `{ "from > to": [paths] }`. Free:
 * importing `shared`, which is for that, and the imports of `shell`, which puts
 * the domains together. `sources` as `scan()` gives them.
 */
export function importsAcross(sources, fileDomain) {
  const found = {};
  for (const file of sources) {
    const to = fileDomain.get(file.path);
    for (const importer of new Set([...file.eager, ...file.lazy])) {
      const from = fileDomain.get(importer);
      if (!from || !to || from === to || from === "shell" || to === "shared") continue;
      (found[`${from} > ${to}`] ??= new Set()).add(importer);
    }
  }
  return Object.fromEntries(
    Object.keys(found)
      .sort()
      .map((pair) => [pair, [...found[pair]].sort()]),
  );
}
