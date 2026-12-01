/**
 * `scan` on in-memory trees: the tree is an object literal, so each case states
 * exactly the files it needs. The parsers are the real ones the registry guard
 * uses.
 */
import { describe, it, expect } from "vitest";

import { scan } from "../scan.mjs";
import {
  findRegisteredCommands,
  stripRustCommentsAndStrings,
} from "../../src/utils/commandRegistryParse";

const parse = { findRegisteredCommands, stripRustCommentsAndStrings };

type Registry = Record<string, { route?: string; desktopOnly?: string }>;

function run(tree: Record<string, string>, registry: Registry = {}) {
  return scan(
    { files: Object.keys(tree), read: (p: string) => tree[p] ?? "" },
    registry,
    parse,
  );
}

const lib = (names: string[]) =>
  `tauri::generate_handler![${names.map((n) => `commands::x::${n}`).join(", ")}]`;

describe("scan: commands", () => {
  it("counts a caller only when the literal equals the command name", () => {
    const s = run({
      "src-tauri/src/lib.rs": lib(["git_log", "git_log_file"]),
      "src-tauri/src/x.rs":
        "#[tauri::command]\nfn git_log() {}\n#[tauri::command]\nfn git_log_file() {}",
      "src/utils/a.ts": 'invoke("git_log_file");',
    });
    const cmd = (n: string) => s.commands.find((c) => c.name === n)!;
    expect(cmd("git_log").callers).toEqual([]);
    expect(cmd("git_log_file").callers).toEqual(["utils/a.ts"]);
  });

  it("lists registered commands only and reports unregistered attributes apart", () => {
    const s = run({
      "src-tauri/src/lib.rs": lib(["gl_merge_mr"]),
      "src-tauri/src/gitlab.rs":
        "#[tauri::command]\nfn gl_merge_mr() {}\n#[tauri::command]\nfn gl_merge_mr_inner() {}",
    });
    expect(s.commands.map((c) => c.name)).toEqual(["gl_merge_mr"]);
    expect(s.unregistered).toEqual(["gl_merge_mr_inner"]);
  });

  it("finds the module of a command declared over several lines and with pub(crate) async fn", () => {
    const s = run({
      "src-tauri/src/lib.rs": lib(["a_cmd", "b_cmd"]),
      "src-tauri/src/commands/one.rs":
        "#[tauri::command]\n#[allow(dead_code)]\npub(crate) async fn a_cmd(\n  x: u8,\n) {}",
      "src-tauri/src/two.rs": "#[tauri::command(rename_all = \"snake_case\")]\npub fn b_cmd() {}",
    });
    expect(s.commands.map((c) => [c.name, c.module])).toEqual([
      ["a_cmd", "commands/one.rs"],
      ["b_cmd", "two.rs"],
    ]);
  });

  it("ignores a command name that appears only in a comment or in a test file", () => {
    const s = run({
      "src-tauri/src/lib.rs": lib(["git_log"]),
      "src-tauri/src/x.rs": "#[tauri::command]\nfn git_log() {}",
      "src/utils/a.ts": '// invoke("git_log")\n/* "git_log" */\nconst x = 1;',
      "src/utils/__tests__/a.test.ts": 'invoke("git_log");',
    });
    expect(s.commands[0]!.callers).toEqual([]);
  });

  it("counts single-quote and backtick literals as callers", () => {
    const s = run({
      "src-tauri/src/lib.rs": lib(["cmd_a", "cmd_b"]),
      "src-tauri/src/x.rs":
        "#[tauri::command]\nfn cmd_a() {}\n#[tauri::command]\nfn cmd_b() {}",
      "src/utils/a.ts": "invoke('cmd_a');",
      "src/utils/b.ts": "invoke(`cmd_b`);",
    });
    expect(s.commands.map((c) => c.callers)).toEqual([["utils/a.ts"], ["utils/b.ts"]]);
  });

  it("throws naming the command and both modules when it is declared twice", () => {
    const tree = {
      "src-tauri/src/lib.rs": lib(["dup"]),
      "src-tauri/src/a.rs": "#[tauri::command]\nfn dup() {}",
      "src-tauri/src/b.rs": "#[tauri::command]\nfn dup() {}",
    };
    expect(() => run(tree)).toThrow(/"dup".*a\.rs.*b\.rs/);
  });

  it("reports an entry with neither route nor desktopOnly as null", () => {
    const s = run(
      {
        "src-tauri/src/lib.rs": lib(["a"]),
        "src-tauri/src/x.rs": "#[tauri::command]\nfn a() {}",
      },
      { a: {} },
    );
    expect(s.commands[0]!.registry).toBeNull();
  });

  it("classifies each command against the registry", () => {
    const s = run(
      {
        "src-tauri/src/lib.rs": lib(["a", "b", "c", "d"]),
        "src-tauri/src/x.rs": ["a", "b", "c", "d"]
          .map((n) => `#[tauri::command]\nfn ${n}() {}`)
          .join("\n"),
      },
      {
        a: { route: "/api/a" },
        b: { desktopOnly: "GAP: could have one" },
        c: { desktopOnly: "native dialog" },
      },
    );
    expect(s.commands.map((c) => c.registry)).toEqual(["route", "gap", "desktopOnly", null]);
  });
});

