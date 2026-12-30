/**
 * Parity tests: the permission request summary, the decision JSON, the
 * canonical form of a tool input, the foreign-hook check and the hooks object
 * (Rust `agent_permissions.rs` / `claude_hooks.rs` through the parity probe's
 * `agent-permissions` command) vs `dev-agent-hooks.mjs`.
 *
 * Run: `pnpm --filter @gitwand/desktop test:parity`
 *
 * Tool inputs go to both sides as JSON text, so each parses the same bytes:
 * numbers keep the form serde_json gives them. Not covered: an integer beyond
 * u64, which serde_json may read one ULP off (see `devParseJson`).
 */
import { describe, it, expect, afterAll } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDevPermissionHub,
  devCanonical,
  devDecisionJson,
  devGitwandHooks,
  devHasForeignPermissionHook,
  devParseJson,
  devSummarize,
} from "../../dev-agent-hooks.mjs";
import { runProbe } from "./probe.mjs";

const probe = (args) => {
  const r = runProbe("agent-permissions", args);
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.value;
};

const SUMMARY_FIXTURES = [
  ["Bash", '{"command":"npm i","description":"Install"}', null],
  ["Bash", '{"command":"ls"}', null],
  ["Bash", JSON.stringify({ command: "ls", description: "d".repeat(5_000) }), null],
  ["Bash", JSON.stringify({ command: "é".repeat(16_385) }), null],
  ["Bash", JSON.stringify({ command: "😀".repeat(16_385) }), null],
  ["Bash", '{"description":"no command"}', null],
  ["Bash", '"just a string"', null],
  ["Edit", '{"file_path":"/r/src/a.ts"}', "/r"],
  ["MultiEdit", '{"file_path":"/r/src/a.ts"}', "/r"],
  ["Write", '{"file_path":"/r/src/a.ts"}', "/r"],
  ["NotebookEdit", '{"file_path":"/r/src/a.ts"}', "/r"],
  ["NotebookEdit", '{"notebook_path":"/r/n.ipynb"}', "/r"],
  ["Edit", '{"file_path":"/other/a.ts"}', "/r"],
  ["Edit", '{"file_path":"/rx/a.ts"}', "/r"],
  ["Edit", '{"file_path":"/r"}', "/r"],
  ["Edit", '{"file_path":"/r/"}', "/r"],
  ["Edit", '{"file_path":"/r//src/./a.ts"}', "/r/"],
  ["Edit", '{"file_path":"/r/src//a.ts/"}', "/r"],
  ["Edit", '{"file_path":"src/a.ts"}', "/r"],
  ["Edit", '{"file_path":42,"notebook_path":"/r/x"}', "/r"],
  ["Write", JSON.stringify({ file_path: "/r/a", content: "l\n".repeat(12) }), "/r"],
  ["Write", '{"file_path":"/r/a","content":""}', "/r"],
  ["Write", '{"file_path":"/r/a","content":"a\\r\\nb\\n\\nc"}', "/r"],
  ["Write", '{"file_path":"/r/a","content":"\\n"}', "/r"],
  ["Write", '{"file_path":"/r/a","content":7}', "/r"],
  ["WebFetch", '{"url":"https://x.dev","prompt":"p"}', null],
  ["WebSearch", '{"query":"rust"}', null],
  ["mcp__srv__do", '{"b":1,"a":2}', null],
  ["mcp__srv", '{"b":1}', null],
  ["mcp__srv__a__b", "{}", null],
  ["mcp__srv__do", JSON.stringify({ x: "y".repeat(5_000) }), null],
  ["Glob", '{"pattern":"*.rs","path":"/x"}', null],
  ["Glob", JSON.stringify({ pattern: "x".repeat(5_000) }), null],
  ["Other", '{"n":[1.0,1e2,-0,0.1,1e21,1.5e-7,-3,12345678901234567890,1e-7,123456.789,2.5e300,-1e-300,1e16,1e15]}', null],
  ["Other", '{"z":{"b":null,"a":true},"\\uffff":1,"😀":2,"a\\"b":"c\\n\\u0001\\u2028"}', null],
  ["Other", "null", null],
  ["Other", "[3,2,1]", null],
  ["", '{"command":"ls"}', null],
];

describe("summary parity", () => {
  for (const [toolName, input, cwd] of SUMMARY_FIXTURES) {
    it(`${toolName || "(empty)"} ${input.slice(0, 60)} cwd=${cwd}`, () => {
      const rust = probe({ action: "summarize", toolName, input, cwd });
      expect(devSummarize(toolName, devParseJson(input), cwd)).toEqual(rust);
    });
  }
});

describe("canonical parity", () => {
  for (const [, input] of SUMMARY_FIXTURES) {
    it(input.slice(0, 60), () => {
      expect(devCanonical(devParseJson(input))).toBe(probe({ action: "canonical", input }));
    });
  }
});

