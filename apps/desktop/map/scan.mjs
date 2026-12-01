/**
 * Pure scan of the desktop tree: which frontend files exist, who imports them,
 * and which Tauri commands are registered, declared where, and called from
 * where. No filesystem access: it works on a `Tree`, so tests feed it an
 * object literal and `fsTree.mjs` feeds it the real thing.
 *
 * @typedef {{ files: string[]; read(path: string): string }} Tree
 * @typedef {{ route?: string; desktopOnly?: string }} RegistryEntry
 * @typedef {{
 *   findRegisteredCommands(libRs: string): string[];
 *   stripRustCommentsAndStrings(src: string): string;
 * }} Parse
 * @typedef {{
 *   path: string;
 *   kind: "component" | "composable" | "other";
 *   loc: number;
 *   test: boolean;
 *   eager: string[];
 *   lazy: string[];
 * }} SourceFile
 * @typedef {{
 *   name: string;
 *   module: string;
 *   registry: "route" | "gap" | "desktopOnly" | null;
 *   callers: string[];
 * }} Command
 * @typedef {{ sources: SourceFile[]; commands: Command[]; unregistered: string[] }} Scan
 */

const FRONT = "src/";
const RUST = "src-tauri/src/";
const CODE_EXT = /\.(?:ts|vue|js|mjs)$/;
const RESOLVE_EXT = [".ts", ".vue", ".js", ".mjs", ".json", ".css"];

/** @param {string} p */
const posix = (p) => p.replace(/\\/g, "/");

/** @param {string} rel path relative to src */
function isTestFile(rel) {
  return /(^|\/)__tests__\//.test(rel) || /\.(?:test|spec)\.[cm]?[jt]s$/.test(rel);
}

/**
 * Not a source: tests, declarations, test scaffolding, assets and locale JSON
 * (locale `.ts` files stay).
 * @param {string} rel path relative to src
 */
function isSource(rel) {
  if (isTestFile(rel)) return false;
  if (rel.endsWith(".d.ts")) return false;
  if (rel === "test-setup.ts" || rel.startsWith("test-utils/")) return false;
  if (rel.startsWith("assets/")) return false;
  if (rel.startsWith("locales/") && rel.endsWith(".json")) return false;
  return true;
}

/**
 * The code of a frontend file with comments removed (string and template
 * literals are left alone, so a URL in a string is not taken for a comment).
 * For a `.vue` file only the `<script>` blocks are kept.
 * @param {string} rel
 * @param {string} text
 */
function frontendCode(rel, text) {
  if (rel.endsWith(".vue")) {
    const blocks = [...text.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)];
    text = blocks.map((m) => m[1]).join("\n");
  }
  return stripJsComments(text);
}

/** @param {string} s */
function stripJsComments(s) {
  const parts = [];
  let i = 0;
  const n = s.length;
  while (i < n) {
    const c = s[i];
    const next = s[i + 1];
    if (c === "/" && next === "/") {
      const end = s.indexOf("\n", i);
      i = end === -1 ? n : end;
    } else if (c === "/" && next === "*") {
      const end = s.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      parts.push(" ");
    } else if (c === '"' || c === "'" || c === "`") {
      let j = i + 1;
      while (j < n && s[j] !== c) j += s[j] === "\\" ? 2 : 1;
      parts.push(s.slice(i, j + 1));
      i = j + 1;
    } else {
      parts.push(c);
      i++;
    }
  }
  return parts.join("");
}

/**
 * Resolve an import specifier written in `from` to a source path, or null when
 * it is not a project file. Paths are relative to src.
 * @param {string} from
 * @param {string} spec
 * @param {Set<string>} known
 */
function resolveImport(from, spec, known) {
  let base;
  if (spec.startsWith("@/")) base = spec.slice(2);
  else if (spec.startsWith("./") || spec.startsWith("../")) {
    const parts = from.split("/").slice(0, -1);
    for (const seg of spec.split("/")) {
      if (seg === "." || seg === "") continue;
      if (seg === "..") parts.pop();
      else parts.push(seg);
    }
    base = parts.join("/");
  } else return null;
  const candidates = [
    base,
    ...RESOLVE_EXT.map((e) => base + e),
    ...RESOLVE_EXT.map((e) => `${base}/index${e}`),
  ];
  return candidates.find((c) => known.has(c)) ?? null;
}

/**
 * @param {Tree} tree
 * @param {Record<string, RegistryEntry>} registry
 * @param {Parse} parse
 * @returns {Scan}
 */
