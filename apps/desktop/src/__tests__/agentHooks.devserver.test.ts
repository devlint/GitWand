/**
 * The dev-server's mirror of the hook endpoint and of the Claude hooks
 * install. Temp directories only: the real ~/.claude is never touched.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { createServer, type Server } from "node:http";
import { createConnection, type AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import { agentPermissionsDetachOnUnload, normalizeAgentHook, onAgentHook, onAgentPermission } from "../utils/backend-agent";
// @ts-expect-error plain .mjs module shared with dev-server.mjs
import * as hooks from "../../dev-agent-hooks.mjs";

const {
  HOOK_EVENTS,
  devHookCommand,
  devGitwandHooks,
  devClaudeConfigDir,
  devClaudeHooksStatus,
  devClaudeHooksInstall,
  devClaudeHooksRemove,
  devLaunchSettingsPath,
  devHookOutcome,
} = hooks;

const dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "gw-agent-hooks-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const read = (d: string) => readFileSync(join(d, "settings.json"), "utf-8");
const MARK = "# gitwand-managed-hook";

describe("hook command", () => {
  it("builds the same command as Rust", () => {
    expect(devHookCommand("Stop")).toBe(
      `if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -m 2 -o /dev/null -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: Stop" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook`,
    );
  });

  it("owns one group per event, a matcher only on the tool events", () => {
    const h = devGitwandHooks();
    expect(Object.keys(h)).toEqual(HOOK_EVENTS);
    expect(h.PreToolUse[0].matcher).toBe("*");
    expect(h.PostToolUse[0].matcher).toBe("*");
    // A failed tool: fire-and-forget, as PostToolUse.
    expect(h.PostToolUseFailure).toEqual([
      { matcher: "*", hooks: [{ type: "command", command: devHookCommand("PostToolUseFailure"), timeout: 5 }] },
    ]);
    expect(devHookCommand("PostToolUseFailure")).toContain("curl -s -m 2 -o /dev/null");
    expect(h.Stop[0].matcher).toBeUndefined();
    expect(h.Stop[0].hooks[0].timeout).toBe(5);
  });

  it("follows CLAUDE_CONFIG_DIR, else <home>/.claude", () => {
    expect(devClaudeConfigDir({ CLAUDE_CONFIG_DIR: "/x/cfg" }, "/h")).toBe("/x/cfg");
    expect(devClaudeConfigDir({}, "/h")).toBe(join("/h", ".claude"));
    expect(devClaudeConfigDir({ CLAUDE_CONFIG_DIR: "" }, "/h")).toBe(join("/h", ".claude"));
  });

  it("takes the home as Claude Code does (os.homedir), not from HOME or USERPROFILE", () => {
    const env = { HOME: "/c/Users/me/bash-home", USERPROFILE: "C:\\Users\\other" };
    expect(devClaudeConfigDir(env, "/h")).toBe(join("/h", ".claude"));
    expect(devClaudeConfigDir(env)).toBe(join(homedir(), ".claude"));
  });
});

// Claude Code strips variables whose names contain these words from hook environments.
const STRIPPED_WORDS = /TOKEN|KEY|SECRET|AUTH|PASS|CREDENTIAL/i;

describe("hook secret naming", () => {
  it("no variable GitWand injects into a PTY has a name Claude Code strips", () => {
    const injected = Object.keys(hooks.hookEnv(1, 3001, "n"));
    expect(injected.sort()).toEqual([...hooks.HOOK_ENV_VARS].sort());
    for (const name of injected) expect(name).not.toMatch(STRIPPED_WORDS);
  });

  it("the hook command reads the secret from $GITWAND_HOOK_NONCE and no stripped name", () => {
    const cmd: string = devHookCommand("Stop");
    expect(cmd).toContain("$GITWAND_HOOK_NONCE");
    for (const m of cmd.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)) expect(m[1]).not.toMatch(STRIPPED_WORDS);
  });
});

describe("inherited hook variables", () => {
  it("are dropped from an environment, everything else kept", () => {
    const env = {
      PATH: "/bin",
      GITWAND_SESSION: "3",
      GITWAND_HOOK_URL: "http://127.0.0.1:1/hook",
      GITWAND_HOOK_NONCE: "outer",
      GITWAND_HOOK_TOKEN: "outer-before-the-rename",
    };
    expect(hooks.withoutHookEnv(env)).toEqual({ PATH: "/bin" });
    expect(env.GITWAND_SESSION).toBe("3"); // the input is not changed
  });
});

describe("hook endpoint rules", () => {
  const h = {
    authorization: "Bearer t",
    "x-gitwand-session": "7",
    "x-gitwand-event": "Stop",
  };
  const base = { method: "POST", path: "/hook", token: "t", remoteAddress: "127.0.0.1", headers: h, body: "{}" };

  it("answers the hook like Rust", () => {
    const ok = devHookOutcome({ ...base, body: '{"transcript_path":"/x"}' });
    expect(ok).toEqual({ status: 204, event: { sessionId: 7, event: "Stop" } });
    expect(devHookOutcome({ ...base, headers: { ...h, authorization: "Bearer nope" } }).status).toBe(401);
    expect(devHookOutcome({ ...base, headers: { ...h, authorization: undefined } }).status).toBe(401);
    expect(devHookOutcome({ ...base, body: "x".repeat(65537) }).status).toBe(413);
    expect(devHookOutcome({ ...base, method: "GET" }).status).toBe(405);
    expect(devHookOutcome({ ...base, path: "/nope" }).status).toBe(404);
    expect(devHookOutcome({ ...base, remoteAddress: "192.168.1.2" }).status).toBe(403);
    expect(devHookOutcome({ ...base, body: "not json" }).status).toBe(400);
    expect(devHookOutcome({ ...base, body: "[]" }).status).toBe(400);
    expect(devHookOutcome({ ...base, headers: { ...h, "x-gitwand-session": "abc" } }).status).toBe(400);
    expect(devHookOutcome({ ...base, headers: { ...h, "x-gitwand-event": "Nope" } }).status).toBe(400);
    expect(devHookOutcome({ ...base, body: undefined }).status).toBe(411);
  });

  it("carries the main agent's model and conversation id, as Rust does", () => {
    const id = "0b1f2c3d-4e5f-6071-8293-a4b5c6d7e8f9";
    const ev = (body: object) => devHookOutcome({ ...base, body: JSON.stringify(body) }).event;
    const bare = { sessionId: 7, event: "Stop" };
    expect(ev({ session_id: id, model: "claude-opus-4-8[1m]" })).toEqual({ ...bare, model: "claude-opus-4-8[1m]", agentSessionId: id });
    expect(ev({ session_id: id, model: "claude-haiku-4-5", agent_id: "a1" })).toEqual(bare);
    expect(ev({ session_id: "--resume", model: 3 })).toEqual(bare);
    expect(ev({ model: "m".repeat(250) }).model).toHaveLength(200);
    expect(normalizeAgentHook({ ...bare, event: "Stop", model: null, agentSessionId: null } as never)).toEqual(bare);
  });

  it("compares the raw target: /hook?x and /hook/ are 404", () => {
    expect(devHookOutcome({ ...base, path: "/hook?x" }).status).toBe(404);
    expect(devHookOutcome({ ...base, path: "/hook/" }).status).toBe(404);
  });

  it("refuses a body that starts with a BOM, as Rust does", () => {
    const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("{}")]);
    expect(devHookOutcome({ ...base, body }).status).toBe(400);
    expect(devHookOutcome({ ...base, body: "﻿{}" }).status).toBe(400);
  });

  it("emits a headers-only event for an authenticated oversized request", () => {
    const out = devHookOutcome({ ...base, body: undefined, contentLength: 65537 });
    expect(out).toEqual({ status: 413, event: { sessionId: 7, event: "Stop" } });
    // Unauthenticated: nothing is emitted.
    const bad = devHookOutcome({ ...base, headers: { ...h, authorization: "Bearer x" }, contentLength: 65537 });
    expect(bad).toEqual({ status: 401 });
  });

  it("cuts tool_name and notification_type to 200 chars, message to 500", () => {
    const body = JSON.stringify({
      tool_name: "t".repeat(300),
      notification_type: "n".repeat(300),
      message: "m".repeat(600),
    });
    const ev = devHookOutcome({ ...base, body }).event;
    expect(ev.toolName).toHaveLength(200);
    expect(ev.notificationType).toHaveLength(200);
    expect(ev.message).toHaveLength(500);
  });
});

describe("Claude hooks install (temp dirs)", () => {
  it("never rewrites an unreadable file", () => {
    for (const bad of ["{ not json", "[]", '{"hooks":[]}', '{"hooks":{"Stop":{}}}']) {
      const d = tmp();
      writeFileSync(join(d, "settings.json"), bad);
      expect(devClaudeHooksStatus(d).state).toBe("unreadable");
      expect(devClaudeHooksInstall(d).state).toBe("unreadable");
      expect(devClaudeHooksRemove(d).state).toBe("unreadable");
      expect(read(d)).toBe(bad);
      expect(existsSync(join(d, "settings.json.gitwand-bak"))).toBe(false);
    }
    const d = tmp();
    writeFileSync(join(d, "settings.json"), Buffer.from([0x7b, 0xff, 0x7d]));
    expect(devClaudeHooksInstall(d).state).toBe("unreadable");
  });

  it("installs, keeps order and other hooks, backs up, is idempotent, removes", () => {
    const d = tmp();
    const fixture = '{"model":"opus","hooks":{"Stop":[{"hooks":[{"type":"command","command":"say done"}]}]},"zz":1}';
    writeFileSync(join(d, "settings.json"), fixture);
    expect(devClaudeHooksInstall(d).state).toBe("installed");
    const text = read(d);
    expect(text.indexOf('"model"')).toBeLessThan(text.indexOf('"hooks"'));
    expect(text.indexOf('"hooks"')).toBeLessThan(text.indexOf('"zz"'));
    expect(readFileSync(join(d, "settings.json.gitwand-bak"), "utf-8")).toBe(fixture);
    expect(JSON.parse(text).hooks.Stop).toHaveLength(2);
    devClaudeHooksInstall(d);
    expect(read(d)).toBe(text);
    expect(devClaudeHooksRemove(d).state).toBe("absent");
    expect(JSON.parse(read(d))).toEqual({
      model: "opus",
      hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] },
      zz: 1,
    });
  });

  it("keeps a user's hook that shares a group with a marked one, and is outdated for it", () => {
    const d = tmp();
    const mixed = {
      hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }, { type: "command", command: `old ${MARK}` }] }] },
    };
    writeFileSync(join(d, "settings.json"), JSON.stringify(mixed));
    expect(devClaudeHooksStatus(d).state).toBe("outdated");
    devClaudeHooksRemove(d);
    expect(JSON.parse(read(d))).toEqual({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
  });

  it("an install from before PostToolUseFailure is outdated, install adds it", () => {
    const d = tmp();
    const h = devGitwandHooks();
    delete h.PostToolUseFailure;
    writeFileSync(join(d, "settings.json"), JSON.stringify({ hooks: h }));
    expect(devClaudeHooksStatus(d).state).toBe("outdated");
    expect(devClaudeHooksInstall(d).state).toBe("installed");
    expect(JSON.parse(read(d)).hooks).toEqual(devGitwandHooks());
  });

  it("a changed timeout or matcher is outdated, install repairs it", () => {
    const d = tmp();
    const h = devGitwandHooks();
    h.Stop[0].hooks[0].timeout = 30;
    writeFileSync(join(d, "settings.json"), JSON.stringify({ hooks: h }));
    expect(devClaudeHooksStatus(d).state).toBe("outdated");
    expect(devClaudeHooksInstall(d).state).toBe("installed");
    expect(JSON.parse(read(d)).hooks).toEqual(devGitwandHooks());
  });

  it("remove drops only the containers it emptied", () => {
    const d = tmp();
    const h: Record<string, unknown> = devGitwandHooks();
    (h.SessionEnd as unknown[]).unshift({ hooks: [] });
    h.Custom = [];
    writeFileSync(join(d, "settings.json"), JSON.stringify({ hooks: h }));
    expect(devClaudeHooksRemove(d).state).toBe("absent");
    const v = JSON.parse(read(d));
    expect(v.hooks.SessionEnd).toEqual([{ hooks: [] }]);
    expect(v.hooks.Custom).toEqual([]);
    expect(Object.keys(v.hooks)).toHaveLength(2);
  });

  it("strips a BOM to read and restores it on write", () => {
    const d = tmp();
    writeFileSync(join(d, "settings.json"), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"model":"opus"}')]));
    expect(devClaudeHooksStatus(d).state).toBe("absent");
    expect(devClaudeHooksInstall(d).state).toBe("installed");
    const bytes = readFileSync(join(d, "settings.json"));
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(JSON.parse(bytes.subarray(3).toString("utf-8")).model).toBe("opus");
  });

  it("creates a missing file, no backup, no leftover temp", () => {
    const d = join(tmp(), "fresh");
    expect(devClaudeHooksInstall(d).state).toBe("installed");
    expect(existsSync(join(d, "settings.json.gitwand-bak"))).toBe(false);
    expect(readdirSync(d).filter((n) => n.endsWith(".gitwand-tmp"))).toEqual([]);
    expect(read(d).endsWith("}\n")).toBe(true);
  });

  it.skipIf(process.platform === "win32")("keeps a symlinked settings.json, never writes the backup through a link", () => {
    const d = tmp();
    const other = tmp();
    writeFileSync(join(other, "real.json"), '{"model":"opus"}');
    symlinkSync(join(other, "real.json"), join(d, "settings.json"));
    writeFileSync(join(other, "victim"), "keep");
    symlinkSync(join(other, "victim"), join(d, "settings.json.gitwand-bak"));
    expect(devClaudeHooksInstall(d).state).toBe("installed");
    expect(lstatSync(join(d, "settings.json")).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(join(other, "real.json"), "utf-8")).hooks).toEqual(devGitwandHooks());
    expect(readFileSync(join(other, "victim"), "utf-8")).toBe("keep");
    expect(readFileSync(join(d, "settings.json.gitwand-bak"), "utf-8")).toBe('{"model":"opus"}');
  });

  it.skipIf(process.platform === "win32")("the backup and the file take the source's mode", () => {
    const d = tmp();
    writeFileSync(join(d, "settings.json"), '{"env":{"K":"secret"}}');
    chmodSync(join(d, "settings.json"), 0o600);
    devClaudeHooksInstall(d);
    const mode = (n: string) => statSync(join(d, n)).mode & 0o777;
    expect(mode("settings.json.gitwand-bak")).toBe(0o600);
    expect(mode("settings.json")).toBe(0o600);
  });
});

describe("numbers and keys JS cannot write back as Rust does", () => {
  const put = (text: string) => {
    const d = tmp();
    writeFileSync(join(d, "settings.json"), text);
    return d;
  };

  it("a number out of range is unreadable, as in serde_json", () => {
    const d = put('{"a":1e400}');
    expect(devClaudeHooksStatus(d).state).toBe("unreadable");
    expect(devClaudeHooksInstall(d).state).toBe("unreadable");
  });

  it.each([
    ["a float written 1.0", '{"c":1.0}'],
    ["a big integer", '{"b":12345678901234567890}'],
    ["an exponent form", '{"e":1e2}'],
    ["an integer-like key", '{"a":1,"2":"x"}'],
  ])("%s: read, but install and remove write nothing", (_n, text) => {
    const d = put(text);
    expect(devClaudeHooksStatus(d).state).toBe("absent");
    expect(() => devClaudeHooksInstall(d)).toThrow(/cannot rewrite exactly/);
    expect(read(d)).toBe(text);
    expect(readdirSync(d)).toEqual(["settings.json"]);
    // Remove: nothing of ours in it, so nothing to do either way.
    expect(devClaudeHooksRemove(d).state).toBe("absent");
    expect(read(d)).toBe(text);
  });

  it("a risky file with our hooks in it is not rewritten by remove", () => {
    const h = JSON.stringify({ hooks: devGitwandHooks(), c: 1 }).replace('"c":1', '"c":1.0');
    const d = put(h);
    expect(devClaudeHooksStatus(d).state).toBe("installed");
    expect(() => devClaudeHooksRemove(d)).toThrow(/cannot rewrite exactly/);
    expect(read(d)).toBe(h);
    expect(readdirSync(d)).toEqual(["settings.json"]);
  });

  it.each([
    ["a value", '{"a":"\\ud800"}'],
    ["a key", '{"\\udc00":1}'],
  ])("a lone surrogate in %s is unreadable, as in serde_json", (_n, text) => {
    const d = put(text);
    expect(devClaudeHooksStatus(d).state).toBe("unreadable");
    expect(devClaudeHooksInstall(d).state).toBe("unreadable");
    expect(devClaudeHooksRemove(d).state).toBe("unreadable");
    expect(read(d)).toBe(text);
    expect(readdirSync(d)).toEqual(["settings.json"]);
  });

  it("a valid surrogate pair is fine", () => {
    const d = put('{"a":"\\ud83d\\ude00"}');
    expect(devClaudeHooksInstall(d).state).toBe("installed");
  });

  it("an ordinary decimal and an integer survive a round trip", () => {
    const d = put('{"a":1.5,"b":42,"c":[0.25,-3]}');
    expect(devClaudeHooksInstall(d).state).toBe("installed");
    const v = JSON.parse(read(d));
    expect([v.a, v.b, v.c]).toEqual([1.5, 42, [0.25, -3]]);
  });

  it("5.0 is not 5: a float timeout makes the group outdated", () => {
    const text = JSON.stringify({ hooks: devGitwandHooks() }).replace('"timeout":5', '"timeout":5.0');
    expect(text).toContain("5.0");
    expect(devClaudeHooksStatus(put(text)).state).toBe("outdated");
    expect(devClaudeHooksStatus(put(JSON.stringify({ hooks: devGitwandHooks() }))).state).toBe("installed");
  });
});

describe("event shape", () => {
  it("delivers absent optional fields as undefined, from null or absent", () => {
    const fromRust = normalizeAgentHook({
      sessionId: 3,
      event: "Stop",
      toolName: null,
      notificationType: null,
      message: null,
    } as never);
    expect(fromRust).toEqual({ sessionId: 3, event: "Stop" });
    expect(Object.keys(fromRust)).toEqual(["sessionId", "event"]);
    expect(normalizeAgentHook({ sessionId: 3, event: "Stop" })).toEqual(fromRust);
    expect(normalizeAgentHook({ sessionId: 1, event: "PreToolUse", toolName: "Bash", message: "m" })).toEqual({
      sessionId: 1,
      event: "PreToolUse",
      toolName: "Bash",
      message: "m",
    });
  });
});

describe("dev event stream after a dev-server restart", () => {
  class FakeSource {
    static last: FakeSource;
    static opened = 0;
    onmessage: ((m: { data: string }) => void) | null = null;
    listeners: Record<string, (m: { data: string }) => void> = {};
    closed = false;
    constructor(public url: string) {
      FakeSource.last = this;
      FakeSource.opened++;
    }
    addEventListener(name: string, cb: (m: { data: string }) => void) {
      this.listeners[name] = cb;
    }
    close() {
      this.closed = true;
    }
    instance(id: string) {
      this.listeners.instance?.({ data: id });
    }
    hook(ev: object) {
      this.onmessage?.({ data: JSON.stringify(ev) });
    }
    permission(ev: object) {
      this.listeners.permission?.({ data: JSON.stringify(ev) });
    }
  }
  const added = (id: string) => ({
    kind: "added",
    request: {
      requestId: id,
      sessionId: 3,
      toolName: "Bash",
      summary: { text: "ls", detail: null, lineCount: null, truncated: false },
      receivedAt: 1,
    },
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("ignores events once the server instance changed, and says once that a reload is needed", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("EventSource", FakeSource);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const got: unknown[] = [];
    const off = await onAgentHook((ev) => got.push(ev));
    const src = FakeSource.last;
    src.instance("a1");
    src.hook({ sessionId: 3, event: "Stop" });
    expect(got).toEqual([{ sessionId: 3, event: "Stop" }]);
    src.instance("a1"); // a reconnect to the same server
    src.hook({ sessionId: 3, event: "UserPromptSubmit" });
    expect(got).toHaveLength(2);
    src.instance("b2"); // the dev-server restarted: its session ids are new
    src.hook({ sessionId: 3, event: "Stop" });
    src.instance("c3");
    src.hook({ sessionId: 4, event: "Stop" });
    expect(got).toHaveLength(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toMatch(/reload/i);
    off();
    expect(src.closed).toBe(true);
    warn.mockRestore();
  });

  it("hook events and permission events share one stream, closed when both left", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("EventSource", FakeSource);
    const before = FakeSource.opened;
    const hooks: unknown[] = [];
    const perms: unknown[] = [];
    const offHook = await onAgentHook((ev) => hooks.push(ev));
    const offPerm = await onAgentPermission((e) => perms.push(e));
    expect(FakeSource.opened - before).toBe(1);
    const src = FakeSource.last;
    expect(src.url).toMatch(/\/api\/agent-hook-events$/);
    src.instance("a1");
    src.hook({ sessionId: 3, event: "Stop" });
    src.permission(added("r1"));
    src.permission({ kind: "resolved", requestId: "r1", by: "terminal" });
    expect(hooks).toEqual([{ sessionId: 3, event: "Stop" }]);
    expect(perms).toEqual([added("r1"), { kind: "resolved", requestId: "r1", by: "terminal" }]);
    // A malformed frame is dropped, for each kind.
    src.onmessage?.({ data: "{ nope" });
    src.listeners.permission?.({ data: "{ nope" });
    expect([hooks.length, perms.length]).toEqual([1, 2]);
    offHook();
    offHook(); // twice: no effect on the other subscriber
    expect(src.closed).toBe(false);
    src.permission(added("r2"));
    expect(perms).toHaveLength(3);
    offPerm();
    expect(src.closed).toBe(true);
    // A new subscriber opens a new stream.
    const offAgain = await onAgentPermission(() => {});
    expect(FakeSource.opened - before).toBe(2);
    expect(FakeSource.last).not.toBe(src);
    offAgain();
  });

  it("the staleness rule holds for permission events on the shared stream", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("EventSource", FakeSource);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const perms: unknown[] = [];
    const hooks: unknown[] = [];
    const offPerm = await onAgentPermission((e) => perms.push(e));
    const offHook = await onAgentHook((e) => hooks.push(e));
    const src = FakeSource.last;
    src.instance("a1");
    src.permission(added("r1"));
    src.instance("b2");
    src.permission(added("r2"));
    src.hook({ sessionId: 3, event: "Stop" });
    expect(perms).toEqual([added("r1")]);
    expect(hooks).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
    offPerm();
    offHook();
    warn.mockRestore();
  });

  it("a subscriber that throws does not keep the frame from the other", async () => {
    vi.stubGlobal("window", {});
    vi.stubGlobal("EventSource", FakeSource);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const got: unknown[] = [];
    const offA = await onAgentHook(() => {
      throw new Error("boom");
    });
    const offB = await onAgentHook((ev) => got.push(ev));
    FakeSource.last.hook({ sessionId: 1, event: "Stop" });
    expect(got).toEqual([{ sessionId: 1, event: "Stop" }]);
    expect(error).toHaveBeenCalledTimes(1);
    offA();
    offB();
    error.mockRestore();
  });

  it("the detach beacon goes to the detach route in dev:web", () => {
    vi.stubGlobal("window", {});
    const sendBeacon = vi.fn(() => true);
    vi.stubGlobal("navigator", { sendBeacon });
    expect(agentPermissionsDetachOnUnload()).toBe(true);
    expect(sendBeacon).toHaveBeenCalledWith("http://localhost:3001/api/agent-permissions-detach");
    vi.stubGlobal("navigator", {});
    expect(agentPermissionsDetachOnUnload()).toBe(false);
  });
});

describe("launch settings file", () => {
  it("holds the launch settings and is rewritten when stale", () => {
    const d = join(tmp(), "gw");
    const p = devLaunchSettingsPath(d) as string;
    expect(JSON.parse(readFileSync(p, "utf-8"))).toEqual({ hooks: devGitwandHooks() });
    writeFileSync(p, '{"stale":1}');
    devLaunchSettingsPath(d);
    expect(JSON.parse(readFileSync(p, "utf-8"))).toEqual({ hooks: devGitwandHooks() });
    expect(readdirSync(d).filter((n) => n.endsWith(".gitwand-tmp"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("is private, 0700 dir when created, never written through a link", () => {
    const d = join(tmp(), "gw");
    const p = devLaunchSettingsPath(d) as string;
    expect(statSync(d).mode & 0o777).toBe(0o700);
    expect(statSync(p).mode & 0o077).toBe(0);
    chmodSync(p, 0o666);
    devLaunchSettingsPath(d);
    expect(statSync(p).mode & 0o077).toBe(0);
    const victim = join(d, "victim");
    writeFileSync(victim, "mine");
    rmSync(p);
    symlinkSync(victim, p);
    devLaunchSettingsPath(d);
    expect(readFileSync(victim, "utf-8")).toBe("mine");
    expect(lstatSync(p).isFile()).toBe(true);
  });

  it("is null when the directory cannot be made", () => {
    const d = tmp();
    writeFileSync(join(d, "f"), "x");
    expect(devLaunchSettingsPath(join(d, "f", "sub"))).toBeNull();
  });
});

// ── Permission requests (mirror of agent_permissions.rs / agent_hooks.rs) ────

const {
  devSummarize,
  devDecisionJson,
  devCanonical,
  devParseJson,
  devHasForeignPermissionHook,
  devHasForeignPermissionHookCached,
  createDevPermissionHub,
  createDevHookHandler,
  startDevPermissionTicker,
  PERMISSION_MAX_BODY,
} = hooks;

const ALLOW = '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}';

describe("PermissionRequest hook", () => {
  it("is the global constraints command, matcher *, timeout 3610, between PreToolUse and PostToolUse", () => {
    expect(devHookCommand("PermissionRequest")).toBe(
      `if [ -n "$GITWAND_HOOK_URL" ]; then curl -s -f -m 3600 -X POST "$GITWAND_HOOK_URL" -H "Authorization: Bearer $GITWAND_HOOK_NONCE" -H "X-GitWand-Session: $GITWAND_SESSION" -H "X-GitWand-Event: PermissionRequest" -H "Expect:" --data-binary @- || cat >/dev/null; else cat >/dev/null; fi; exit 0 # gitwand-managed-hook`,
    );
    expect(HOOK_EVENTS).toEqual([
      "SessionStart",
      "UserPromptSubmit",
      "PreToolUse",
      "PermissionRequest",
      "PostToolUse",
      "PostToolUseFailure",
      "Notification",
      "Stop",
      "SessionEnd",
    ]);
    const g = devGitwandHooks().PermissionRequest;
    expect(g).toEqual([
      { matcher: "*", hooks: [{ type: "command", command: devHookCommand("PermissionRequest"), timeout: 3610 }] },
    ]);
  });
});

describe("permission summary", () => {
  it("summarizes Bash, file tools, web tools, MCP and the rest like Rust", () => {
    expect(devSummarize("Bash", { command: "npm i", description: "Install" }, null)).toEqual({
      text: "npm i",
      detail: "Install",
      truncated: false,
      lineCount: null,
    });
    for (const tool of ["Edit", "MultiEdit", "Write", "NotebookEdit"]) {
      expect(devSummarize(tool, { file_path: "/r/src/a.ts" }, "/r").text).toBe("src/a.ts");
      expect(devSummarize(tool, { file_path: "/other/a.ts" }, "/r").text).toBe("/other/a.ts");
    }
    expect(devSummarize("NotebookEdit", { notebook_path: "/r/n.ipynb" }, "/r").text).toBe("n.ipynb");
    expect(devSummarize("Write", { file_path: "/r/a", content: "l\n".repeat(12) }, "/r")).toEqual({
      text: "a",
      detail: null,
      truncated: false,
      lineCount: 12,
    });
    expect(devSummarize("WebFetch", { url: "https://x.dev" }, null).text).toBe("https://x.dev");
    expect(devSummarize("WebSearch", { query: "rust" }, null).text).toBe("rust");
    expect(devSummarize("mcp__srv__do", { b: 1, a: 2 }, null)).toEqual({
      text: "srv · do",
      detail: '{"a":2,"b":1}',
      truncated: false,
      lineCount: null,
    });
    expect(devSummarize("Glob", { pattern: "*.rs", path: "/x" }, null).text).toBe('{"path":"/x","pattern":"*.rs"}');
  });

  it("caps in chars, not UTF-16 units, and flags the cut", () => {
    const s = devSummarize("Bash", { command: "é".repeat(16_385) }, null);
    expect(Array.from(s.text)).toHaveLength(16_384);
    expect(s.truncated).toBe(true);
    const emoji = devSummarize("Bash", { command: "😀".repeat(16_384) }, null);
    expect(emoji.truncated).toBe(false);
    const d = devSummarize("Bash", { command: "ls", description: "d".repeat(5_000) }, null);
    expect(d.detail).toHaveLength(4_096);
    expect(d.truncated).toBe(true);
    const j = devSummarize("Glob", { pattern: "x".repeat(5_000) }, null);
    expect(j.text).toHaveLength(4_096);
    expect(j.truncated).toBe(true);
  });

  it("counts lines as Rust's str::lines", () => {
    const lc = (content: string) => devSummarize("Write", { file_path: "/a", content }, null).lineCount;
    expect(lc("")).toBe(0);
    expect(lc("a")).toBe(1);
    expect(lc("a\n")).toBe(1);
    expect(lc("\n")).toBe(1);
    expect(lc("a\r\nb")).toBe(2);
    expect(lc("a\n\nb\n")).toBe(3);
  });
});

describe("canonical form and numbers", () => {
  it("sorts keys recursively by code point, compact", () => {
    expect(devCanonical({ b: 1, a: { d: 2, c: 3 } })).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(devCanonical({ "\u{1F600}": 1, "￿": 2 })).toBe('{"￿":2,"\u{1F600}":1}');
  });

  it("writes numbers the way serde_json does once parsed by devParseJson", () => {
    const v = devParseJson('{"a":1.0,"b":1e2,"c":-0,"d":12345678901234567890,"e":0.1,"f":1e21,"g":1.5e-7,"h":-3}');
    expect(devCanonical(v)).toBe(
      '{"a":1.0,"b":100.0,"c":-0.0,"d":12345678901234567890,"e":0.1,"f":1e+21,"g":1.5e-7,"h":-3}',
    );
  });

  it("refuses what serde_json refuses", () => {
    expect(() => devParseJson('{"a":1e400}')).toThrow();
    expect(() => devParseJson('{"a":"\\ud800"}')).toThrow();
  });
});

describe("decision JSON", () => {
  it("is exact for allow, escapes, trims, caps and defaults a deny", () => {
    expect(devDecisionJson("allow")).toBe(ALLOW);
    expect(devDecisionJson("allow", "ignored")).toBe(ALLOW);
    const msg = (r: string) => JSON.parse(devDecisionJson("deny", r)).hookSpecificOutput.decision.message;
    expect(devDecisionJson("deny", 'a"b\nc')).toBe(
      '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"a\\"b\\nc"}}}',
    );
    expect(Array.from(msg("x".repeat(2_000)))).toHaveLength(500);
    expect(Array.from(msg("😀".repeat(600)))).toHaveLength(500);
    expect(msg("  ")).toBe("Denied from GitWand.");
    expect(msg("  no  ")).toBe("no");
  });
});

const permSettings = (command: string) =>
  JSON.stringify({ hooks: { PermissionRequest: [{ matcher: "*", hooks: [{ type: "command", command }] }] } });

describe("foreign PermissionRequest hook", () => {
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };

  it("is found in the config dir, the cwd and its git root, never for our own", () => {
    const cfg = tmp();
    const proj = tmp();
    const cwd = join(proj, "pkg/sub");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(join(proj, ".git"));
    expect(devHasForeignPermissionHook(cfg, cwd)).toBe(false);
    put(join(cfg, "settings.json"), permSettings(`curl x ${MARK}`));
    expect(devHasForeignPermissionHook(cfg, cwd)).toBe(false);
    put(join(cfg, "settings.local.json"), permSettings("my-hook.sh"));
    expect(devHasForeignPermissionHook(cfg, cwd)).toBe(true);
    rmSync(join(cfg, "settings.local.json"));
    put(join(cwd, ".claude/settings.json"), permSettings("my-hook.sh"));
    expect(devHasForeignPermissionHook(cfg, cwd)).toBe(true);
    rmSync(join(cwd, ".claude/settings.json"));
    put(join(proj, ".claude/settings.local.json"), permSettings("my-hook.sh"));
    expect(devHasForeignPermissionHook(cfg, cwd)).toBe(true);
    put(join(proj, ".claude/settings.local.json"), "{ not json");
    expect(devHasForeignPermissionHook(cfg, cwd)).toBe(false);
    expect(devHasForeignPermissionHook(null, null)).toBe(false);
  });

  it("remembers the answer for 5 s", () => {
    const cfg = tmp();
    const proj = tmp();
    expect(devHasForeignPermissionHookCached(cfg, proj, 1_000)).toBe(false);
    put(join(cfg, "settings.json"), permSettings("my-hook.sh"));
    expect(devHasForeignPermissionHookCached(cfg, proj, 5_000)).toBe(false);
    expect(devHasForeignPermissionHookCached(cfg, proj, 7_000)).toBe(true);
  });
});

type PermEvent = { kind: string; requestId?: string; by?: string; request?: { requestId: string } };

function permHub() {
  const events: PermEvent[] = [];
  const hub = createDevPermissionHub((e: PermEvent) => events.push(e));
  const resolved = () => events.filter((e) => e.kind === "resolved").map((e) => [e.requestId, e.by]);
  return { hub, events, resolved };
}
const summ = { text: "x", detail: null, truncated: false, lineCount: null };

describe("permission hub", () => {
  it("holds only when attached, lists, answers once", async () => {
    const { hub, events, resolved } = permHub();
    expect(hub.hold(1, "Bash", {}, summ, 0)).toBeNull();
    expect(events).toEqual([]);
    hub.attach();
    const h = hub.hold(7, "Bash", { command: "ls" }, summ, 0);
    expect(h.requestId).toMatch(/^[0-9a-f]{32}$/);
    const p = hub.pending();
    expect(p).toHaveLength(1);
    expect(p[0]).toMatchObject({ requestId: h.requestId, sessionId: 7, toolName: "Bash", summary: summ });
    expect(p[0].receivedAt).toBeGreaterThan(1_700_000_000_000);
    expect(Object.keys(p[0])).toEqual(["requestId", "sessionId", "toolName", "summary", "receivedAt"]);
    expect(hub.hasPending(7)).toBe(true);
    expect(hub.answer(h.requestId, "deny", "no")).toBe(true);
    expect(hub.answer(h.requestId, "allow")).toBe(false);
    expect(await h.outcome).toEqual({ kind: "decision", json: devDecisionJson("deny", "no") });
    expect(events[0]).toEqual({ kind: "added", request: p[0] });
    expect(resolved()).toEqual([[h.requestId, "gitwand"]]);
  });

  it("a PostToolUse closes only the identical call, the oldest first", async () => {
    const { hub, resolved } = permHub();
    hub.attach();
    const a = hub.hold(1, "Bash", { command: "rm x" }, summ, 0);
    const b = hub.hold(1, "Bash", { command: "ls", z: 1, a: 2 }, summ, 0);
    const c = hub.hold(1, "Bash", { command: "ls", z: 1, a: 2 }, summ, 0);
    hub.onEvent(1, "PostToolUse", { toolName: "Bash", toolInput: { command: "echo" } });
    hub.onEvent(1, "PostToolUse", { toolName: "Read", toolInput: { command: "ls", a: 2, z: 1 } });
    hub.onEvent(1, "PostToolUse", null);
    hub.onEvent(1, "Notification", null);
    expect(resolved()).toEqual([]);
    hub.onEvent(1, "PostToolUse", { toolName: "Bash", toolInput: { a: 2, z: 1, command: "ls" } });
    expect(resolved()).toEqual([[b.requestId, "terminal"]]);
    expect(await b.outcome).toEqual({ kind: "none" });
    expect(hub.pending().map((r: { requestId: string }) => r.requestId)).toEqual([a.requestId, c.requestId]);
  });

  it("a PostToolUseFailure closes the identical call too", async () => {
    const { hub, resolved } = permHub();
    hub.attach();
    const a = hub.hold(1, "Bash", { command: "rm x" }, summ, 0);
    const b = hub.hold(1, "Bash", { command: "ls" }, summ, 0);
    hub.onEvent(1, "PostToolUseFailure", null);
    hub.onEvent(1, "PostToolUseFailure", { toolName: "Read", toolInput: { command: "ls" } });
    hub.onEvent(2, "PostToolUseFailure", { toolName: "Bash", toolInput: { command: "ls" } });
    expect(resolved()).toEqual([]);
    hub.onEvent(1, "PostToolUseFailure", { toolName: "Bash", toolInput: { command: "ls" } });
    expect(resolved()).toEqual([[b.requestId, "terminal"]]);
    expect(await b.outcome).toEqual({ kind: "none" });
    expect(hub.pending().map((r: { requestId: string }) => r.requestId)).toEqual([a.requestId]);
  });

  it("UserPromptSubmit, Stop and SessionEnd close the session's requests only", () => {
    for (const ev of ["UserPromptSubmit", "Stop", "SessionEnd"]) {
      const { hub, resolved } = permHub();
      hub.attach();
      const a = hub.hold(1, "Bash", { c: 1 }, summ, 0);
      const b = hub.hold(1, "Edit", { c: 2 }, summ, 0);
      const c = hub.hold(2, "Bash", { c: 1 }, summ, 0);
      hub.onEvent(1, ev, null);
      expect(resolved()).toEqual([
        [a.requestId, "terminal"],
        [b.requestId, "terminal"],
      ]);
      expect(hub.pending().map((r: { requestId: string }) => r.requestId)).toEqual([c.requestId]);
    }
  });

  it("client gone, session exited, timeout", async () => {
    const { hub, resolved } = permHub();
    hub.attach();
    const a = hub.hold(1, "Bash", {}, summ, 0);
    hub.clientGone(a.requestId);
    expect(await a.outcome).toEqual({ kind: "released" });
    expect(hub.answer(a.requestId, "allow")).toBe(false);
    const b = hub.hold(1, "Bash", {}, summ, 0);
    const c = hub.hold(2, "Bash", {}, summ, 0);
    hub.sessionExited(1);
    expect(await b.outcome).toEqual({ kind: "none" });
    hub.tick(3_599_000);
    expect(hub.pending()).toHaveLength(1);
    hub.tick(3_600_000);
    expect(await c.outcome).toEqual({ kind: "none" });
    expect(resolved()).toEqual([
      [a.requestId, "terminal"],
      [b.requestId, "exited"],
      [c.requestId, "timeout"],
    ]);
  });

  it("caps at 16 held requests", () => {
    const { hub } = permHub();
    hub.attach();
    const kept = Array.from({ length: 16 }, (_, i) => hub.hold(1, "Bash", { i }, summ, 0));
    expect(hub.hold(1, "Bash", {}, summ, 0)).toBeNull();
    hub.answer(kept[0].requestId, "allow");
    expect(hub.hold(1, "Bash", {}, summ, 0)).not.toBeNull();
  });

  it("keeps the mutation order when the sink answers from inside", async () => {
    const events: PermEvent[] = [];
    // eslint-disable-next-line prefer-const
    let hub: ReturnType<typeof createDevPermissionHub>;
    hub = createDevPermissionHub((e: PermEvent) => {
      events.push(e);
      if (e.kind === "added") expect(hub.answer(e.request!.requestId, "allow")).toBe(true);
    });
    hub.attach();
    const h = hub.hold(1, "Bash", {}, summ, 0);
    expect(await h.outcome).toEqual({ kind: "decision", json: ALLOW });
    expect(events.map((e) => e.kind)).toEqual(["added", "resolved"]);
  });

  it("answers the command like answer_on", () => {
    const { hub } = permHub();
    hub.attach();
    const h = hub.hold(1, "Bash", {}, summ, 0);
    expect(() => hub.answerCommand(h.requestId, "maybe")).toThrow(/unknown decision/);
    expect(hub.answerCommand(h.requestId, "deny")).toBe("answered");
    expect(hub.answerCommand(h.requestId, "allow")).toBe("notPending");
  });

  it("detach grace: a reattach within 30 s keeps the request, else it is released (fake timers)", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(1_000_000);
      const { hub, resolved } = permHub();
      const stop = startDevPermissionTicker(hub);
      hub.attach();
      hub.hold(1, "Bash", {}, summ, Date.now());
      hub.detach(Date.now());
      vi.advanceTimersByTime(29_000);
      expect(resolved()).toEqual([]);
      hub.attach();
      vi.advanceTimersByTime(60_000);
      expect(hub.pending()).toHaveLength(1);

      const id = hub.pending()[0].requestId;
      hub.detach(Date.now());
      hub.detach(Date.now() + 20_000); // a second detach keeps the first time
      vi.advanceTimersByTime(29_000);
      expect(resolved()).toEqual([]);
      vi.advanceTimersByTime(1_000);
      expect(resolved()).toEqual([[id, "detached"]]);
      expect(hub.isAttached()).toBe(false);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── The /hook endpoint with permission requests, over a real socket ──────────

const BASH_NPM = '{"tool_name":"Bash","tool_input":{"command":"npm i"}}';

async function permEndpoint({ deadlineMs = 2000 } = {}) {
  const cfg = tmp();
  const status: Record<string, unknown>[] = [];
  const perm: PermEvent[] = [];
  const waiters: Array<() => void> = [];
  const hub = createDevPermissionHub((e: PermEvent) => {
    perm.push(e);
    waiters.splice(0).forEach((w) => w());
  });
  const handler = createDevHookHandler({
    token: "t",
    hub,
    emit: (e: Record<string, unknown>) => status.push(e),
    configDir: () => cfg,
    deadlineMs,
  });
  const server = createServer(handler);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  servers.push(server);
  const rawReq = (event: string, session: number, body: string, length = Buffer.byteLength(body)) =>
    `POST /hook HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer t\r\nX-GitWand-Session: ${session}\r\n` +
    `X-GitWand-Event: ${event}\r\nContent-Length: ${length}\r\n\r\n${body}`;
  /** Sends a request; `response` settles with what the server wrote once it closes. */
  const send = (raw: string) => {
    const sock = createConnection({ port, host: "127.0.0.1" });
    sock.write(raw);
    let out = "";
    sock.on("data", (d) => (out += d.toString()));
    const response = new Promise<string>((r) => {
      sock.on("close", () => r(out));
      sock.on("error", () => r(out));
    });
    return { sock, response };
  };
  /** Resolves on the next permission event (or at once if `n` are already there). */
  const permCount = (n: number) =>
    new Promise<void>((r) => {
      const check = () => (perm.length >= n ? r() : waiters.push(check));
      check();
    });
  return { cfg, hub, status, perm, send, rawReq, permCount, handler };
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

