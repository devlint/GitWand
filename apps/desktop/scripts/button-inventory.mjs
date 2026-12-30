/**
 * What styles the buttons of the app: the figures of
 * `docs/superpowers/specs/2026-12-22-v4-button-system-design.md`, recounted.
 *
 *   cd apps/desktop && node scripts/button-inventory.mjs            # the tables
 *   cd apps/desktop && node scripts/button-inventory.mjs --json     # the guard's facts
 *
 * `src/__tests__/buttonSystem.test.ts` compares those facts with
 * `buttonSystem.allow.json`. Classes are recognised by name: a button drawn by
 * `.foo__action` is not seen.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parse } from "vue/compiler-sfc";

/** Where the shared classes are defined: rules on them belong here. */
export const HOMES = ["assets/main.css", "workspace/workspaceTheme.css", "components/BaseModal.vue"];

const CLASS = /\.(-?[A-Za-z_][\w-]*)/g;
const LOCAL = /(^|[-_])(btn|button)(-(sm|xs|inline|compact|secondary|remove|delete|primary|danger|ghost))?$/;
const isShared = (name) => /^(btn|ws-btn|bm-btn)(--|$)/.test(name);

/** `x__btn--active` → `x__btn` when that names a button of the file's own, else null. */
export function localButtonClass(name) {
  const base = name.split("--")[0];
  return !isShared(name) && LOCAL.test(base) ? base : null;
}

/** A selector list split at its top-level commas. */
function splitList(list) {
  const out = [""];
  let depth = 0;
  for (const c of list) {
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    if (c === "," && depth === 0) out.push("");
    else out[out.length - 1] += c;
  }
  return out.map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
}

/** Every rule of a stylesheet, those inside at-rules and nested ones included. */
export function rulesOf(css) {
  const out = [];
  const walk = (s) => {
    for (let i = 0; ; ) {
      const open = s.indexOf("{", i);
      if (open < 0) return;
      const head = s.slice(i, open).split(";").pop().trim();
      let depth = 1;
      let end = open + 1;
      for (; end < s.length && depth; end++) depth += s[end] === "{" ? 1 : s[end] === "}" ? -1 : 0;
      const body = s.slice(open + 1, end - 1);
      if (!head.startsWith("@")) out.push({ selectors: splitList(head), body });
      if (body.includes("{")) walk(body);
      i = end;
    }
  };
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ""));
  return out;
}

const isPill = (body) =>
  [...body.matchAll(/border-radius\s*:([^;}]*)/g)].some(
    ([, v]) => v.includes("--radius-pill") || [...v.matchAll(/(\d+)px/g)].some(([, px]) => Number(px) >= 99),
  );

/** What the guard compares, for one stylesheet of `file`. */
export function buttonFacts(file, css) {
  const classes = new Set();
  const restyles = new Set();
  const prefixed = new Set();
  const pills = new Set();
  for (const { selectors, body } of rulesOf(css)) {
    for (const selector of selectors) {
      const names = [...selector.matchAll(CLASS)].map((m) => m[1]);
      const local = names.map(localButtonClass).filter(Boolean);
      for (const name of local) classes.add(name);
      if (names.some(isShared) && !HOMES.includes(file)) restyles.add(selector);
      if (/.\.bm-btn(--|(?![\w-]))/.test(selector.replace(/:not\([^)]*\)/g, ""))) prefixed.add(selector);
      if ((local.length || names.some(isShared)) && isPill(body)) pills.add(selector);
    }
  }
  const sorted = (set) => [...set].sort();
  return { classes: sorted(classes), restyles: sorted(restyles), prefixed: sorted(prefixed), pills: sorted(pills) };
}

/** The `.vue` and `.css` files under `src`, tests excluded, with their CSS. */
export function readSources(src) {
  return readdirSync(src, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && /\.(vue|css)$/.test(e.name))
    .map((e) => relative(src, join(e.parentPath, e.name)).replaceAll("\\", "/"))
    .filter((file) => !file.includes("__tests__/"))
    .sort()
    .map((file) => {
      const text = readFileSync(join(src, file), "utf8");
      if (file.endsWith(".css")) return { file, text, css: text, template: null };
      const { descriptor } = parse(text, { sourceMap: false });
      return { file, text, css: descriptor.styles.map((s) => s.content).join("\n"), template: descriptor.template?.ast ?? null };
    });
}

