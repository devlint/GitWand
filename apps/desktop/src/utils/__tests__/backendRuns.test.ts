/**
 * v4 background runs: the argument names each backend receives (Tauri camelCase
 * -> Rust snake_case) and the dev-server requests. The prompt travels in a POST
 * body, never in a URL.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const devFetch = vi.fn();
const tauriInvoke = vi.fn();
const devPtyStream = vi.fn();
let tauri = false;

const who = { name: "Jo", email: "jo@x", signingKey: null };
vi.mock("../backend", () => ({ commitIdentityFor: async () => who }));
vi.mock("../backend-core", () => ({
  isTauri: () => tauri,
  devFetch: (...args: unknown[]) => devFetch(...args),
  tauriInvoke: (...args: unknown[]) => tauriInvoke(...args),
  devPtyStream: (...args: unknown[]) => devPtyStream(...args),
  DEV_SERVER: "http://localhost:3001",
}));

const okRes = (json: unknown) => ({ ok: true, status: 200, json: async () => json });
const errRes = (status: number, json: unknown) => ({ ok: false, status, json: async () => json });

const opts = {
  taskPath: "/wt",
  agent: "claude" as const,
  prompt: "Fix the typo in README",
  level: "write" as const,
  maxTurns: 30,
  maxBudgetUsd: null,
  resume: null,
};

describe("run wrappers (dev:web)", () => {
  beforeEach(() => {
    vi.resetModules();
    devFetch.mockReset();
    tauriInvoke.mockReset();
    devPtyStream.mockReset();
    tauri = false;
  });

  it("runStart POSTs the prompt in the body, never in a URL, then attaches", async () => {
    devFetch.mockResolvedValue(okRes({ id: 7 }));
    devPtyStream.mockResolvedValue(7);
    const { runStart } = await import("../backend-runs");
    const onOutput = vi.fn();
    const onExit = vi.fn();
    await expect(runStart({ ...opts, onExit }, onOutput)).resolves.toBe(7);

    const [url, init] = devFetch.mock.calls[0];
    expect(url).toBe("http://localhost:3001/api/run-start");
    expect(url).not.toContain("typo");
    expect(init.method).toBe("POST");
    expect(JSON.parse(init.body)).toEqual({
      taskPath: "/wt",
      agent: "claude",
      prompt: "Fix the typo in README",
      level: "write",
      maxTurns: 30,
      maxBudgetUsd: null,
      resume: null,
      identity: who,
    });

    const [route, params, exit, out] = devPtyStream.mock.calls[0];
    expect(route).toBe("/api/terminal-attach");
    expect(String(params)).toBe("id=7");
    expect(exit).toBe(onExit);
    expect(out).toBe(onOutput);
  });

  it("runStart for Codex POSTs agent codex, no dollar limit, and the prompt in the body only", async () => {
    devFetch.mockResolvedValue(okRes({ id: 9 }));
    devPtyStream.mockResolvedValue(9);
    const { runStart } = await import("../backend-runs");
    await runStart({ ...opts, agent: "codex", maxBudgetUsd: null }, vi.fn());
    const [url, init] = devFetch.mock.calls[0];
    expect(url).toBe("http://localhost:3001/api/run-start");
    expect(url).not.toContain("typo");
    expect(JSON.parse(init.body)).toMatchObject({ agent: "codex", maxBudgetUsd: null, prompt: "Fix the typo in README" });
  });

  it("runStart for OpenCode POSTs agent opencode and the prompt in the body only", async () => {
    devFetch.mockResolvedValue(okRes({ id: 11 }));
    devPtyStream.mockResolvedValue(11);
    const { runStart } = await import("../backend-runs");
    await runStart({ ...opts, agent: "opencode", maxBudgetUsd: null }, vi.fn());
    const [url, init] = devFetch.mock.calls[0];
    expect(url).toBe("http://localhost:3001/api/run-start");
    expect(url).not.toContain("typo");
    expect(JSON.parse(init.body)).toMatchObject({ agent: "opencode", prompt: "Fix the typo in README" });
  });

  it("runStart rejects with the server's sentence and attaches nothing", async () => {
    devFetch.mockResolvedValue(errRes(400, { error: "Background runs work in a task's own worktree, not in the main checkout." }));
    const { runStart } = await import("../backend-runs");
    await expect(runStart(opts, vi.fn())).rejects.toThrow("own worktree");
    expect(devPtyStream).not.toHaveBeenCalled();
  });

  it("runSend and runStop POST their id", async () => {
    devFetch.mockResolvedValue(okRes({ ok: true }));
    const { runSend, runStop } = await import("../backend-runs");
    await runSend(3, "more");
    await runStop(3);
    expect(devFetch.mock.calls[0][0]).toBe("http://localhost:3001/api/run-send");
    expect(JSON.parse(devFetch.mock.calls[0][1].body)).toEqual({ id: 3, text: "more" });
    expect(devFetch.mock.calls[1][0]).toBe("http://localhost:3001/api/run-stop");
    expect(JSON.parse(devFetch.mock.calls[1][1].body)).toEqual({ id: 3 });
  });

  it("runSend surfaces an error body", async () => {
    devFetch.mockResolvedValue(errRes(409, { error: "the run has ended" }));
    const { runSend } = await import("../backend-runs");
    await expect(runSend(3, "x")).rejects.toThrow("the run has ended");
  });

  it("runAgentInfo GETs the agent", async () => {
    devFetch.mockResolvedValue(okRes({ installed: true, supported: true, login: "subscription", platformRefused: false }));
    const { runAgentInfo } = await import("../backend-runs");
    await expect(runAgentInfo("claude")).resolves.toEqual({ installed: true, supported: true, login: "subscription", platformRefused: false });
    expect(devFetch.mock.calls[0][0]).toBe("http://localhost:3001/api/run-agent-info?agent=claude");
    await runAgentInfo("codex");
    expect(devFetch.mock.calls[1][0]).toBe("http://localhost:3001/api/run-agent-info?agent=codex");
  });
});

describe("run wrappers (Tauri)", () => {
  beforeEach(() => {
    vi.resetModules();
    tauriInvoke.mockReset();
    tauri = true;
  });

  it("passes camelCase arguments", async () => {
    tauriInvoke.mockResolvedValue(undefined);
    const { runSend, runStop, runAgentInfo } = await import("../backend-runs");
    await runSend(4, "next");
    expect(tauriInvoke).toHaveBeenLastCalledWith("run_send", { id: 4, text: "next" });
    await runStop(4);
    expect(tauriInvoke).toHaveBeenLastCalledWith("run_stop", { id: 4 });
    await runAgentInfo("claude");
    expect(tauriInvoke).toHaveBeenLastCalledWith("run_agent_info", { agent: "claude" });
  });
});
