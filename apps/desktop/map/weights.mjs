/**
 * Folds per-module rendered sizes (recorded by `bundleStatsPlugin.mjs`) into
 * a weight per domain. Pure: no `fs`; the CLI reads the files and passes them in.
 *
 * Each module's share of its chunk is `renderedLength / sum(renderedLength of
 * the chunk) x emitted bytes of the chunk`, so the figures of a chunk add up to
 * the size of the emitted file. Per-domain figures are estimates (a module's
 * rendered length is measured before the final minification pass).
 */
import { DOMAIN_IDS } from "./resolve.mjs";

const UNIT = "KB (raw, minified JS)";
const LINE_ORDER = [...DOMAIN_IDS, "core", "advent", "vendor", "other"];

/** One decimal, so small lines do not vanish into integer rounding. */
const r1 = (n) => Math.round(n * 10) / 10;

const norm = (p) => p.replace(/\\/g, "/").replace(/\/+$/, "");

/** `node_modules/.pnpm/x/node_modules/@s/pkg/...` -> `@s/pkg` (last node_modules segment wins). */
function packageOf(path) {
  const marker = "/node_modules/";
  const at = path.lastIndexOf(marker);
  const rest = path.slice(at + marker.length).split("/");
  return rest[0].startsWith("@") && rest.length > 1 ? `${rest[0]}/${rest[1]}` : rest[0];
}

/**
 * @param {string} id a Rollup module id
 * @param {Map<string,string>} fileDomain
 * @param {{ desktopSrc: string; core: string; advent: string }} roots
 * @returns {{ line: string; pkg?: string }}
 */
function classify(id, fileDomain, roots) {
  if (id.startsWith("\0")) return { line: "other" };
  const path = id.replace(/\\/g, "/").replace(/[?#].*$/, "");
  if (path.includes("/node_modules/")) return { line: "vendor", pkg: packageOf(path) };
  const under = (root) => path.startsWith(norm(root) + "/");
  if (under(roots.core)) return { line: "core" };
  if (under(roots.advent)) return { line: "advent" };
  if (under(roots.desktopSrc)) {
    const rel = path.slice(norm(roots.desktopSrc).length + 1);
    return { line: fileDomain.get(rel) ?? "other" };
  }
  return { line: "other" };
}

/**
 * @param {Array<{ file: string; isEntry: boolean; modules: Record<string, number> }>} chunks
 * @param {Record<string, number>} emittedBytes emitted size in bytes, by chunk file
 * @param {Map<string,string>} fileDomain path relative to `src` -> domain id
 * @param {{ desktopSrc: string; core: string; advent: string }} roots
 * @param {{ commit: string }} meta
 * @returns {import("./render.mjs").Weights}
 */
export function foldWeights(chunks, emittedBytes, fileDomain, roots, meta) {
  const domains = {};
  const vendor = {};
  const outChunks = [];

  for (const chunk of chunks) {
    const bytes = emittedBytes[chunk.file] ?? 0;
    const total = Object.values(chunk.modules).reduce((a, b) => a + b, 0);
    const perLine = {};
    if (total > 0) {
      for (const [id, len] of Object.entries(chunk.modules)) {
        if (len <= 0) continue;
        const kb = (len / total) * (bytes / 1024);
        const { line, pkg } = classify(id, fileDomain, roots);
        perLine[line] = (perLine[line] ?? 0) + kb;
        if (pkg) vendor[pkg] = (vendor[pkg] ?? 0) + kb;
      }
    }
    const slot = chunk.isEntry ? "main" : "lazy";
    for (const [line, kb] of Object.entries(perLine)) {
      domains[line] ??= { main: 0, lazy: 0 };
      domains[line][slot] += kb;
    }
    outChunks.push({
      file: chunk.file,
      kb: Math.round(bytes / 1024),
      entry: !!chunk.isEntry,
      domains: ordered(perLine, (kb) => r1(kb)),
    });
  }

  return {
    measuredAt: meta.commit,
    unit: UNIT,
    domains: ordered(domains, (w) => ({ main: r1(w.main), lazy: r1(w.lazy) })),
    // Size then name, so two snapshots diff cleanly whatever order Rollup emitted the chunks in.
    chunks: outChunks.sort((a, b) => b.kb - a.kb || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)),
    vendor: Object.fromEntries(
      Object.entries(vendor)
        .map(([k, v]) => [k, r1(v)])
        .filter(([, v]) => v > 0)
        .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)),
    ),
  };
}

/**
 * Emitted `.js` files that have no entry in the stats: their weight cannot be
 * attributed to a domain.
 * @param {Array<{ file: string }>} chunks
 * @param {string[]} emittedFiles emitted files, as paths relative to `dist` (`assets/x.js`)
 * @returns {string[]} sorted
 */
export function orphanChunks(chunks, emittedFiles) {
  const known = new Set(chunks.map((c) => c.file));
  return emittedFiles.filter((f) => f.endsWith(".js") && !known.has(f)).sort();
}

/** Keys in domain order, then core, advent, vendor, other, then anything else by name. */
function ordered(obj, map) {
  const rank = (k) => {
    const i = LINE_ORDER.indexOf(k);
    return i === -1 ? LINE_ORDER.length : i;
  };
  return Object.fromEntries(
    Object.keys(obj)
      .sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
      .map((k) => [k, map(obj[k])]),
  );
}
