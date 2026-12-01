/**
 * `resolve` on hand-built scans and declarations: each case states only what it
 * needs, and every error is asserted with its exact message.
 */
import { describe, it, expect } from "vitest";

import { resolve, DOMAIN_IDS, REHOME_TARGETS } from "../resolve.mjs";
import type { Declaration, Domain, Fate } from "../resolve.mjs";
import type { Scan, SourceFile, Command } from "../scan.mjs";

const TESTS = { unit: "", parity: "", devWeb: "", devWebCannot: "", packagedOnly: "" };

const source = (path: string, extra: Partial<SourceFile> = {}): SourceFile => ({
  path,
  kind: path.endsWith(".vue") ? "component" : "other",
  loc: 1,
  test: false,
  eager: [],
  lazy: [],
  ...extra,
});

const command = (name: string, module = "commands/ops.rs"): Command => ({
  name,
  module,
  registry: null,
  callers: [],
});

const scanOf = (sources: SourceFile[] = [], commands: Command[] = []): Scan => ({
  sources,
  commands,
  unregistered: [],
});

const domain = (extra: Partial<Domain> = {}): Domain => ({
  title: "t",
  files: [],
  tests: TESTS,
  ...extra,
});

/** A declaration with all eleven domains present, `over` replacing some. */
function declare(
  over: Record<string, Partial<Domain>> = {},
  fates: Record<string, Fate> = {},
): Declaration {
  const DOMAINS: Record<string, Domain> = {};
  for (const id of DOMAIN_IDS) DOMAINS[id] = domain(over[id]);
  for (const id of Object.keys(over)) if (!(id in DOMAINS)) DOMAINS[id] = domain(over[id]);
  return { DOMAINS, FATES: fates };
}

const keep: Fate = { fate: "keep", reviewed: true };
const ADD = "add it to apps/desktop/map/domains.mjs";

describe("resolve: constants", () => {
  it("exposes the eleven domain ids and the eight rehome targets", () => {
    expect(DOMAIN_IDS).toEqual([
      "repository", "history", "diff", "merge", "forges", "ai",
      "worktrees", "terminal", "settings", "shell", "shared",
    ]);
    expect(REHOME_TARGETS).toEqual([
      "sidebar", "session", "files", "integration", "integrate", "instrument", "palette", "settings",
    ]);
  });
});

describe("resolve: files", () => {
  it("assigns files by exact entry and by glob", () => {
    const r = resolve(
      declare({ diff: { files: ["components/A.vue", "composables/useD*.ts"] } }),
      scanOf([source("components/A.vue"), source("composables/useDiff.ts"), source("composables/x/useDeep.ts")]),
    );
    expect(r.fileDomain.get("components/A.vue")).toBe("diff");
    expect(r.fileDomain.get("composables/useDiff.ts")).toBe("diff");
    expect(r.fileDomain.has("composables/x/useDeep.ts")).toBe(false);
  });

  it("lets * match any run of characters except /", () => {
    const r = resolve(
      declare({ diff: { files: ["components/*.vue"] } }),
      scanOf([source("components/A.vue"), source("components/sub/B.vue")]),
    );
    expect(r.fileDomain.get("components/A.vue")).toBe("diff");
    expect(r.fileDomain.has("components/sub/B.vue")).toBe(false);
  });

  it("treats other characters literally", () => {
    const r = resolve(
      declare({ diff: { files: ["components/A.vue"] } }),
      scanOf([source("components/A.vue"), source("components/AxVue")]),
    );
    expect(r.fileDomain.has("components/AxVue")).toBe(false);
  });

  it("reports a file in no domain", () => {
    const r = resolve(declare(), scanOf([source("components/X.vue")], []));
    expect(r.errors).toContain(`components/X.vue has no domain — ${ADD}`);
  });

  it("reports a file matched by two domains", () => {
    const r = resolve(
      declare({ merge: { files: ["components/X.vue"] }, diff: { files: ["components/*.vue"] } }),
      scanOf([source("components/X.vue")]),
    );
    expect(r.errors).toContain("components/X.vue is in two domains: diff, merge");
    expect(r.fileDomain.has("components/X.vue")).toBe(false);
  });

  it("does not flag an exact entry and a glob of the same domain on one file", () => {
    const r = resolve(
      declare({ diff: { files: ["components/X.vue", "components/*.vue"] } }, { "components/X.vue": keep }),
      scanOf([source("components/X.vue")]),
    );
    expect(r.errors).toEqual([]);
    expect(r.fileDomain.get("components/X.vue")).toBe("diff");
  });

  it("reports a files entry matching nothing", () => {
    const r = resolve(declare({ merge: { files: ["components/Gone.vue"] } }), scanOf());
    expect(r.errors).toContain('merge.files: "components/Gone.vue" matches no file');
  });

  it("reports a glob matching nothing", () => {
    const r = resolve(declare({ merge: { files: ["gone/*.ts"] } }), scanOf([source("a.ts")]));
    expect(r.errors).toContain('merge.files: "gone/*.ts" matches no file');
  });

  it("files a source that has a test (test: true means it has one)", () => {
    const r = resolve(
      declare({ diff: { files: ["composables/useX.ts"] } }),
      scanOf([source("composables/useX.ts", { test: true })]),
    );
    expect(r.errors).toEqual([]);
    expect(r.fileDomain.get("composables/useX.ts")).toBe("diff");
  });

  it("never requires a test file: the scan does not list them, so a glob on them matches no file", () => {
    const r = resolve(
      declare({ diff: { files: ["composables/*.test.ts"] } }),
      scanOf([source("composables/useX.ts", { test: true })]),
    );
    expect(r.errors).toEqual([
      "composables/useX.ts has no domain — " + ADD,
      'diff.files: "composables/*.test.ts" matches no file',
    ].sort());
  });

  it("escapes regex characters such as [ in a file name", () => {
    const r = resolve(
      declare({ diff: { files: ["components/[id].vue"] } }, { "components/[id].vue": keep, "components/i.vue": keep }),
      scanOf([source("components/[id].vue"), source("components/i.vue")]),
    );
    expect(r.fileDomain.get("components/[id].vue")).toBe("diff");
    expect(r.fileDomain.has("components/i.vue")).toBe(false);
  });
});