export function scan(tree, registry, parse) {
  const files = tree.files.map(posix);
  /** normalised path -> path as given, so reads use what the tree knows */
  const original = new Map(tree.files.map((f) => [posix(f), f]));
  const read = (/** @type {string} */ p) => tree.read(original.get(p) ?? p);

  const frontRel = files.filter((f) => f.startsWith(FRONT)).map((f) => f.slice(FRONT.length));
  const rustFiles = files.filter((f) => f.startsWith(RUST) && f.endsWith(".rs"));

  const sourcePaths = frontRel.filter(isSource).sort();
  const known = new Set(sourcePaths);
  const testBasenames = frontRel
    .filter((f) => /(^|\/)__tests__\//.test(f) && /\.test\.[cm]?[jt]s$/.test(f))
    .map((f) => f.slice(f.lastIndexOf("/") + 1));

  /** Non-test code files, comments stripped. */
  const code = new Map();
  for (const rel of frontRel) {
    if (isTestFile(rel) || rel.endsWith(".d.ts") || !CODE_EXT.test(rel)) continue;
    code.set(rel, frontendCode(rel, read(FRONT + rel)));
  }

  // Importers. `import("x")` cannot match the static form: that regex needs a
  // quote right after `import`.
  /** @type {Map<string, {eager: Set<string>; lazy: Set<string>}>} */
  const importers = new Map(sourcePaths.map((p) => [p, { eager: new Set(), lazy: new Set() }]));
  const staticRe = /(?:\bfrom|\bimport)\s*(["'])([^"'\n]+)\1/g;
  const lazyRe = /\bimport\s*\(\s*(["'])([^"'\n]+)\1\s*\)/g;
  for (const [rel, text] of code) {
    if (!known.has(rel)) continue;
    for (const [re, key] of /** @type {const} */ ([
      [staticRe, "eager"],
      [lazyRe, "lazy"],
    ])) {
      for (const m of text.matchAll(re)) {
        const target = resolveImport(rel, m[2], known);
        if (target && target !== rel) importers.get(target)?.[key].add(rel);
      }
    }
  }

  const sources = sourcePaths.map((path) => {
    const text = read(FRONT + path);
    const stem = path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
    const loc = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    const imp = importers.get(path);
    return /** @type {SourceFile} */ ({
      path,
      kind: path.endsWith(".vue")
        ? "component"
        : path.startsWith("composables/") && path.endsWith(".ts")
          ? "composable"
          : "other",
      loc,
      test: testBasenames.some(
        (b) => b === `${stem}.test.ts` || (b.startsWith(`${stem}.`) && b.endsWith(".test.ts")),
      ),
      eager: [...(imp?.eager ?? [])].sort(),
      lazy: [...(imp?.lazy ?? [])].sort(),
    });
  });

  // Commands: declared in a comment-stripped Rust file, registered in lib.rs.
  const libPath = `${RUST}lib.rs`;
  const registered = new Set(files.includes(libPath) ? parse.findRegisteredCommands(read(libPath)) : []);
  const attrRe =
    /#\[tauri::command(?:\([^\]]*\))?\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\s*\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/g;
  /** @type {Map<string, string>} declared name -> module */
  const declared = new Map();
  for (const f of rustFiles.slice().sort()) {
    for (const m of parse.stripRustCommentsAndStrings(read(f)).matchAll(attrRe)) {
      if (!declared.has(m[1])) declared.set(m[1], f.slice(RUST.length));
    }
  }

  // Callers: one pass over the frontend, indexing whole string literals that
  // equal a registered command name.
  /** @type {Map<string, Set<string>>} */
  const literalFiles = new Map();
  const literalRe = /(["'`])([A-Za-z_][A-Za-z0-9_]*)\1/g;
  for (const [rel, text] of code) {
    for (const m of text.matchAll(literalRe)) {
      if (!declared.has(m[2]) || !registered.has(m[2])) continue;
      let set = literalFiles.get(m[2]);
      if (!set) literalFiles.set(m[2], (set = new Set()));
      set.add(rel);
    }
  }

  /** @type {Command[]} */
  const commands = [...declared]
    .filter(([name]) => registered.has(name))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, module]) => {
      const entry = registry[name];
      return {
        name,
        module,
        registry: entry
          ? entry.route
            ? "route"
            : entry.desktopOnly?.startsWith("GAP:")
              ? "gap"
              : "desktopOnly"
          : null,
        callers: [...(literalFiles.get(name) ?? [])].sort(),
      };
    });
  const unregistered = [...declared.keys()].filter((n) => !registered.has(n)).sort();
  return { sources, commands, unregistered };
}