/**
 * Waits for a condition, checking after each turn of the event loop (no fixed
 * delay); throws after `ms`, naming `what`, well inside the test's timeout.
 */
async function until(what: string, cond: () => boolean, ms = 3_000) {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await new Promise((r) => setImmediate(r));
  }
}

/**
 * A full request/response on another session after the ones under test: the
 * server has handled everything sent before it (one process, requests in
 * order of arrival), so what did not happen by then is not pending behind it.
 */
async function roundTrip(p: { send(raw: string): { response: Promise<string> }; rawReq(e: string, s: number, b: string): string }) {
  expect(await p.send(p.rawReq("Notification", 999_999, "{}")).response).toMatch(/^HTTP\/1.1 204/);
}

const bodyOf = (res: string) => res.split("\r\n\r\n")[1];

describe("hook endpoint: PermissionRequest", () => {
  it("without a front: 204 at once, status event still emitted", async () => {
    const p = await permEndpoint();
    const res = await p.send(p.rawReq("PermissionRequest", 2, BASH_NPM)).response;
    expect(res).toMatch(/^HTTP\/1.1 204/);
    expect(p.status).toEqual([{ sessionId: 2, event: "PermissionRequest", toolName: "Bash", message: "Bash: npm i" }]);
    expect(p.perm).toEqual([]);
  });

  it("held, then allowed: 200, application/json, the allow JSON", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const { response } = p.send(p.rawReq("PermissionRequest", 5, BASH_NPM));
    await p.permCount(1);
    const added = p.perm[0];
    expect(added.kind).toBe("added");
    let done = false;
    response.then(() => (done = true));
    await roundTrip(p);
    expect(done).toBe(false);
    expect(p.hub.answer(added.request!.requestId, "allow")).toBe(true);
    const res = await response;
    expect(res).toMatch(/^HTTP\/1.1 200/);
    expect(res).toMatch(/\r\nContent-Type: application\/json\r\n/i);
    expect(bodyOf(res)).toBe(ALLOW);
  });

  it("held, then denied: the deny JSON with the reason escaped", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const { response } = p.send(p.rawReq("PermissionRequest", 5, BASH_NPM));
    await p.permCount(1);
    p.hub.answer(p.perm[0].request!.requestId, "deny", 'not "now"');
    expect(bodyOf(await response)).toBe(devDecisionJson("deny", 'not "now"'));
  });

  it("the client closing resolves terminal, nothing written", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const { sock } = p.send(p.rawReq("PermissionRequest", 6, BASH_NPM));
    await p.permCount(1);
    const id = p.perm[0].request!.requestId;
    sock.destroy();
    await p.permCount(2);
    expect(p.perm[1]).toEqual({ kind: "resolved", requestId: id, by: "terminal" });
    expect(p.hub.pending()).toEqual([]);
  });

  it("a PostToolUse of the same call (over 64 KiB) releases it with 204", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const held = p.send(p.rawReq("PermissionRequest", 8, '{"tool_name":"Bash","tool_input":{"command":"ls"}}'));
    await p.permCount(1);
    const big = "x".repeat(200 * 1024);
    const post = await p.send(
      p.rawReq("PostToolUse", 8, `{"tool_name":"Bash","tool_input":{"command":"ls"},"tool_response":"${big}"}`),
    ).response;
    expect(post).toMatch(/^HTTP\/1.1 204/);
    expect(await held.response).toMatch(/^HTTP\/1.1 204/);
    expect(p.perm[1]).toEqual({ kind: "resolved", requestId: p.perm[0].request!.requestId, by: "terminal" });
  });

  it("a PostToolUse over 64 KiB with nothing pending is 413, headers only", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const res = await p.send(p.rawReq("PostToolUse", 4, "", 65_537)).response;
    expect(res).toMatch(/^HTTP\/1.1 413/);
    expect(p.status).toEqual([{ sessionId: 4, event: "PostToolUse" }]);
  });

  it("Stop releases the session's requests", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const held = p.send(p.rawReq("PermissionRequest", 9, BASH_NPM));
    await p.permCount(1);
    expect(await p.send(p.rawReq("Stop", 9, "{}")).response).toMatch(/^HTTP\/1.1 204/);
    expect(await held.response).toMatch(/^HTTP\/1.1 204/);
  });

  it("AskUserQuestion, ExitPlanMode and a missing tool name are not held", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    for (const body of [
      '{"tool_name":"AskUserQuestion","tool_input":{}}',
      '{"tool_name":"ExitPlanMode","tool_input":{}}',
      '{"tool_input":{"command":"ls"}}',
      '{"tool_name":"","tool_input":{"command":"ls"}}',
    ]) {
      expect(await p.send(p.rawReq("PermissionRequest", 1, body)).response).toMatch(/^HTTP\/1.1 204/);
    }
    expect(p.status.map((e) => e.event)).toEqual(Array(4).fill("PermissionRequest"));
    expect(p.status[2]).toEqual({ sessionId: 1, event: "PermissionRequest", message: '{"command":"ls"}' });
    await roundTrip(p);
    expect(p.perm).toEqual([]);
  });

  it("a foreign PermissionRequest hook (config dir or project) is not held, and emits no status", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    writeFileSync(join(p.cfg, "settings.json"), permSettings("my-hook.sh"));
    expect(await p.send(p.rawReq("PermissionRequest", 1, BASH_NPM)).response).toMatch(/^HTTP\/1.1 204/);

    const q = await permEndpoint();
    q.hub.attach();
    const proj = tmp();
    mkdirSync(join(proj, ".claude"));
    writeFileSync(join(proj, ".claude/settings.local.json"), permSettings("my-hook.sh"));
    const body = JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" }, cwd: proj });
    expect(await q.send(q.rawReq("PermissionRequest", 1, body)).response).toMatch(/^HTTP\/1.1 204/);
    await roundTrip(p);
    await roundTrip(q);
    expect([...p.perm, ...q.perm]).toEqual([]);
    // The user's hook may have answered at once: no blocked status for it.
    expect(p.status.filter((e) => e.event === "PermissionRequest")).toEqual([]);
    expect(q.status.filter((e) => e.event === "PermissionRequest")).toEqual([]);
  });

  it("a foreign hook keeps the status when the request is not held for another reason", async () => {
    const p = await permEndpoint();
    writeFileSync(join(p.cfg, "settings.json"), permSettings("my-hook.sh"));
    // No front attached.
    expect(await p.send(p.rawReq("PermissionRequest", 1, BASH_NPM)).response).toMatch(/^HTTP\/1.1 204/);
    // Attached, a tool Allow / Deny does not fit.
    p.hub.attach();
    const ask = '{"tool_name":"AskUserQuestion","tool_input":{}}';
    expect(await p.send(p.rawReq("PermissionRequest", 1, ask)).response).toMatch(/^HTTP\/1.1 204/);
    expect(p.status.map((e) => [e.event, e.toolName])).toEqual([
      ["PermissionRequest", "Bash"],
      ["PermissionRequest", "AskUserQuestion"],
    ]);
    expect(p.perm).toEqual([]);
  });

  it("a PostToolUseFailure of the same call (over 64 KiB) releases it with 204", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const held = p.send(p.rawReq("PermissionRequest", 8, '{"tool_name":"Bash","tool_input":{"command":"ls"}}'));
    await p.permCount(1);
    const big = "x".repeat(200 * 1024);
    const fail = await p.send(
      p.rawReq(
        "PostToolUseFailure",
        8,
        `{"tool_name":"Bash","tool_input":{"command":"ls"},"error":"${big}","is_interrupt":false}`,
      ),
    ).response;
    expect(fail).toMatch(/^HTTP\/1.1 204/);
    expect(await held.response).toMatch(/^HTTP\/1.1 204/);
    expect(p.perm[1]).toEqual({ kind: "resolved", requestId: p.perm[0].request!.requestId, by: "terminal" });
    expect(p.status[p.status.length - 1]).toEqual({ sessionId: 8, event: "PostToolUseFailure", toolName: "Bash" });
  });

  it("a PostToolUseFailure over 64 KiB with nothing pending is 413, headers only", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const res = await p.send(p.rawReq("PostToolUseFailure", 4, "", 65_537)).response;
    expect(res).toMatch(/^HTTP\/1.1 413/);
    expect(p.status).toEqual([{ sessionId: 4, event: "PostToolUseFailure" }]);
  });

  it("a body over 1 MiB is 204, not held, status headers only; exactly 1 MiB is held", async () => {
    // A long read deadline: 1 MiB through a loaded machine must not race the 2 s default.
    const p = await permEndpoint({ deadlineMs: 60_000 });
    p.hub.attach();
    const res = await p.send(p.rawReq("PermissionRequest", 3, "", PERMISSION_MAX_BODY + 1)).response;
    expect(res).toMatch(/^HTTP\/1.1 204/);
    expect(p.status).toEqual([{ sessionId: 3, event: "PermissionRequest" }]);
    const pad = "a".repeat(PERMISSION_MAX_BODY - BASH_NPM.length - ',"p":""'.length);
    const body = `${BASH_NPM.slice(0, -1)},"p":"${pad}"}`;
    expect(body.length).toBe(PERMISSION_MAX_BODY);
    const held = p.send(p.rawReq("PermissionRequest", 3, body));
    await p.permCount(1);
    p.hub.answer(p.perm[0].request!.requestId, "allow");
    expect(await held.response).toMatch(/^HTTP\/1.1 200/);
  });

  it("a double answer is notPending and writes nothing more", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const held = p.send(p.rawReq("PermissionRequest", 5, BASH_NPM));
    await p.permCount(1);
    const id = p.perm[0].request!.requestId;
    expect(p.hub.answerCommand(id, "allow")).toBe("answered");
    expect(p.hub.answerCommand(id, "deny")).toBe("notPending");
    expect(bodyOf(await held.response)).toBe(ALLOW);
  });

  it("detach past the grace releases a held hook with 204", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    const held = p.send(p.rawReq("PermissionRequest", 5, BASH_NPM));
    await p.permCount(1);
    const t = Date.now();
    p.hub.detach(t);
    p.hub.tick(t + 29_999);
    expect(p.hub.pending()).toHaveLength(1);
    p.hub.tick(t + 30_000);
    expect(await held.response).toMatch(/^HTTP\/1.1 204/);
    expect(p.perm[1]).toMatchObject({ kind: "resolved", by: "detached" });
  });

  it("held hooks do not count against the 32-connection cap", async () => {
    // Waiting requests (headers sent, body never) hold their slot for the
    // whole deadline; a long one keeps them open for the test.
    const p = await permEndpoint({ deadlineMs: 60_000 });
    p.hub.attach();
    const held = Array.from({ length: 16 }, (_, i) =>
      p.send(p.rawReq("PermissionRequest", 1, JSON.stringify({ tool_name: "Bash", tool_input: { i } }))),
    );
    await until("16 requests held", () => p.hub.pending().length === 16);
    expect(p.handler.connections()).toBe(0);
    // 32 waiting requests fill every slot while the 16 are held…
    const headersOnly = p.rawReq("Notification", 1, "", 10);
    const waiting = Array.from({ length: 32 }, () => p.send(headersOnly));
    let closed = 0;
    for (const w of waiting) w.response.then(() => closed++);
    await until("32 waiting connections counted", () => p.handler.connections() === 32);
    expect(closed).toBe(0);
    // …and the 33rd is dropped: closed with no reply.
    expect(await p.send(headersOnly).response).toBe("");
    expect(closed).toBe(0);
    expect(p.hub.pending()).toHaveLength(16);
    for (const w of [...waiting, ...held]) w.sock.destroy();
  });

  it("refuses what serde_json refuses with 400 and no event", async () => {
    const p = await permEndpoint();
    p.hub.attach();
    for (const event of ["Stop", "PermissionRequest"]) {
      for (const body of ['{"a":"\\ud800"}', '{"\\udc00":1}', '{"a":1e400}']) {
        expect(await p.send(p.rawReq(event, 1, body)).response).toMatch(/^HTTP\/1.1 400/);
      }
    }
    expect(p.status).toEqual([]);
    expect(p.perm).toEqual([]);
  });
});