describe("resolve: malformed declaration", () => {
  it("reports files that is not an array", () => {
    const d = declare();
    (d.DOMAINS.diff as unknown as { files: unknown }).files = "components/*.vue";
    expect(resolve(d, scanOf()).errors).toEqual(['diff: "files" must be an array']);
  });

  it("reports tests that is missing a key", () => {
    const d = declare();
    (d.DOMAINS.diff as unknown as { tests: unknown }).tests = { unit: "a" };
    expect(resolve(d, scanOf()).errors).toEqual([
      'diff: "tests" needs unit, parity, devWeb, devWebCannot, packagedOnly',
    ]);
    delete (d.DOMAINS.diff as unknown as { tests?: unknown }).tests;
    expect(resolve(d, scanOf()).errors).toEqual([
      'diff: "tests" needs unit, parity, devWeb, devWebCannot, packagedOnly',
    ]);
  });

  it("reports a fate that is not an object", () => {
    const d = declare({ diff: { files: ["components/X.vue"] } }, { "components/X.vue": "keep" as unknown as Fate });
    expect(resolve(d, scanOf([source("components/X.vue")])).errors).toEqual([
      'FATES: "components/X.vue" must be an object',
    ]);
  });
});

describe("resolve: commands", () => {
  it("assigns a command through its module in rustModules", () => {
    const r = resolve(
      declare({ diff: { rustModules: ["commands/ops.rs"] } }),
      scanOf([], [command("git_x")]),
    );
    expect(r.commandDomain.get("git_x")).toBe("diff");
    expect(r.errors).toEqual([]);
  });

  it("assigns a command listed under commands", () => {
    const r = resolve(declare({ merge: { commands: ["git_x"] } }), scanOf([], [command("git_x")]));
    expect(r.commandDomain.get("git_x")).toBe("merge");
    expect(r.errors).toEqual([]);
  });

  it("reports a command in no domain", () => {
    const r = resolve(declare(), scanOf([], [command("git_x")]));
    expect(r.errors).toContain(`git_x (commands/ops.rs) has no domain — ${ADD}`);
  });

  it("reports a command listed in two domains", () => {
    const r = resolve(
      declare({ merge: { commands: ["git_x"] }, diff: { commands: ["git_x"] } }),
      scanOf([], [command("git_x")]),
    );
    expect(r.errors).toContain("git_x is in two domains: diff, merge");
    expect(r.commandDomain.has("git_x")).toBe(false);
  });

  it("reports a command listed while its module belongs to another domain", () => {
    const r = resolve(
      declare({ diff: { rustModules: ["commands/ops.rs"] }, merge: { commands: ["git_x"] } }),
      scanOf([], [command("git_x")]),
    );
    expect(r.errors).toContain("git_x is in two domains: diff, merge");
  });

  it("allows a command listed in the domain that also owns its module", () => {
    const r = resolve(
      declare({ diff: { rustModules: ["commands/ops.rs"], commands: ["git_x"] } }),
      scanOf([], [command("git_x")]),
    );
    expect(r.errors).toEqual([]);
    expect(r.commandDomain.get("git_x")).toBe("diff");
  });

  it("reports a module listed in two domains", () => {
    const r = resolve(
      declare({ diff: { rustModules: ["commands/ops.rs"] }, merge: { rustModules: ["commands/ops.rs"] } }),
      scanOf([], [command("git_x")]),
    );
    expect(r.errors).toContain("git_x is in two domains: diff, merge");
  });

  it("reports a commands entry that is not registered", () => {
    const r = resolve(declare({ merge: { commands: ["git_gone"] } }), scanOf());
    expect(r.errors).toContain('merge.commands: "git_gone" is not a registered command');
  });

  it("reports a rustModules entry with no registered command", () => {
    const r = resolve(declare({ merge: { rustModules: ["commands/gone.rs"] } }), scanOf());
    expect(r.errors).toContain('merge.rustModules: "commands/gone.rs" has no registered command');
  });
});

