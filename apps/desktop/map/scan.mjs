/**
 * Pure scan of the desktop tree: which frontend files exist, who imports them,
 * and which Tauri commands are registered, declared where, and called from
 * where. No filesystem access: it works on a `Tree`, so tests feed it an
 * object literal and `fsTree.mjs` feeds it the real thing.
 *
 * Types: see `scan.d.mts`.
 *
 * @typedef {import("./scan.mjs").Tree} Tree
 * @typedef {import("./scan.mjs").RegistryEntry} RegistryEntry
 * @typedef {import("./scan.mjs").Parse} Parse
 * @typedef {import("./scan.mjs").SourceFile} SourceFile
 * @typedef {import("./scan.mjs").Command} Command
 * @typedef {import("./scan.mjs").Scan} Scan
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
 * Not a source: tests, declarations, test scaffolding, assets, locale JSON
 * (locale `.ts` files stay) and Markdown notes (`src/CLAUDE.md`).
 * @param {string} rel path relative to src
 */
function isSource(rel) {
  if (isTestFile(rel)) return false;
  if (rel.endsWith(".d.ts")) return false;
  if (rel.endsWith(".md")) return false;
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

/**
 * Comments removed, everything else (strings, templates, regex literals) kept
 * verbatim. Aware of regex literals (told from division by the previous
 * significant token) and of template literals with nested `${ … }`, so a quote
 * inside a regex or a `//` inside a regex or template never starts a string or
 * a comment.
 * @param {string} s
 */
function stripJsComments(s) {
  const REGEX_AFTER = "(,=:[!&|?{};+-*%<>~^";
  const REGEX_WORDS = new Set(["return", "typeof", "case", "in", "of", "delete", "void", "throw", "new", "else", "do", "yield", "await"]);
  const isIdent = (/** @type {string} */ ch) => /[A-Za-z0-9_$]/.test(ch);
  const parts = [];
  const n = s.length;
  /** brace depth at which each open `${` expects its closing `}` */
  const tplStack = [];
  let depth = 0;
  let prev = "";
  let word = "";
  let i = 0;

  /** Copy template text from `from` (after the backtick or a closing `}`) up to the closing backtick or a `${`; returns the next index. */
  const template = (/** @type {number} */ from) => {
    let j = from;
    while (j < n && s[j] !== "`") {
      if (s[j] === "\\") j += 2;
      else if (s[j] === "$" && s[j + 1] === "{") {
        parts.push(s.slice(from, j + 2));
        tplStack.push(depth);
        prev = "{";
        word = "";
        return j + 2;
      } else j++;
    }
    parts.push(s.slice(from, j + 1));
    prev = '"';
    word = "";
    return j + 1;
  };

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
    } else if (c === '"' || c === "'") {
      let j = i + 1;
      while (j < n && s[j] !== c && s[j] !== "\n") j += s[j] === "\\" ? 2 : 1;
      parts.push(s.slice(i, j + 1));
      i = j + 1;
      prev = '"';
      word = "";
    } else if (c === "`") {
      parts.push("`");
      i = template(i + 1);
    } else if (c === "/" && (prev === "" || REGEX_AFTER.includes(prev) || REGEX_WORDS.has(word))) {
      let j = i + 1;
      let inClass = false;
      while (j < n && s[j] !== "\n") {
        const ch = s[j];
        if (ch === "\\") j += 2;
        else if (ch === "[") { inClass = true; j++; }
        else if (ch === "]") { inClass = false; j++; }
        else if (ch === "/" && !inClass) break;
        else j++;
      }
      parts.push(s.slice(i, j + 1));
      i = j + 1;
      prev = "/";
      word = "";
    } else if (c === "}" && tplStack.length && tplStack[tplStack.length - 1] === depth) {
      tplStack.pop();
      parts.push("}");
      i = template(i + 1);
    } else {
      if (c === "{") depth++;
      else if (c === "}") depth--;
      parts.push(c);
      if (isIdent(c)) word = i > 0 && isIdent(s[i - 1]) ? word + c : c;
      else if (!/\s/.test(c)) word = "";
      if (!/\s/.test(c)) prev = c;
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
  spec = spec.replace(/\?.*$/, "");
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
    // TS source written with its emitted extension: `./x.js` is `x.ts`.
    ...(base.endsWith(".js") ? [`${base.slice(0, -3)}.ts`] : []),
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
  /** directory of a test file (`dir` or `dir/__tests__`) -> its basenames */
  const testsByDir = new Map();
  for (const f of frontRel) {
    if (!/\.test\.ts$/.test(f)) continue;
    const slash = f.lastIndexOf("/");
    const dir = slash === -1 ? "" : f.slice(0, slash);
    (testsByDir.get(dir) ?? testsByDir.set(dir, []).get(dir)).push(f.slice(slash + 1));
  }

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

  /** directory of a source -> the stems of its sources */
  const stemsByDir = new Map();
  for (const p of sourcePaths) {
    const slash = p.lastIndexOf("/");
    const d = slash === -1 ? "" : p.slice(0, slash);
    (stemsByDir.get(d) ?? stemsByDir.set(d, []).get(d)).push(p.slice(slash + 1).replace(/\.[^.]+$/, ""));
  }

  const sources = sourcePaths.map((path) => {
    const text = read(FRONT + path);
    const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    const stem = path.slice(path.lastIndexOf("/") + 1).replace(/\.[^.]+$/, "");
    const loc = text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
    const imp = importers.get(path);
    // Sibling sources whose name extends this stem (`backend-gitea` for `backend`): a test named
    // after one of them is that source's, not this one's.
    const longer = (stemsByDir.get(dir) ?? []).filter((s) => s.startsWith(`${stem}-`));
    return /** @type {SourceFile} */ ({
      path,
      kind: path.endsWith(".vue")
        ? "component"
        : path.startsWith("composables/") && path.endsWith(".ts")
          ? "composable"
          : "other",
      loc,
      test: [dir, dir ? `${dir}/__tests__` : "__tests__"].some((d) =>
        (testsByDir.get(d) ?? []).some(
          // `<stem>.test.ts`, `<stem>.<x>.test.ts` or `<stem>-<topic>.test.ts`; the delimiter
          // keeps `useStack` from matching `useStacksFlow.test.ts`.
          (b) =>
            b.endsWith(".test.ts") &&
            (b.startsWith(`${stem}.`) || b.startsWith(`${stem}-`)) &&
            !longer.some((s) => b.startsWith(`${s}.`) || b.startsWith(`${s}-`)),
        ),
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
      const module = f.slice(RUST.length);
      const first = declared.get(m[1]);
      if (first !== undefined && first !== module) {
        throw new Error(`Tauri command "${m[1]}" is declared in both ${first} and ${module}`);
      }
      declared.set(m[1], module);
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
        registry: entry?.route
          ? "route"
          : typeof entry?.desktopOnly === "string"
            ? entry.desktopOnly.startsWith("GAP:")
              ? "gap"
              : "desktopOnly"
            : null,
        callers: [...(literalFiles.get(name) ?? [])].sort(),
      };
    });
  const unregistered = [...declared.keys()].filter((n) => !registered.has(n)).sort();
  return { sources, commands, unregistered };
}