describe("decision JSON parity", () => {
  const cases = [
    ["allow", null],
    ["allow", "ignored"],
    ["deny", null],
    ["deny", ""],
    ["deny", "   "],
    ["deny", "  not now \n"],
    // Rust trims U+0085 and keeps U+FEFF; JS's trim does the opposite.
    ["deny", "\u0085x\uFEFF"],
    ["deny", "\u3000\u2028y\u00a0"],
    ["deny", 'a"b\nc\\d\u0001 '],
    ["deny", "x".repeat(2_000)],
    ["deny", "é".repeat(600)],
    ["deny", "😀".repeat(600)],
  ];
  for (const [decision, reason] of cases) {
    it(`${decision} ${String(reason).slice(0, 30)}`, () => {
      expect(devDecisionJson(decision, reason ?? undefined)).toBe(probe({ action: "decision", decision, reason }));
    });
  }
});

describe("verdict answer parity", () => {
  const cases = [
    ["allow", null],
    ["deny", "no"],
    ["deny", null],
    ["deny", ""],
    ["deny", "  not now \n"],
    ["deny", "\u0085x\uFEFF"],
    ["deny", "😀".repeat(600)],
  ];
  for (const [decision, reason] of cases) {
    it(`${decision} ${String(reason).slice(0, 30)}`, async () => {
      const hub = createDevPermissionHub(() => {});
      hub.attach();
      const held = hub.hold(1, "bash", {}, { text: "x", detail: null, truncated: false, lineCount: null }, 0, "verdict");
      expect(hub.answer(held.requestId, decision, reason ?? undefined)).toBe(true);
      expect(await held.outcome).toEqual(probe({ action: "verdict-answer", decision, reason }));
    });
  }
});

describe("resolvedElsewhere", () => {
  it("releases a held request as terminal with nothing to write", async () => {
    const events = [];
    const hub = createDevPermissionHub((e) => events.push(e));
    hub.attach();
    const held = hub.hold(1, "bash", {}, { text: "x", detail: null, truncated: false, lineCount: null }, 0, "verdict");
    hub.resolvedElsewhere(held.requestId);
    expect(await held.outcome).toEqual({ kind: "none" });
    expect(events.at(-1)).toEqual({ kind: "resolved", requestId: held.requestId, by: "terminal" });
    expect(hub.pending()).toEqual([]);
    hub.resolvedElsewhere(held.requestId);
    expect(events.filter((e) => e.kind === "resolved")).toHaveLength(1);
  });
});

describe("hooks object parity", () => {
  it("devGitwandHooks() equals gitwand_hooks(), key order included", () => {
    const rust = runProbe("agent-permissions", { action: "hooks" });
    expect(rust.ok, JSON.stringify(rust)).toBe(true);
    expect(JSON.stringify(devGitwandHooks())).toBe(JSON.stringify(rust.value));
  });
});

describe("foreign hook parity", () => {
  const root = mkdtempSync(join(tmpdir(), "gw-perm-parity-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const perm = (command) =>
    JSON.stringify({ hooks: { PermissionRequest: [{ matcher: "*", hooks: [{ type: "command", command }] }] } });
  const put = (path, text) => {
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, text);
  };
  let n = 0;
  const fresh = () => {
    const d = join(root, String(n++));
    mkdirSync(d, { recursive: true });
    return d;
  };

  const cases = [
    ["nothing", () => {}],
    ["ours only", (cfg) => put(join(cfg, "settings.json"), perm("curl x # gitwand-managed-hook"))],
    ["config local", (cfg) => put(join(cfg, "settings.local.json"), perm("my-hook.sh"))],
    ["cwd", (_c, _p, cwd) => put(join(cwd, ".claude/settings.json"), perm("my-hook.sh"))],
    ["git root", (_c, proj) => put(join(proj, ".claude/settings.local.json"), perm("my-hook.sh"))],
    ["invalid json", (_c, proj) => put(join(proj, ".claude/settings.local.json"), "{ not json")],
    ["bom", (cfg) => put(join(cfg, "settings.json"), "﻿" + perm("my-hook.sh"))],
    ["number out of range", (cfg) => put(join(cfg, "settings.json"), perm("my-hook.sh").replace("{", '{"n":1e400,'))],
    ["hooks not an array", (cfg) => put(join(cfg, "settings.json"), '{"hooks":{"PermissionRequest":{}}}')],
    ["command not a string", (cfg) => put(join(cfg, "settings.json"), '{"hooks":{"PermissionRequest":[{"hooks":[{"command":1}]}]}}')],
  ];
  for (const [name, setup] of cases) {
    it(name, () => {
      const cfg = fresh();
      const proj = fresh();
      const cwd = join(proj, "pkg/sub");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(join(proj, ".git"));
      setup(cfg, proj, cwd);
      for (const [c, w] of [
        [cfg, cwd],
        [cfg, null],
        [null, cwd],
      ]) {
        expect(devHasForeignPermissionHook(c, w)).toBe(probe({ action: "foreign", configDir: c, cwd: w }));
      }
    });
  }
});