describe("resolve: domains", () => {
  it("reports an unknown domain id", () => {
    const r = resolve(declare({ foo: {} }), scanOf());
    expect(r.errors).toEqual(['unknown domain "foo"']);
  });

  it("reports a missing domain id", () => {
    const d = declare();
    delete d.DOMAINS.terminal;
    expect(resolve(d, scanOf()).errors).toEqual(['domain "terminal" is missing']);
  });
});

describe("resolve: fates", () => {
  const withFate = (fate: Fate | undefined, path = "components/X.vue") => {
    const d = declare({ diff: { files: ["components/*.vue"] } }, fate ? { [path]: fate } : {});
    return resolve(d, scanOf([source("components/X.vue")])).errors;
  };
  const targets = "sidebar, session, files, integration, integrate, instrument, palette, settings";

  it("accepts every well-formed fate", () => {
    expect(withFate(keep)).toEqual([]);
    expect(withFate({ fate: "rehome", to: "sidebar", reviewed: false })).toEqual([]);
    expect(withFate({ fate: "replace", by: "components/Y.vue", reviewed: true })).toEqual([]);
    expect(withFate({ fate: "remove", note: "dead", reviewed: true })).toEqual([]);
  });

  it("reports a .vue file with no fate", () => {
    expect(withFate(undefined)).toEqual([
      "components/X.vue has no fate — add it to FATES in apps/desktop/map/domains.mjs (keep / rehome + to / replace + by / remove + note, reviewed: false)",
    ]);
  });

  it("does not require a fate for a non-component", () => {
    const d = declare({ diff: { files: ["composables/*.ts"] } });
    expect(resolve(d, scanOf([source("composables/useX.ts")])).errors).toEqual([]);
  });

  it("reports a fate for a file that does not exist", () => {
    const d = declare({}, { "components/Gone.vue": keep });
    expect(resolve(d, scanOf()).errors).toEqual(['FATES: "components/Gone.vue" matches no component']);
  });

  it("reports a fate for a file that is not a component", () => {
    const d = declare({ diff: { files: ["composables/*.ts"] } }, { "composables/useX.ts": keep });
    expect(resolve(d, scanOf([source("composables/useX.ts")])).errors).toEqual([
      'FATES: "composables/useX.ts" matches no component',
    ]);
  });

  it("reports rehome without a valid to", () => {
    const msg = `components/X.vue: rehome needs "to" (${targets})`;
    expect(withFate({ fate: "rehome", reviewed: true })).toEqual([msg]);
    expect(withFate({ fate: "rehome", to: "nowhere", reviewed: true })).toEqual([msg]);
  });

  it("reports replace without by", () => {
    expect(withFate({ fate: "replace", reviewed: true })).toEqual(['components/X.vue: replace needs "by"']);
  });

  it("reports remove without note", () => {
    expect(withFate({ fate: "remove", reviewed: true })).toEqual(['components/X.vue: remove needs "note"']);
  });

  it("reports an unknown fate", () => {
    expect(withFate({ fate: "bury", reviewed: true } as unknown as Fate)).toEqual([
      'components/X.vue: unknown fate "bury"',
    ]);
  });
});

describe("resolve: determinism", () => {
  it("gives the same result whatever the order of sources, commands, domains and entries", () => {
    const sources = [source("components/B.vue"), source("components/A.vue"), source("a/x.ts"), source("a/y.ts")];
    const commands = [command("git_b"), command("git_a", "commands/other.rs"), command("git_c", "commands/z.rs")];
    const over = {
      merge: { files: ["z/Gone.vue", "a/*.ts"], commands: ["git_b", "git_gone"] },
      diff: {
        files: ["a/x.ts", "components/*.vue"],
        commands: ["git_b"],
        rustModules: ["commands/other.rs", "commands/z.rs"],
      },
    };
    const reversedOver = {
      diff: {
        files: [...over.diff.files].reverse(),
        commands: over.diff.commands,
        rustModules: [...over.diff.rustModules].reverse(),
      },
      merge: { files: [...over.merge.files].reverse(), commands: [...over.merge.commands].reverse() },
    };
    const a = declare(over);
    const b = declare(reversedOver);
    b.DOMAINS = Object.fromEntries(Object.entries(b.DOMAINS).reverse());
    const r1 = resolve(a, scanOf(sources, commands));
    const r2 = resolve(b, scanOf([...sources].reverse(), [...commands].reverse()));
    const entries = (m: Map<string, string>) => [...m.entries()].sort();
    expect(r1.errors.length).toBeGreaterThan(3);
    expect(r2.errors).toEqual(r1.errors);
    expect(entries(r2.fileDomain)).toEqual(entries(r1.fileDomain));
    expect(entries(r2.commandDomain)).toEqual(entries(r1.commandDomain));
  });
});