describe("scan: sources", () => {
  it("separates static importers from import() importers, resolving relative paths with and without extension", () => {
    const s = run({
      "src/components/Lazy.vue": "<script setup>\nconst x = 1;\n</script>",
      "src/composables/useA.ts": "export const a = 1;",
      "src/composables/index.ts": "export {};",
      "src/components/Host.vue":
        '<script setup lang="ts">\nimport { a } from "../composables/useA";\nimport Lazy from "./Lazy.vue";\n</script>',
      "src/utils/loader.ts":
        'const m = () => import("../components/Lazy.vue");\nimport "../composables";\nexport { a } from "@/composables/useA.ts";',
    });
    const get = (p: string) => s.sources.find((f) => f.path === p)!;
    expect(get("components/Lazy.vue").eager).toEqual(["components/Host.vue"]);
    expect(get("components/Lazy.vue").lazy).toEqual(["utils/loader.ts"]);
    expect(get("composables/useA.ts").eager).toEqual(["components/Host.vue", "utils/loader.ts"]);
    expect(get("composables/index.ts").eager).toEqual(["utils/loader.ts"]);
  });

  it("marks test: true for Foo.vue when __tests__/Foo.test.ts or __tests__/Foo.bar.test.ts exists beside it", () => {
    const s = run({
      "src/components/Foo.vue": "",
      "src/components/Bar.vue": "",
      "src/components/Baz.vue": "",
      "src/components/Qux.vue": "",
      "src/components/__tests__/Foo.test.ts": "",
      "src/components/__tests__/Bar.bar.test.ts": "",
      "src/components/Qux.test.ts": "",
      "src/__tests__/Baz.test.ts": "",
    });
    const t = Object.fromEntries(s.sources.map((f) => [f.path, f.test]));
    expect(t).toEqual({
      "components/Bar.vue": true,
      "components/Baz.vue": false,
      "components/Foo.vue": true,
      "components/Qux.vue": true,
    });
  });

  it("takes <stem>-<topic>.test.ts for a test of <stem>, but never a longer stem", () => {
    const s = run({
      "src/composables/useGitWand.ts": "",
      "src/composables/useStack.ts": "",
      "src/composables/__tests__/useGitWand-bulk.test.ts": "",
      "src/composables/__tests__/useStacksFlow.test.ts": "",
    });
    const t = Object.fromEntries(s.sources.map((f) => [f.path, f.test]));
    expect(t).toEqual({
      "composables/useGitWand.ts": true,
      "composables/useStack.ts": false,
    });
  });

  it("does not credit <stem> with the test of a sibling source named <stem>-<topic>", () => {
    const s = run({
      "src/utils/backend.ts": "",
      "src/utils/backend-gitea.ts": "",
      "src/utils/__tests__/backend-gitea.test.ts": "",
      "src/utils/__tests__/backend-merge.test.ts": "",
    });
    const t = Object.fromEntries(s.sources.map((f) => [f.path, f.test]));
    // backend-merge has no source of its own, so its test counts for backend.ts.
    expect(t).toEqual({ "utils/backend-gitea.ts": true, "utils/backend.ts": true });
    const only = run({
      "src/utils/backend.ts": "",
      "src/utils/backend-gitea.ts": "",
      "src/utils/__tests__/backend-gitea.test.ts": "",
    });
    expect(Object.fromEntries(only.sources.map((f) => [f.path, f.test]))).toEqual({
      "utils/backend-gitea.ts": true,
      "utils/backend.ts": false,
    });
  });

  it("does not take a test in another directory for the file's own", () => {
    const s = run({
      "src/utils/foo.ts": "",
      "src/utils/index.ts": "",
      "src/composables/index.ts": "",
      "src/composables/__tests__/foo.test.ts": "",
      "src/composables/__tests__/index.test.ts": "",
    });
    const t = Object.fromEntries(s.sources.map((f) => [f.path, f.test]));
    expect(t).toEqual({
      "composables/index.ts": true,
      "utils/foo.ts": false,
      "utils/index.ts": false,
    });
  });

  it("resolves ./x.js to x.ts and strips a ?worker / ?url / ?raw query", () => {
    const s = run({
      "src/utils/x.ts": "",
      "src/workers/w.ts": "",
      "src/assets/a.svg": "",
      "src/utils/u.ts": "",
      "src/utils/raw.txt": "",
      "src/utils/user.ts":
        'import { x } from "./x.js";\nimport W from "../workers/w.ts?worker";\nimport r from "./raw.txt?raw";\nimport u from "./u.ts?url";',
    });
    const get = (p: string) => s.sources.find((f) => f.path === p)!;
    expect(get("utils/x.ts").eager).toEqual(["utils/user.ts"]);
    expect(get("workers/w.ts").eager).toEqual(["utils/user.ts"]);
    expect(get("utils/raw.txt").eager).toEqual(["utils/user.ts"]);
    expect(get("utils/u.ts").eager).toEqual(["utils/user.ts"]);
  });

  it("finds an import after a regex literal containing a quote, and ignores a later comment", () => {
    const s = run({
      "src-tauri/src/lib.rs": lib(["cmd_b"]),
      "src-tauri/src/x.rs": "#[tauri::command]\nfn cmd_b() {}",
      "src/utils/a.ts": "",
      "src/utils/b.ts":
        'const r = /["\']/;\nimport x from "./a";\n// invoke("cmd_b")\nconst q = \'z\';',
    });
    expect(s.sources.find((f) => f.path === "utils/a.ts")!.eager).toEqual(["utils/b.ts"]);
    expect(s.commands[0]!.callers).toEqual([]);
  });

  it("is not thrown off by a regex ending in // or a template with ${}", () => {
    const s = run({
      "src-tauri/src/lib.rs": lib(["cmd_a", "cmd_b"]),
      "src-tauri/src/x.rs":
        "#[tauri::command]\nfn cmd_a() {}\n#[tauri::command]\nfn cmd_b() {}",
      "src/utils/a.ts": "",
      "src/utils/b.ts": 'const r = /\\/\\//; import x from "./a"; invoke("cmd_a");',
      "src/utils/c.ts":
        'const t = `x ${a ? `"${b}"` : 1} // y`;\nimport x from "./a";\ninvoke("cmd_b");\n// invoke("cmd_a")',
    });
    expect(s.sources.find((f) => f.path === "utils/a.ts")!.eager).toEqual(["utils/b.ts", "utils/c.ts"]);
    const callers = Object.fromEntries(s.commands.map((c) => [c.name, c.callers]));
    expect(callers).toEqual({ cmd_a: ["utils/b.ts"], cmd_b: ["utils/c.ts"] });
  });

  it("types files and leaves out tests, declarations, scaffolding, assets and locale JSON", () => {
    const s = run({
      "src/App.vue": "a\nb\n",
      "src/components/A.vue": "",
      "src/composables/sub/useZ.ts": "x",
      "src/utils/u.ts": "x",
      "src/locales/fr.ts": "x",
      "src/locales/explain/fr.json": "{}",
      "src/vite-env.d.ts": "",
      "src/test-setup.ts": "",
      "src/test-utils/h.ts": "",
      "src/assets/main.css": "",
      "src/utils/__tests__/u.test.ts": "",
    });
    expect(s.sources.map((f) => [f.path, f.kind, f.loc])).toEqual([
      ["App.vue", "component", 2],
      ["components/A.vue", "component", 0],
      ["composables/sub/useZ.ts", "composable", 1],
      ["locales/fr.ts", "other", 1],
      ["utils/u.ts", "other", 1],
    ]);
  });

  it("leaves out Markdown files: notes are not sources", () => {
    const s = run({
      "src/CLAUDE.md": "# notes",
      "src/components/README.md": "# readme",
      "src/components/A.vue": "",
    });
    expect(s.sources.map((f) => f.path)).toEqual(["components/A.vue"]);
  });

  it("normalises backslash paths", () => {
    const s = run({ "src\\components\\A.vue": "" });
    expect(s.sources[0]!.path).toBe("components/A.vue");
  });
});
