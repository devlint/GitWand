import { describe, expect, it, vi } from "vitest";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import en from "../../locales/workspace/en";
import type { RepoActionFile, RepoActionListing } from "../../utils/backend-actions";
import type { RunAgentInfo, RunLevel } from "../../utils/backend-runs";
import type { TrustState } from "../actionTrust";
import type { ResolveDeps } from "../actionResolve";
import { buildBots, type BotEntry } from "../botCatalog";
import type { BotEnable } from "../botStore";
import { ciEventId, launchBot, type BotLaunchDeps, type CiEvent } from "../botLaunch";
import type { RunStartRequest } from "../runLaunch";
import type { Task } from "../useTasks";

const ROOT = "/r";
const TASK: Task = {
  repoPath: "/r", path: "/r/t", branch: "feat/x", head: "abc123", isMain: false, isLocked: false,
  error: null, id: "t1", name: "My task", owned: true, dismissedPr: null,
};
const EV: CiEvent = {
  prNumber: 7,
  prUrl: "https://github.com/o/r/pull/7",
  headSha: "abc123",
  failed: [{ name: "build", conclusion: "FAILURE", url: "https://ci.example/build/1" }],
};
const SUB: RunAgentInfo = { installed: true, supported: true, login: "subscription", platformRefused: false };
const API: RunAgentInfo = { ...SUB, login: "apiKey" };

const file = (name: string, text: string): RepoActionFile => ({ name, size: text.length, hash: `h-${name}:${text}`, text, error: null });
const listing = (files: RepoActionFile[]): RepoActionListing => ({ repoRoot: ROOT, files, truncated: false });

/** One Bot built by the real catalog; `ready` trusts the repository Actions, `enabled` the Bot at `level`. */
function bot(o: { action: string; actions?: RepoActionFile[]; ready?: boolean; enabled?: boolean; level?: RunLevel }): BotEntry {
  const botFile = file("fixer.md", `---\nname: CI fixer\non: ci-failed\naction: ${o.action}\n---\n`);
  const actions = o.actions ?? [];
  const actionId = actions.length > 0 ? `file:${actions[0].name}:${actions[0].hash}` : `builtin:${o.action}`;
  const trusted = [["bots/fixer.md", botFile.hash!], ...(o.ready === false ? [] : actions.map((a) => [a.name, a.hash!]))];
  const enabled: BotEnable | null = o.enabled === false
    ? null
    : { level: o.level ?? "read", botHash: botFile.hash!, actionId, trigger: "ci-failed", name: "fixer", at: 1 };
  const [entry] = buildBots({
    repoRoot: ROOT,
    bots: listing([botFile]),
    actions: listing(actions),
    trust: { state: (_r: string, n: string, h: string): TrustState => (trusted.some(([tn, th]) => tn === n && th === h) ? "trusted" : "untrusted") },
    store: { enabled: () => enabled, runsToday: () => 0 },
    builtinText: (k) => en[k],
  });
  return entry;
}

const TAB = { id: "tab-1", sessionId: "s-1" } as unknown as TerminalTab;

function setup(o: { info?: RunAgentInfo; start?: () => Promise<TerminalTab>; busy?: () => "activeRun" | "liveSession" | null } = {}) {
  const resolve = {
    taskChanges: vi.fn(async () => {
      throw new Error("not used");
    }),
    isGithub: vi.fn(async () => true),
    branchPr: vi.fn(async () => null),
    checks: vi.fn(async () => []),
    comments: vi.fn(async () => []),
    jobLogTail: vi.fn(async () => ({ text: "", truncated: false })),
  };
  const deps = {
    resolve: resolve as unknown as ResolveDeps,
    agentInfo: vi.fn(async () => o.info ?? SUB),
    settings: vi.fn(() => ({ runMaxTurns: 30, runMaxBudgetUsd: 5 })),
    busy: vi.fn(o.busy ?? (() => null)),
    start: vi.fn(o.start ?? (async (_t: Task, _r: RunStartRequest) => TAB)),
  };
  return { deps, resolve, run: (b: BotEntry, level: RunLevel = "read") => launchBot(TASK, b, level, EV, deps as unknown as BotLaunchDeps) };
}
const sent = (deps: ReturnType<typeof setup>["deps"]): RunStartRequest => deps.start.mock.calls[0][1] as RunStartRequest;

