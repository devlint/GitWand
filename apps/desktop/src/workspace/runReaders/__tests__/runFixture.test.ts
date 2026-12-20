/**
 * The trimming script (`scripts/run-fixture.mjs`) and the committed Claude run
 * fixtures: nothing private survives a trim, ids stay cross-referenced, and
 * every committed fixture is safe to publish.
 */
import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
// @ts-ignore: a plain .mjs script, no declaration file
import { trimRun, trimCodexRun, codexSensitiveNames } from "../../../../scripts/run-fixture.mjs";

const ctx = { cwd: "/Users/someone/work/repo", home: "/Users/someone", user: "someone" };
const TS = "2026-12-18T12:00:00.000Z";

const raw = (o: unknown) => JSON.stringify(o);

function syntheticRun(): string[] {
  return [
    raw({ type: "system", subtype: "hook_started", hook_id: "11111111-1111-4111-8111-111111111111", hook_name: "SessionStart:startup", hook_event: "SessionStart", uuid: "22222222-2222-4222-8222-222222222222", session_id: "33333333-3333-4333-8333-333333333333", written_at: TS }),
    raw({ type: "system", subtype: "hook_response", hook_id: "11111111-1111-4111-8111-111111111111", hook_name: "SessionStart:startup", output: "/Users/someone/x", stdout: "/Users/someone/x", stderr: "", session_id: "33333333-3333-4333-8333-333333333333", written_at: TS }),
    raw({
      type: "system", subtype: "init", cwd: "/Users/someone/work/repo", session_id: "33333333-3333-4333-8333-333333333333",
      tools: ["Bash", "Read", "mcp__private-srv__lookup"],
      mcp_servers: [{ name: "private-srv", status: "ok" }],
      plugins: [{ name: "secret-plugin", path: "/Users/someone/.claude/plugins/secret-plugin", source: "x" }],
      slash_commands: ["secret-plugin:do-it"], skills: ["secret-plugin:skill"], agents: ["secret-plugin:agent"], terminal_slash_commands: ["doctor"],
      memory_paths: { auto: "/Users/someone/.claude/projects/x" }, messaging_socket_path: "/tmp/s.sock",
      model: "claude-opus-5-5", permissionMode: "acceptEdits", apiKeySource: "none", uuid: "44444444-4444-4444-8444-444444444444",
    }),
    raw({ type: "system", subtype: "commands_changed", commands: [{ name: "secret-plugin:do-it", description: "x" }] }),
    raw({ type: "assistant", message: { id: "msg_01ABC", content: [{ type: "tool_use", id: "toolu_ABC", name: "Write", input: { file_path: "/Users/someone/work/repo/a.txt", content: "a" } }] }, request_id: "req_01XYZ", wire_tool_inputs: { toolu_ABC: { file_path: "/Users/someone/work/repo/a.txt" } }, timestamp: TS, signature: "abcdef" }),
    raw({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_ABC", content: "ok" }] }, tool_result_meta: [{ id: "toolu_ABC" }], timestamp: TS }),
    raw({ type: "rate_limit_event", rate_limit_info: { rateLimitType: "five_hour", usageScopes: { others: { "264d05e766ec": { utilization: 0 }, abcdef012345: { utilization: 1 } } } } }),
    raw({ type: "result", subtype: "success", session_id: "33333333-3333-4333-8333-333333333333", credential_expires_at: "2027-03-04T05:06:07.000Z" }),
  ];
}

describe("trimRun", () => {
  it("removes every private name, path and id while keeping references", () => {
    const out = trimRun(syntheticRun(), ctx) as string[];
    const blob = out.join("\n");
    for (const needle of ["secret-plugin", "private-srv", "/Users/someone", "someone", "33333333", "ABC", "264d05e766ec", "2027-03-04"]) {
      expect(blob, needle).not.toContain(needle);
    }
    // Every line still parses.
    const lines = out.map((l) => JSON.parse(l));
    // The tool id is mapped once and used in the three places that referenced it.
    expect(blob.match(/toolu_1/g)?.length).toBe(4);
    const init = lines.find((l) => l.subtype === "init");
    expect(init.cwd).toBe("/repo");
    expect(init.tools).toEqual(["Bash", "Read", "<cut: 1 tools>"]);
    expect(init.mcp_servers).toEqual(["<cut: 1>"]);
    expect(init.memory_paths).toEqual({});
    expect(init.messaging_socket_path).toBeNull();
    expect(init.session_id).toBe("00000000-0000-4000-8000-000000000001");
    const hook = lines.find((l) => l.subtype === "hook_response");
    expect(hook.hook_name).toBe("SessionStart:startup");
    expect([hook.output, hook.stdout, hook.stderr]).toEqual(["<cut>", "<cut>", "<cut>"]);
    expect(lines.find((l) => l.subtype === "commands_changed").commands).toEqual(["<cut: 1>"]);
    expect(Object.keys(lines.find((l) => l.type === "rate_limit_event").rate_limit_info.usageScopes.others)).toEqual(["scope-1", "scope-2"]);
    expect(lines.find((l) => l.type === "assistant").signature).toBe("sig");
    // Timestamps are fixed and increase.
    const times = lines.map((l) => l.timestamp ?? l.written_at).filter(Boolean) as string[];
    expect(times[0]).toBe("2026-12-18T12:00:00.000Z");
    expect([...times].sort()).toEqual(times);
  });

  it("trim refuses output that still names a plugin", () => {
    const run = syntheticRun();
    run.push(raw({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "I used secret-plugin to do it" }] } }));
    let message = "";
    try {
      trimRun(run, ctx);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("trimmed output still contains");
    expect(message).not.toContain("secret-plugin");
  });

  it("refuses output that still holds the user name or the home path", () => {
    const run = syntheticRun();
    run.push(raw({ type: "assistant", message: { id: "msg_2", content: [{ type: "text", text: "hello someone" }] } }));
    expect(() => trimRun(run, ctx)).toThrow(/user name/);
  });

  it("keeps a line that is not JSON, mapped like any other text", () => {
    const out = trimRun([...syntheticRun(), "plain /Users/someone/work/repo/x"], ctx) as string[];
    // The user name is inside the path: the path is mapped first, so it survives the guard.
    expect(out[out.length - 1]).toBe("plain /repo/x");
  });
});