/** `{ classes, restyles, prefixed, pills }`, each `{ file: [names] }` without the empty files. */
export function inventory(sources) {
  const out = { classes: {}, restyles: {}, prefixed: {}, pills: {} };
  for (const { file, css } of sources) {
    const facts = buttonFacts(file, css);
    for (const key of Object.keys(out)) if (facts[key].length) out[key][file] = facts[key];
  }
  return out;
}

/** The class tokens of each `<button>` of a template, `:class` strings and keys included. */
export function buttonsOf(ast) {
  const out = [];
  const walk = (node) => {
    if (node.tag === "button") {
      const tokens = [];
      for (const p of node.props) {
        if (p.name === "class") tokens.push(...(p.value?.content ?? "").split(/\s+/));
        else if (p.name === "bind" && p.arg?.content === "class") tokens.push(...(p.exp?.content ?? "").split(/[^\w-]+/));
      }
      out.push(tokens.filter(Boolean));
    }
    for (const child of node.children ?? []) walk(child);
  };
  if (ast) walk(ast);
  return out;
}

/** Files under `src` reachable from `workspace/`, by static and dynamic imports. */
function mounted(src) {
  const seen = new Set();
  const queue = readdirSync(join(src, "workspace"), { recursive: true })
    .filter((f) => /\.(vue|ts)$/.test(f) && !f.includes("__tests__"))
    .map((f) => join(src, "workspace", f));
  while (queue.length) {
    const path = queue.pop();
    if (seen.has(path)) continue;
    seen.add(path);
    for (const [, spec] of readFileSync(path, "utf8").matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+)["']/g)) {
      const at = resolve(dirname(path), spec);
      const found = [at, `${at}.ts`, join(at, "index.ts")].find((p) => /\.(vue|ts)$/.test(p) && existsSync(p));
      if (found) queue.push(found);
    }
  }
  return new Set([...seen].map((p) => relative(src, p).replaceAll("\\", "/")));
}

function report(src, FATES) {
  const sources = readSources(src);
  const inv = inventory(sources);
  const inWorkspace = mounted(src);
  const placeOf = (file) =>
    file.startsWith("workspace/") ? "workspace" : file.endsWith(".css") ? "css" : (FATES[file]?.fate ?? "undeclared");

  const buttons = {};
  let files = 0;
  for (const { file, template } of sources) {
    const list = buttonsOf(template);
    if (list.length) files++;
    for (const tokens of list) {
      const how = tokens.includes("btn")
        ? "btn"
        : tokens.includes("bm-btn")
          ? "bmBtn"
          : tokens.some(localButtonClass)
            ? "local"
            : tokens.length
              ? "other"
              : "none";
      const row = (buttons[placeOf(file)] ??= { buttons: 0, btn: 0, wsBtn: 0, bmBtn: 0, local: 0, other: 0, none: 0 });
      row.buttons++;
      row[how]++;
      if (tokens.some((t) => t.startsWith("ws-btn--"))) row.wsBtn++;
    }
  }
  const classes = {};
  for (const [file, names] of Object.entries(inv.classes)) {
    const shown = !file.startsWith("workspace/") && inWorkspace.has(file) ? ", mounted by the workspace" : "";
    const row = (classes[placeOf(file) + shown] ??= { files: 0, classes: 0 });
    row.files++;
    row.classes += names.length;
  }
  const count = (map) => Object.values(map).flat().length;
  console.log(`<button>: ${Object.values(buttons).reduce((n, r) => n + r.buttons, 0)} in ${files} files`);
  console.table(buttons);
  console.log(`Local button classes: ${count(inv.classes)} in ${Object.keys(inv.classes).length} files`);
  console.table(classes);
  console.log(`Rules on the shared classes elsewhere: ${count(inv.restyles)}; pills: ${count(inv.pills)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const here = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const root = resolve(args.find((a) => !a.startsWith("--")) ?? here);
  if (args.includes("--json")) console.log(JSON.stringify(inventory(readSources(join(root, "src"))), null, 2));
  else report(join(root, "src"), (await import(pathToFileURL(join(root, "map/domains.mjs")).href)).FATES);
}