describe("ciEventId", () => {
  it("is the PR URL and head sha", () => {
    expect(ciEventId(EV)).toBe("ci-failed:https://github.com/o/r/pull/7@abc123");
  });
});

describe("launchBot", () => {
  it("the built-in fix-ci at read: no PR or checks read, the enabled level, the settings' turns, the bot origin", async () => {
    const { deps, resolve, run } = setup();
    const b = bot({ action: "fix-ci", level: "read" });
    expect(b.state).toBe("on");
    const got = await run(b, "read");
    expect(got).toEqual({ ok: true, tab: TAB });
    expect(resolve.branchPr).not.toHaveBeenCalled();
    expect(resolve.checks).not.toHaveBeenCalled();
    expect(deps.agentInfo).toHaveBeenCalledWith("claude");
    expect(deps.start).toHaveBeenCalledTimes(1);
    expect(deps.start.mock.calls[0][0]).toBe(TASK);
    const req = sent(deps);
    expect(req).toMatchObject({ level: "read", agent: "claude", maxTurns: 30, maxBudgetUsd: null, resumeOf: null });
    expect(req.origin).toEqual({
      kind: "bot", bot: "fixer.md", botName: "CI fixer", trigger: "ci-failed", actionKey: "fix-ci",
      prUrl: "https://github.com/o/r/pull/7", prNumber: 7, eventId: "ci-failed:https://github.com/o/r/pull/7@abc123",
    });
    expect(req.prompt).toContain("- build (FAILURE) https://ci.example/build/1");
  });

  it("a repository Action's agent and turns are used", async () => {
    const { deps, run } = setup();
    const b = bot({ action: "v", actions: [file("v.md", "---\nagent: vibe\nmaxTurns: 12\n---\nfix {failingChecks}")], level: "write" });
    expect(b.state).toBe("on");
    expect(await run(b, "write")).toEqual({ ok: true, tab: TAB });
    expect(deps.agentInfo).toHaveBeenCalledWith("vibe");
    expect(sent(deps)).toMatchObject({ agent: "vibe", maxTurns: 12, level: "write" });
    expect(sent(deps).origin).toMatchObject({ actionKey: "v" });
  });

  it("a repository Action that is not ready: refused, nothing started", async () => {
    const { deps, run } = setup();
    const b = bot({ action: "v", actions: [file("v.md", "fix {failingChecks}")], level: "read" });
    // As if read while on, then the trust went (the catalog would read it changed).
    const stale: BotEntry = { ...b, state: "on", level: "read", action: { ...b.action!, state: "untrusted" } };
    const got = await run(stale);
    expect(got).toEqual({ ok: false, reason: en["action.refuseNotTrusted"] });
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.agentInfo).not.toHaveBeenCalled();
  });

  it("a Bot that is not on: refused with its state, nothing started", async () => {
    const { deps, run } = setup();
    const got = await run(bot({ action: "fix-ci", enabled: false }));
    expect(got).toEqual({ ok: false, reason: en["bot.state.off"] });
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("no failing check: the resolve refusal's sentence", async () => {
    const { deps } = setup();
    const got = await launchBot(TASK, bot({ action: "fix-ci" }), "read", { ...EV, failed: [] }, deps as unknown as BotLaunchDeps);
    expect(got).toEqual({ ok: false, reason: "This task's pull request has no failing check." });
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("an agent not installed: the run.notInstalled sentence, nothing started", async () => {
    const { deps, run } = setup({ info: { ...SUB, installed: false } });
    const got = await run(bot({ action: "fix-ci" }));
    expect(got).toEqual({ ok: false, reason: "Claude Code is not installed. Install it, then try again." });
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("an API key login carries the settings' dollar limit; a subscription none", async () => {
    const a = setup({ info: API });
    await a.run(bot({ action: "fix-ci" }));
    expect(sent(a.deps).maxBudgetUsd).toBe(5);
    const s = setup({ info: SUB });
    await s.run(bot({ action: "fix-ci" }));
    expect(sent(s.deps).maxBudgetUsd).toBeNull();
  });

  it("launched at another level than the enabled one: refused, nothing started", async () => {
    const { deps, run } = setup();
    const got = await run(bot({ action: "fix-ci", level: "read" }), "write");
    expect(got).toEqual({ ok: false, reason: en["bot.state.changed"] });
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.agentInfo).not.toHaveBeenCalled();
  });

  it("a repository Action suggesting write runs at read when the Bot is enabled at read", async () => {
    const { deps, run } = setup();
    const b = bot({ action: "w", actions: [file("w.md", "---\nlevel: write\n---\nfix {failingChecks}")], level: "read" });
    expect(b.state).toBe("on");
    expect(b.action!.level).toBe("write");
    expect(await run(b, "read")).toEqual({ ok: true, tab: TAB });
    expect(sent(deps).level).toBe("read");
  });

  it("an Action naming an agent this version does not know: its sentence, nothing started", async () => {
    const { deps, run } = setup();
    const b = bot({ action: "fix-ci" });
    const got = await run({ ...b, action: { ...b.action!, unknownAgent: "gemini" } });
    expect(got).toEqual({ ok: false, reason: "gemini is not installed. Install it, then try again." });
    expect(deps.start).not.toHaveBeenCalled();
    expect(deps.agentInfo).not.toHaveBeenCalled();
  });

  it("an Action passing PR comments: refused even if read on, nothing resolved or started", async () => {
    const { deps, resolve, run } = setup();
    const b = bot({ action: "v", actions: [file("v.md", "fix {failingChecks} and {prComments}")], level: "read" });
    expect(b.state).toBe("unsupported");
    // As if the catalog had read it on: launchBot still refuses.
    const forced: BotEntry = { ...b, state: "on", level: "read", blockedVariable: null, action: { ...b.action!, state: "ready" } };
    const got = await run(forced);
    expect(got).toEqual({ ok: false, reason: en["bot.unsupportedVariable"].replace("{0}", "{prComments}") });
    expect(resolve.comments).not.toHaveBeenCalled();
    expect(deps.agentInfo).not.toHaveBeenCalled();
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("the built-in address-review-comments: refused, nothing started", async () => {
    const { deps, run } = setup();
    const b = bot({ action: "address-review-comments" });
    expect(b.state).toBe("unsupported");
    const got = await run({ ...b, state: "on", level: "read" });
    expect(got).toEqual({ ok: false, reason: en["bot.unsupportedVariable"].replace("{0}", "{prComments}") });
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("a session opened while the instruction resolved: busy, read after the resolve, nothing started", async () => {
    let open = false;
    const { deps, resolve, run } = setup({ busy: () => (open ? "liveSession" : null) });
    // The log excerpt read takes a while; a person opens an agent session meanwhile.
    resolve.jobLogTail.mockImplementation(async () => {
      open = true;
      return { text: "boom", truncated: false };
    });
    const b = bot({ action: "fix-ci" });
    const got = await launchBot(TASK, b, "read", { ...EV, failed: [{ name: "build", conclusion: "FAILURE", url: "https://github.com/o/r/actions/runs/1/job/2" }] }, deps as unknown as BotLaunchDeps);
    expect(got).toEqual({ ok: false, busy: "liveSession" });
    expect(resolve.jobLogTail).toHaveBeenCalled();
    expect(deps.busy).toHaveBeenCalledWith(TASK);
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("a run started meanwhile: busy activeRun, nothing started", async () => {
    const { deps, run } = setup({ busy: () => "activeRun" });
    expect(await run(bot({ action: "fix-ci" }))).toEqual({ ok: false, busy: "activeRun" });
    expect(deps.start).not.toHaveBeenCalled();
  });

  it("start throwing: its message", async () => {
    const { run } = setup({
      start: async () => {
        throw new Error("spawn failed");
      },
    });
    expect(await run(bot({ action: "fix-ci" }))).toEqual({ ok: false, reason: "spawn failed" });
  });
});
