/**
 * `buildMap` and `renderMarkdown` on a hand-built three-domain scan. Each case
 * states only what it needs; the resolution is built by hand, not by `resolve`.
 */
import { describe, it, expect } from "vitest";

import { buildMap, renderMarkdown } from "../render.mjs";
import type { Weights } from "../render.mjs";
import type { Declaration, Domain, Resolution } from "../resolve.mjs";
import type { Scan, SourceFile, Command } from "../scan.mjs";

const TESTS = { unit: "u", parity: "p", devWeb: "d", devWebCannot: "c", packagedOnly: "k" };

const source = (path: string, extra: Partial<SourceFile> = {}): SourceFile => ({
  path,
  kind: path.endsWith(".vue")
    ? "component"
    : path.startsWith("composables/")
      ? "composable"
      : "other",
  loc: 10,
  test: true,
  eager: [],
  lazy: [],
  ...extra,
});

const command = (
  name: string,
  registry: Command["registry"],
  module = "commands/ops.rs",
): Command => ({ name, module, registry, callers: [] });

const domain = (title: string): Domain => ({ title, files: [], tests: TESTS });

const declaration: Declaration = {
  DOMAINS: {
    repository: domain("Repository"),
    merge: domain("Merge"),
    shared: domain("Shared"),
  },
  FATES: {
    "components/MergeEditor.vue": { fate: "rehome", to: "session", reviewed: false, note: "n" },
    "components/ConflictBar.vue": { fate: "keep", reviewed: true },
  },
};

// `eager` lists the importers of a file, as `scan` stores it. Edges (importer -> imported):
// RepoView -> MergeEditor, RepoView -> solo, MergeEditor -> format, useMerge -> solo.
const sources: SourceFile[] = [
  source("components/MergeEditor.vue", { test: false, eager: ["components/RepoView.vue"] }),
  source("components/ConflictBar.vue"),
  source("composables/useMerge.ts"),
  source("components/RepoView.vue"),
  source("utils/format.ts", { eager: ["components/MergeEditor.vue"] }),
  source("utils/solo.ts", { eager: ["components/RepoView.vue", "composables/useMerge.ts"] }),
];

const commands: Command[] = [
  command("z_cmd", "route"),
  command("a_cmd", "gap"),
  command("m_cmd", "desktopOnly"),
  command("repo_cmd", null),
];

const resolved: Resolution = {
  fileDomain: new Map([
    ["components/MergeEditor.vue", "merge"],
    ["components/ConflictBar.vue", "merge"],
    ["composables/useMerge.ts", "merge"],
    ["components/RepoView.vue", "repository"],
    ["utils/format.ts", "shared"],
    ["utils/solo.ts", "shared"],
  ]),
  commandDomain: new Map([
    ["z_cmd", "merge"],
    ["a_cmd", "merge"],
    ["m_cmd", "merge"],
    ["repo_cmd", "repository"],
  ]),
  errors: [],
};

const scan = (srcs: SourceFile[] = sources): Scan => ({
  sources: srcs,
  commands,
  unregistered: ["ghost"],
});

const map = buildMap(scan(), resolved, declaration, { commit: "abc1234" });

describe("buildMap", () => {
  it("lists domains in the declared order, with their totals", () => {
    expect(Object.keys(map.domains)).toEqual(["repository", "merge", "shared"]);
    expect(map.generatedFrom).toBe("abc1234");
    expect(map.unregistered).toEqual(["ghost"]);
    expect(map.domains.merge.totals).toEqual({
      components: 2,
      composables: 1,
      others: 0,
      commands: 3,
      commandsWithoutRoute: 1,
      filesWithoutTest: 1,
      loc: 30,
    });
    expect(map.domains.shared.totals.others).toBe(2);
  });

  it("counts gap and null-registry commands as without route, not desktopOnly", () => {
    expect(map.domains.merge.totals.commandsWithoutRoute).toBe(1); // a_cmd (gap) only
    expect(map.domains.repository.totals.commandsWithoutRoute).toBe(1); // repo_cmd (null)
  });

  it("attaches fates to items and sorts items by path and commands by name", () => {
    expect(map.domains.merge.components.map((c) => c.path)).toEqual([
      "components/ConflictBar.vue",
      "components/MergeEditor.vue",
    ]);
    expect(map.domains.merge.components[1].fate?.fate).toBe("rehome");
    expect(map.domains.merge.commands.map((c) => c.name)).toEqual(["a_cmd", "m_cmd", "z_cmd"]);
    expect(map.domains.merge.tests).toEqual(TESTS);
    expect(map.domains.merge.title).toBe("Merge");
  });

  it("counts, per domain, the files importing another domain's files", () => {
    expect(map.domains.repository.importsFrom).toEqual({ merge: 1, shared: 1 });
    expect(map.domains.merge.importsFrom).toEqual({ shared: 2 });
    expect(map.domains.shared.importsFrom).toEqual({});
  });

  it("reports shared files used by fewer than two domains other than shell and shared", () => {
    // format.ts: imported by merge only. solo.ts: by repository and merge.
    expect(map.sharedRuleBreaks).toEqual(["utils/format.ts"]);
  });

  it("does not depend on the order of files, commands or declared domains", () => {
    const reversedDeclaration: Declaration = {
      ...declaration,
      DOMAINS: Object.fromEntries(Object.entries(declaration.DOMAINS).reverse()),
    };
    const reversed = buildMap(
      { ...scan([...sources].reverse()), commands: [...commands].reverse() },
      resolved,
      reversedDeclaration,
      { commit: "abc1234" },
    );
    expect(JSON.stringify(reversed)).toBe(JSON.stringify(map));
  });
});