describe("committed fixtures", () => {
  const dir = join(__dirname, "..", "__fixtures__", "claude");
  const handWritten = new Set(["unknown-and-missing.jsonl", "cut-start.jsonl", "crash.jsonl", "truncated.jsonl"]);
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));

  it("has the expected set", () => {
    expect(files.sort()).toEqual([
      "allow-deny.jsonl", "bash-edit.jsonl", "crash.jsonl", "cut-start.jsonl", "follow-up.jsonl",
      "max-turns.jsonl", "read-write-denied.jsonl", "truncated.jsonl", "unknown-and-missing.jsonl",
    ]);
  });

  for (const f of readdirSync(dir).filter((x) => x.endsWith(".jsonl"))) {
    it(`${f} is safe to publish`, () => {
      const text = readFileSync(join(dir, f), "utf8");
      expect(text).not.toContain("/Users/");
      expect(text).not.toMatch(/\/home\/(?!["\s])/); // `/home` only as a whole segment
      expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
      expect(text).not.toContain("/private/");
      expect(text).not.toContain("/var/folders");
      if (handWritten.has(f)) return;
      for (const line of text.split("\n").filter(Boolean)) {
        expect(() => JSON.parse(line), line.slice(0, 80)).not.toThrow();
      }
    });
  }
});

describe("trimCodexRun", () => {
  const T1 = "0b1f2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  const codexRun = (extra: string[] = []) => [
    raw({ type: "gitwand/user", text: "do it" }),
    raw({ type: "thread.started", thread_id: T1 }),
    raw({ type: "item.completed", item: { id: "item_0", type: "command_execution", command: "ls", aggregated_output: "/Users/someone/work/repo/a.txt\n", exit_code: 0, status: "completed" } }),
    raw({ type: "gitwand/stderr", line: "ERROR mcp server private-srv failed" }),
    raw({ type: "gitwand/turn-exit", code: 0 }),
    raw({ type: "gitwand/user", text: "again" }),
    raw({ type: "thread.started", thread_id: T1 }),
    raw({ type: "item.completed", item: { id: "item_1", type: "mcp_tool_call", server: "private-srv", tool: "lookup", status: "completed" } }),
    ...extra,
  ];
  const cctx = { ...ctx, sensitive: ["private-srv"] };

  it("maps paths and ids, cuts stderr, numbers MCP names", () => {
    const out = trimCodexRun(codexRun(), { ...cctx, sensitive: [] }) as string[];
    const blob = out.join("\n");
    expect(blob).not.toContain("/Users/someone");
    expect(blob).toContain("/repo/a.txt");
    // the same thread id twice, mapped to the same fixed one
    expect(blob.match(/00000000-0000-4000-8000-000000000001/g)?.length).toBe(2);
    expect(out.map((l) => JSON.parse(l)).find((l) => l.type === "gitwand/stderr").line).toBe("<cut: stderr>");
    const mcp = out.map((l) => JSON.parse(l)).find((l) => l.item?.type === "mcp_tool_call");
    expect(mcp.item.server).toBe("server-1");
    expect(mcp.item.tool).toBe("tool-1");
    expect(blob).not.toContain("private-srv");
  });

  it("refuses an MCP server name, without printing it", () => {
    const run = codexRun([raw({ type: "item.completed", item: { id: "i", type: "agent_message", text: "I asked private-srv" } })]);
    let message = "";
    try {
      trimCodexRun(run, cctx);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("trimmed output still contains");
    expect(message).not.toContain("private-srv");
  });

  it("reads only the table names of a config", () => {
    const names = codexSensitiveNames('model = "x"\n[mcp_servers.private-srv]\ncommand = "secret-value"\n[profiles.work]\n[mcp_servers."quoted-one".env]\n');
    expect(names.sort()).toEqual(["private-srv", "quoted-one", "work"]);
    expect(names.join(" ")).not.toContain("secret-value");
  });
});

describe("committed Codex fixtures", () => {
  const dir = join(__dirname, "..", "__fixtures__", "codex");
  const notJson = new Set(["cut-start.jsonl", "unknown-and-missing.jsonl"]);
  const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));

  it("has the expected set", () => {
    expect(files.sort()).toEqual([
      "crash-before-thread.jsonl", "cut-start.jsonl", "follow-up.jsonl", "limit-marker.jsonl", "other-items.jsonl",
      "read-only-refused.jsonl", "spike-read-only.jsonl", "steps-limit.jsonl", "turn-failed.jsonl",
      "unknown-and-missing.jsonl", "write-edit.jsonl",
    ]);
  });

  for (const f of files) {
    it(`${f} is safe to publish`, () => {
      const text = readFileSync(join(dir, f), "utf8");
      expect(text).not.toContain("/Users/");
      expect(text).not.toMatch(/\/home\/(?!["\s])/);
      expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
      expect(text).not.toContain("/private/");
      expect(text).not.toContain("/var/folders");
      if (notJson.has(f)) return;
      for (const line of text.split("\n").filter(Boolean)) {
        expect(() => JSON.parse(line), line.slice(0, 80)).not.toThrow();
      }
    });
  }
});
