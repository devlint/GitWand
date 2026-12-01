/**
 * The app map: `buildMap` groups a scan by domain, `renderMarkdown` prints it.
 * Pure: no `fs`, no `child_process`. `scripts/app-map.mjs` does the disk and git.
 *
 * Types: see `render.d.mts`.
 */
import { DOMAIN_IDS } from "./resolve.mjs";

/** Domains whose imports do not count towards the `shared` rule. */
const NOT_COUNTED_FOR_SHARED = new Set(["shell", "shared"]);

const byPath = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
const byName = (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/**
 * @param {import("./scan.mjs").Scan} scan
 * @param {import("./resolve.mjs").Resolution} resolved
 * @param {import("./resolve.mjs").Declaration} declaration
 * @param {{ commit: string }} meta
 * @returns {import("./render.mjs").AppMap}
 */
export function buildMap(scan, resolved, declaration, meta) {
  const { fileDomain, commandDomain } = resolved;
  const ids = DOMAIN_IDS.filter((id) => declaration.DOMAINS[id]);

  /** @type {Record<string, any>} */
  const domains = {};
  for (const id of ids) {
    const d = declaration.DOMAINS[id];
    domains[id] = {
      title: d.title,
      tests: d.tests,
      components: [],
      composables: [],
      others: [],
      commands: [],
      totals: {
        components: 0,
        composables: 0,
        others: 0,
        commands: 0,
        commandsWithoutRoute: 0,
        filesWithoutTest: 0,
        loc: 0,
      },
      importsFrom: {},
    };
  }

  for (const file of [...scan.sources].sort(byPath)) {
    const id = fileDomain.get(file.path);
    if (!id || !domains[id]) continue;
    const item = declaration.FATES[file.path]
      ? { ...file, fate: declaration.FATES[file.path] }
      : { ...file };
    const dm = domains[id];
    const list = file.kind === "component" ? "components" : file.kind === "composable" ? "composables" : "others";
    dm[list].push(item);
    dm.totals[list] += 1;
    dm.totals.loc += file.loc;
    if (file.kind !== "other" && !file.test) dm.totals.filesWithoutTest += 1;
  }

  for (const cmd of [...scan.commands].sort(byName)) {
    const id = commandDomain.get(cmd.name);
    if (!id || !domains[id]) continue;
    domains[id].commands.push(cmd);
    domains[id].totals.commands += 1;
    if (cmd.registry === "gap" || cmd.registry === null) domains[id].totals.commandsWithoutRoute += 1;
  }

  // `eager` / `lazy` on a file list its importers. For each edge importer -> imported,
  // the importer's domain "imports from" the imported file's domain; a domain counts
  // each of its files once per domain it imports from.
  /** @type {Record<string, Map<string, Set<string>>>} */
  const edges = {};
  /** @type {Map<string, Set<string>>} */
  const importerDomains = new Map();
  for (const file of scan.sources) {
    const to = fileDomain.get(file.path);
    if (!to) continue;
    const seen = new Set();
    for (const importer of [...file.eager, ...file.lazy]) {
      if (seen.has(importer)) continue;
      seen.add(importer);
      const from = fileDomain.get(importer);
      if (!from) continue;
      if (!importerDomains.has(file.path)) importerDomains.set(file.path, new Set());
      importerDomains.get(file.path).add(from);
      if (from === to) continue;
      edges[from] ??= new Map();
      if (!edges[from].has(to)) edges[from].set(to, new Set());
      edges[from].get(to).add(importer);
    }
  }
  for (const id of ids) {
    for (const other of ids) {
      const n = edges[id]?.get(other)?.size ?? 0;
      if (n > 0) domains[id].importsFrom[other] = n;
    }
  }

  const sharedRuleBreaks = [...scan.sources]
    .sort(byPath)
    .filter((f) => fileDomain.get(f.path) === "shared")
    .filter((f) => {
      const users = [...(importerDomains.get(f.path) ?? [])].filter(
        (d) => !NOT_COUNTED_FOR_SHARED.has(d),
      );
      return users.length < 2;
    })
    .map((f) => f.path);

  return {
    generatedFrom: meta.commit,
    domains,
    unregistered: [...scan.unregistered].sort(),
    sharedRuleBreaks,
  };
}

// ---------------------------------------------------------------------------
// Markdown
// ---------------------------------------------------------------------------

const cell = (v) => String(v).replace(/\|/g, "\\|").replace(/\s*\n\s*/g, " ");
const row = (cells) => `| ${cells.map(cell).join(" | ")} |`;
const table = (head, rows) => [row(head), row(head.map(() => "---")), ...rows.map(row)];
const count = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const level = (text) => (/^\s*(none\.?)?\s*$/i.test(text) ? "None." : text);
const num = (n) => String(Number(n.toFixed(1)));

const REGISTRY_LABEL = {
  route: "route",
  gap: "GAP (no route)",
  desktopOnly: "desktop only",
};

function fateLabel(f) {
  if (!f) return "—";
  let label;
  if (f.fate === "rehome") label = `rehome → ${f.to}`;
  else if (f.fate === "replace") label = `replace → ${f.by}`;
  else label = f.fate;
  if (!f.reviewed) label += " (proposed)";
  return label;
}

const LINE_ORDER = [...DOMAIN_IDS, "core", "advent", "vendor", "other"];
/** Weight lines: domains in DOMAIN_IDS order, then core, advent, vendor, other, then anything else by name. */
function orderedLines(obj) {
  const rank = (k) => {
    const i = LINE_ORDER.indexOf(k);
    return i === -1 ? LINE_ORDER.length : i;
  };
  return Object.entries(obj).sort(([a], [b]) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
}

/** A file that imports another both eagerly and lazily is still one importer. */
const importers = (f) => new Set([...f.eager, ...f.lazy]).size;
const yesNo = (b) => (b ? "yes" : "—");

/** "KB (raw, minified JS)" -> "KB": column titles carry the short unit, the full one is stated once. */
const shortUnit = (unit) => unit.replace(/\s*\(.*$/, "");

/**
 * @param {import("./render.mjs").AppMap} map
 * @param {import("./render.mjs").Weights | null} weights
 * @returns {string}
 */
export function renderMarkdown(map, weights) {
  const ids = Object.keys(map.domains);
  const out = [];

  out.push("# GitWand — app map, by domain");
  out.push("");
  out.push(
    `_Generated from commit \`${map.generatedFrom}\` by \`pnpm app-map\` (string and import matching, no build). It counts, locates and groups; fates are proposals until marked reviewed. Known limits: a command is "called" when its name appears as a string literal in non-test frontend code; importers are found by import path; a file counts as tested when a test named after it sits in its directory or that directory's \`__tests__\`; bundle weight is not measured here (it needs a build with stats) and, when present, is a separate snapshot. Regenerate with \`cd apps/desktop && pnpm app-map\`; the declaration is \`apps/desktop/map/domains.mjs\`._`,
  );
  out.push("");

  out.push("## Summary");
  out.push("");
  out.push(
    ...table(
      [
        "Domain",
        "Views",
        "Composables",
        "Commands",
        "Commands without route",
        "Files without test",
        "Weight",
      ],
      ids.map((id) => {
        const t = map.domains[id].totals;
        const w = weights?.domains[id];
        return [
          id,
          t.components,
          t.composables,
          t.commands,
          t.commandsWithoutRoute,
          t.filesWithoutTest,
          w ? `${num(w.main)} + ${num(w.lazy)} ${shortUnit(weights.unit)}` : "—",
        ];
      }),
    ),
  );
  out.push("");
  out.push(
    "_Commands without route: no dev-server route yet (`GAP`) or absent from the registry; desktop-only commands are not counted. Files without test: views and composables with no test file._",
  );
  out.push("");
  if (weights) {
    out.push(
      `_Weight: main chunk + lazy chunks, in ${shortUnit(weights.unit)}, measured at commit \`${weights.measuredAt}\`._`,
    );
    out.push("");
    if (weights.measuredAt !== map.generatedFrom) {
      out.push(
        `_Weights were measured at \`${weights.measuredAt}\`; the map was generated from \`${map.generatedFrom}\` — a file re-filed since then still counts under its old domain._`,
      );
      out.push("");
    }
  }

  for (const id of ids) {
    const d = map.domains[id];
    const t = d.totals;
    out.push(`## ${d.title} (\`${id}\`)`);
    out.push("");
    out.push(
      `${count(t.components, "view")}, ${count(t.composables, "composable")}, ${count(t.others, "other module")}, ${count(t.commands, "command")} (${t.commandsWithoutRoute} without route), ${count(t.loc, "line")}.`,
    );
    out.push("");
    out.push("**Tests**");
    out.push("");
    out.push(`- Unit: ${level(d.tests.unit)}`);
    out.push(`- Parity: ${level(d.tests.parity)}`);
    out.push(`- \`dev:web\` proves: ${level(d.tests.devWeb)}`);
    out.push(`- \`dev:web\` cannot prove: ${level(d.tests.devWebCannot)}`);
    out.push(`- Packaged app only: ${level(d.tests.packagedOnly)}`);
    out.push("");

    if (d.components.length) {
      out.push("### Views");
      out.push("");
      out.push(
        ...table(
          ["View", "Lines", "Importers", "Test", "v4 fate", "Note"],
          d.components.map((f) => [
            `\`${f.path}\``,
            f.loc,
            importers(f),
            yesNo(f.test),
            fateLabel(f.fate),
            f.fate?.note ?? "",
          ]),
        ),
      );
      out.push("");
    }
    if (d.composables.length) {
      out.push("### Composables");
      out.push("");
      out.push(
        ...table(
          ["Composable", "Lines", "Importers", "Test"],
          d.composables.map((f) => [`\`${f.path}\``, f.loc, importers(f), yesNo(f.test)]),
        ),
      );
      out.push("");
    }
    if (d.others.length) {
      out.push("### Other modules");
      out.push("");
      out.push(
        ...table(
          ["Module", "Lines", "Importers", "Test"],
          d.others.map((f) => [`\`${f.path}\``, f.loc, importers(f), yesNo(f.test)]),
        ),
      );
      out.push("");
    }
    if (d.commands.length) {
      out.push("### Commands");
      out.push("");
      out.push(
        ...table(
          ["Command", "Module", "dev:web", "Frontend callers"],
          d.commands.map((c) => [
            `\`${c.name}\``,
            `\`${c.module}\``,
            REGISTRY_LABEL[c.registry] ?? "not in registry",
            c.callers.length,
          ]),
        ),
      );
      out.push("");
    }
  }

  out.push("## Cross-domain imports");
  out.push("");
  out.push(
    "_Per domain, how many of its files import at least one file of another domain, by domain imported from. The input for a future lint rule._",
  );
  out.push("");
  out.push(
    ...table(
      ["Domain", "Imports from"],
      ids.map((id) => {
        const entries = Object.entries(map.domains[id].importsFrom);
        return [id, entries.length ? entries.map(([k, n]) => `${k} ${n}`).join(", ") : "—"];
      }),
    ),
  );
  out.push("");

  out.push("## Unregistered `#[tauri::command]` functions");
  out.push("");
  if (map.unregistered.length) {
    out.push("_Declared with `#[tauri::command]` but not in `generate_handler!`._");
    out.push("");
    for (const n of map.unregistered) out.push(`- \`${n}\``);
  } else {
    out.push("None.");
  }
  out.push("");

  out.push("## `shared` files that break the rule");
  out.push("");
  out.push(
    "_A file belongs in `shared` only when at least two domains other than `shell` import it. This list is a report, not a failure. Expected here: files loaded through one loader or read only by tests (the locale dictionaries, the command registry), files that are part of `BaseModal` or `useSafeHtml`, and files registered globally, like the `v-tooltip` directive; each carries its reason as a comment in `map/domains.mjs`._",
  );
  out.push("");
  if (map.sharedRuleBreaks.length) {
    for (const p of map.sharedRuleBreaks) out.push(`- \`${p}\``);
  } else {
    out.push("None.");
  }
  out.push("");

  if (weights) {
    out.push("## Bundle weight");
    out.push("");
    out.push(
      `_Measured at \`${weights.measuredAt}\`. Sizes are in ${weights.unit}, as emitted by the build. Per-domain figures are estimates: each module's share is scaled to the emitted size of its chunk._`,
    );
    out.push("");
    out.push(
      ...table(
        ["Domain", `Main (${shortUnit(weights.unit)})`, `Lazy (${shortUnit(weights.unit)})`],
        orderedLines(weights.domains).map(([id, w]) => [id, num(w.main), num(w.lazy)]),
      ),
    );
    out.push("");
    out.push("### Chunks");
    out.push("");
    out.push(
      ...table(
        ["Chunk", shortUnit(weights.unit), "Entry", "Domains inside"],
        [...weights.chunks]
          .sort((a, b) => b.kb - a.kb || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
          .map((c) => [
            `\`${c.file}\``,
            num(c.kb),
            yesNo(c.entry),
            orderedLines(c.domains)
              .map(([k, v]) => `${k} ${num(v)}`)
              .join(", "),
          ]),
      ),
    );
    out.push("");
    const vendor = Object.entries(weights.vendor);
    if (vendor.length) {
      out.push("### Vendor");
      out.push("");
      out.push(...table(["Package", shortUnit(weights.unit)], vendor.map(([k, v]) => [`\`${k}\``, num(v)])));
      out.push("");
    }
  }

  return out.join("\n");
}