describe("renderMarkdown", () => {
  const md = renderMarkdown(map, null);

  it("has a summary row per domain, with a dash where weight is missing", () => {
    expect(md).toContain("| merge | 2 | 1 | 3 | 1 | 1 | — |");
    expect(md).not.toContain("Bundle weight");
  });

  it("marks an unreviewed fate as proposed and a reviewed one without the suffix", () => {
    expect(md).toContain("rehome → session (proposed)");
    expect(md).toMatch(/ConflictBar\.vue.*\| keep \|/);
  });

  it("prints weights in the summary and a section when given", () => {
    const weights: Weights = {
      measuredAt: "abc1234",
      unit: "KB (raw, minified JS)",
      domains: { merge: { main: 12.5, lazy: 3 } },
      chunks: [{ file: "index.js", kb: 100, entry: true, domains: { merge: 12.5 } }],
      vendor: { vue: 80 },
    };
    const out = renderMarkdown(map, weights);
    expect(out).toContain("| merge | 2 | 1 | 3 | 1 | 1 | 12.5 + 3 KB |");
    expect(out).toContain("Bundle weight");
    expect(out).toContain("index.js");
    // The unit is stated once, in the sentence under the heading; column titles carry the short one.
    expect(out).toContain("| Domain | Main (KB) | Lazy (KB) |");
    expect(out).toContain("| Chunk | KB | Entry | Domains inside |");
    expect(out).toContain("| Package | KB |");
    expect(out.split("raw, minified JS").length - 1).toBe(1);
  });

  it("pluralises the counts line and writes None. for an empty test level", () => {
    expect(md).toContain("2 views, 1 composable, 0 other modules, 3 commands");
    const one = buildMap(
      scan(),
      resolved,
      {
        ...declaration,
        DOMAINS: {
          ...declaration.DOMAINS,
          shared: { ...declaration.DOMAINS.shared, tests: { ...TESTS, packagedOnly: "none", parity: "" } },
        },
      },
      { commit: "x" },
    );
    const out = renderMarkdown(one, null);
    expect(out).toContain("- Packaged app only: None.");
    expect(out).toContain("- Parity: None.");
    expect(out).toContain("1 command (1 without route)");
  });

  it("explains the shared rule report, with every kind of expected exception", () => {
    expect(md).toContain("loaded through one loader or read only by tests");
    expect(md).toContain("part of `BaseModal` or `useSafeHtml`");
    expect(md).toContain("registered globally, like the `v-tooltip` directive");
  });

  it("states in the header when a file counts as tested", () => {
    expect(md).toContain(
      "a file counts as tested when a test named after it sits in its directory or that directory's `__tests__`",
    );
  });

  it("counts an importer once when it imports the file both eagerly and lazily", () => {
    const dup = [
      source("utils/dup.ts", { eager: ["a.ts", "b.ts"], lazy: ["b.ts", "c.ts"] }),
    ];
    const resolvedDup: Resolution = { ...resolved, fileDomain: new Map([["utils/dup.ts", "shared"]]) };
    const out = renderMarkdown(
      buildMap({ sources: dup, commands: [], unregistered: [] }, resolvedDup, declaration, { commit: "x" }),
      null,
    );
    expect(out).toContain("| `utils/dup.ts` | 10 | 3 | yes |");
  });

  const weightsAt = (measuredAt: string): Weights => ({
    measuredAt,
    unit: "KB (raw, minified JS)",
    domains: { merge: { main: 1, lazy: 2 } },
    chunks: [],
    vendor: {},
  });

  it("explains the Weight column under the summary", () => {
    const out = renderMarkdown(map, weightsAt("abc1234"));
    expect(out).toContain("Weight: main chunk + lazy chunks, in KB, measured at commit `abc1234`");
  });

  it("warns when the weights were measured at another commit than the map", () => {
    const stale = renderMarkdown(map, weightsAt("def5678"));
    expect(stale).toContain(
      "Weights were measured at `def5678`; the map was generated from `abc1234` — a file re-filed since then still counts under its old domain.",
    );
    const same = renderMarkdown(map, weightsAt("abc1234"));
    expect(same).not.toContain("Weights were measured at");
    expect(md).not.toContain("Weights were measured at");
  });

  it("orders the weight section: domains, then other lines, chunks by size then name", () => {
    const weights: Weights = {
      measuredAt: "x",
      unit: "KB",
      domains: {
        vendor: { main: 1, lazy: 1 },
        shared: { main: 2, lazy: 2 },
        core: { main: 3, lazy: 3 },
        merge: { main: 4, lazy: 4 },
        advent: { main: 5, lazy: 5 },
        repository: { main: 6, lazy: 6 },
        other: { main: 7, lazy: 7 },
      },
      chunks: [
        { file: "b.js", kb: 10, entry: false, domains: {} },
        { file: "a.js", kb: 10, entry: false, domains: {} },
        { file: "big.js", kb: 50, entry: true, domains: {} },
      ],
      vendor: {},
    };
    const out = renderMarkdown(map, weights);
    const section = out.slice(out.indexOf("## Bundle weight"));
    const at = (needle: string) => section.indexOf(needle);
    const order = ["| repository |", "| merge |", "| shared |", "| core |", "| advent |", "| vendor |", "| other |"];
    expect(order.map(at)).toEqual([...order.map(at)].sort((a, b) => a - b));
    expect(order.every((o) => at(o) > 0)).toBe(true);
    expect([at("`big.js`"), at("`a.js`"), at("`b.js`")]).toEqual(
      [at("`big.js`"), at("`a.js`"), at("`b.js`")].sort((a, b) => a - b),
    );
    expect(at("`b.js`")).toBeGreaterThan(0);
  });

  it("is deterministic", () => {
    expect(renderMarkdown(map, null)).toBe(md);
  });
});