describe("hook endpoint: the guard's question", () => {
  const post = async (port: number, body: string) => {
    const res = await fetch(`http://127.0.0.1:${port}/hook`, {
      method: "POST",
      headers: { authorization: "Bearer t", "x-gitwand-session": "7", "x-gitwand-event": "Guard" },
      body,
    });
    return [res.status, await res.text()];
  };

  it("prints the refusal, else 204; never a status event", async () => {
    const emit = vi.fn();
    const decide = vi.fn((_id: number, body: { tool_name: string }) => (body.tool_name === "Bash" ? '{"no":1}' : null));
    const server: Server = createServer(hooks.createDevHookHandler({ token: "t", emit, decide }));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const { port } = server.address() as AddressInfo;
      // Larger than a status may be: a Write carries the whole file.
      expect(await post(port, JSON.stringify({ tool_name: "Bash", x: "a".repeat(100_000) }))).toEqual([200, '{"no":1}']);
      expect(await post(port, '{"tool_name":"Read"}')).toEqual([204, ""]);
      expect((await post(port, "nope"))[0]).toBe(400);
      expect(decide).toHaveBeenCalledTimes(2);
      expect(decide.mock.calls[0][0]).toBe(7);
      expect(emit).not.toHaveBeenCalled();
    } finally {
      server.close();
    }
  });
});

describe("hook endpoint pre-check", () => {
  it("validates headers without reading, parsing or summarizing a body", () => {
    const headers = { authorization: "Bearer t", "x-gitwand-session": "4", "x-gitwand-event": "PermissionRequest" };
    const base = { method: "POST", path: "/hook", token: "t", remoteAddress: "127.0.0.1", headers };
    expect(devHookOutcome({ ...base, headersOnly: true })).toEqual({
      status: 204,
      event: { sessionId: 4, event: "PermissionRequest" },
    });
    expect(devHookOutcome({ ...base, headersOnly: true, headers: { ...headers, authorization: "Bearer x" } })).toEqual({
      status: 401,
    });
  });
});

describe("module boundaries", () => {
  it("keeps backend-agent out of the main chunk", () => {
    const backend = readFileSync(resolve(__dirname, "../utils/backend.ts"), "utf-8");
    expect(backend).not.toMatch(/backend-agent/);
  });
});
