/**
 * The dev-server's mirror of the hook endpoint and of the Claude hooks
 * install. Temp directories only: the real ~/.claude is never touched.
 */
import { describe, it, expect, afterEach, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { normalizeAgentHook, onAgentHook } from "../utils/backend-agent";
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
    onmessage: ((m: { data: string }) => void) | null = null;
    listeners: Record<string, (m: { data: string }) => void> = {};
    closed = false;
    constructor(public url: string) {
      FakeSource.last = this;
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
  }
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

describe("module boundaries", () => {
  it("keeps backend-agent out of the main chunk", () => {
    const backend = readFileSync(resolve(__dirname, "../utils/backend.ts"), "utf-8");
    expect(backend).not.toMatch(/backend-agent/);
  });
});
