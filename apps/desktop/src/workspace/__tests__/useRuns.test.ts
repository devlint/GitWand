import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
}));

import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { routeOutput } from "../../composables/terminalOutput";
import { createRunRecords } from "../runRecords";
import { useRuns, __resetRunsForTests } from "../useRuns";
import type { RunStartOptions } from "../../utils/backend-runs";

const dir = join(__dirname, "..", "runReaders", "__fixtures__", "claude");
const lines = (name: string) => readFileSync(join(dir, `${name}.jsonl`), "utf8").split("\n").filter(Boolean);

function mem() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
}

let push: (chunk: string) => void;
let exit: (code: number | null) => void;
let started: RunStartOptions | null;
let nextId = 10;

function setup() {
  const sessions = useTerminalSessions();
  const records = createRunRecords({ local: mem(), session: mem(), now: Date.now });
  const applyStatus = vi.fn();
  const send = vi.fn(async () => {});
  const stop = vi.fn(async () => {});
  const start = vi.fn(async (o: RunStartOptions, onOutput: (c: string) => void) => {
    started = o;
    push = onOutput;
    exit = (code) => o.onExit?.(code);
    return nextId++;
  });
  const runs = useRuns({ start, send, stop, sessions, records, applyStatus });
  return { sessions, records, applyStatus, send, stop, start, runs };
}

const opts = { scope: "/t", agent: "claude" as const, taskPath: "/t", prompt: "Reply with the single word one.", level: "write" as const, maxTurns: 30, maxBudgetUsd: null };
const feed = (name: string) => lines(name).forEach((l) => push(l + "\n"));

beforeEach(() => {
  __resetForTests();
  __resetRunsForTests();
  started = null;
});

describe("useRuns", () => {
  it("steps and status from a fixture, and the record", async () => {
    const { runs, applyStatus, records } = setup();
    const tab = await runs.startRun(opts);
    expect(tab).toMatchObject({ type: "run", agentSeen: "claude", readOnly: true, title: "Reply with the single word one." });
    expect(started).toMatchObject({ taskPath: "/t", level: "write", maxTurns: 30, resume: null });
    feed("allow-deny");
    const st = runs.stateOf("/t", tab);
    expect(st.steps.filter((s) => s.kind === "tool")).toHaveLength(2);
    expect(st.lastEnd).toMatchObject({ outcome: "done", turns: 3 });
    const readings = applyStatus.mock.calls.map((c) => c[2]);
    expect(readings[0]).toBe("activity");
    expect(readings).toContain("end");
    expect(readings[readings.length - 1]).toBe("end");
    expect(applyStatus.mock.calls.every((c) => c[0] === "/t" && c[1] === tab.id && c[4] === false)).toBe(true);
    const rec = records.recordForSession(tab.sessionId)!;
    expect(rec).toMatchObject({ turns: 3, taskPath: "/t", level: "write" });
    expect(rec.agentSessionId).toMatch(/^00000000/);
  });

  it("a tool result keeps blocked while a request of the session still waits on a card", async () => {
    const { applyStatus } = setup();
    const waiting = new Set<number>();
    const runs = useRuns({ start: vi.fn(async (o: RunStartOptions, onOutput: (c: string) => void) => {
      push = onOutput;
      return nextId++;
    }), send: vi.fn(), stop: vi.fn(), sessions: useTerminalSessions(), records: createRunRecords({ local: mem(), session: mem(), now: Date.now }), applyStatus, hasPendingRequest: (id) => waiting.has(id) });
    const tab = await runs.startRun(opts);
    waiting.add(tab.sessionId);
    feed("allow-deny");
    let readings = applyStatus.mock.calls.map((c) => c[2]);
    expect(readings).not.toContain("toolDone");
    expect(readings).toContain("activity");
    // once no request waits, a tool result clears blocked again
    waiting.clear();
    applyStatus.mockClear();
    feed("allow-deny");
    readings = applyStatus.mock.calls.map((c) => c[2]);
    expect(readings).toContain("toolDone");
  });

  it("an OpenCode usage after the limit's end fills that end and the record", async () => {
    const { runs, records } = setup();
    const tab = await runs.startRun({ ...opts, agent: "opencode" });
    const oc = join(__dirname, "..", "runReaders", "__fixtures__", "opencode", "limit.jsonl");
    readFileSync(oc, "utf8").split("\n").filter(Boolean).forEach((l) => push(l + "\n"));
    const usage = { sessionID: "ses_FixtureSession000000000001", cost: 0.42, tokens: { input: 1000, output: 200, reasoning: 0, cache: { read: 10, write: 5 } } };
    push(JSON.stringify({ type: "session.usage.updated", data: usage }) + "\n");
    const st = runs.stateOf("/t", tab);
    expect(st.steps.filter((s) => s.kind === "end")).toHaveLength(1);
    expect(st.lastEnd).toMatchObject({ outcome: "limit-turns", costUsd: 0.42, tokens: { input: 1000, output: 200, cacheRead: 10, cacheWrite: 5 } });
    expect(records.recordForSession(tab.sessionId)).toMatchObject({ costUsd: 0.42 });
  });

  it("a chunk split mid-line is joined", async () => {
    const { runs } = setup();
    const tab = await runs.startRun(opts);
    const l = lines("max-turns").join("\n") + "\n";
    const mid = Math.floor(l.length / 2);
    push(l.slice(0, mid));
    push(l.slice(mid));
    expect(runs.stateOf("/t", tab).lastEnd).toMatchObject({ outcome: "limit-turns" });
  });

  it("a replay notifies nothing: it is passed as replay", async () => {
    const { sessions, runs, applyStatus } = setup();
    const tab = await sessions.openTab("/t", "/t", (id, c) => routeOutput(id, c), { type: "run", agent: "claude", spawn: async () => 77 });
    for (const l of lines("allow-deny")) routeOutput(tab.id, l + "\n", true);
    runs.ensureFed("/t", tab);
    expect(applyStatus).toHaveBeenCalled();
    expect(applyStatus.mock.calls.every((c) => c[4] === true)).toBe(true);
    expect(runs.stateOf("/t", tab).steps.length).toBeGreaterThan(0);
    // fed once only
    runs.ensureFed("/t", tab);
    const n = runs.stateOf("/t", tab).steps.length;
    runs.ensureFed("/t", tab);
    expect(runs.stateOf("/t", tab).steps.length).toBe(n);
  });

  it("the first line of a replay that starts mid-line is a cut notice", async () => {
    const { sessions, runs } = setup();
    const tab = await sessions.openTab("/t", "/t", (id, c) => routeOutput(id, c), { type: "run", agent: "claude", spawn: async () => 78 });
    for (const l of lines("cut-start")) routeOutput(tab.id, l + "\n", true);
    runs.ensureFed("/t", tab);
    expect(runs.stateOf("/t", tab).steps[0]).toMatchObject({ kind: "notice", code: "cut" });
  });

  it("stop gives stopped", async () => {
    const { runs, stop, records } = setup();
    const tab = await runs.startRun(opts);
    feed("crash");
    await runs.stopRun(tab);
    expect(stop).toHaveBeenCalledWith(tab.sessionId);
    exit(null);
    const rec = records.recordForSession(tab.sessionId)!;
    expect(rec.outcome).toBe("stopped");
    expect(rec.endedAt).not.toBeNull();
    expect(tab.alive).toBe(false);
    // a stopped run is not a crash
    expect(runs.stateOf("/t", tab).steps.some((s) => s.kind === "notice" && s.code === "crashed")).toBe(false);
  });

  it("an exit without a result is crashed, with a notice", async () => {
    const { runs, records } = setup();
    const tab = await runs.startRun(opts);
    feed("crash");
    exit(1);
    expect(records.recordForSession(tab.sessionId)!.outcome).toBe("crashed");
    expect(runs.stateOf("/t", tab).steps.some((s) => s.kind === "notice" && s.code === "crashed")).toBe(true);
    // the stderr line came through as its own notice
    expect(runs.stateOf("/t", tab).steps.some((s) => s.kind === "notice" && s.code === "stderr")).toBe(true);
  });

  it("a clean exit after a result keeps the result's outcome", async () => {
    const { runs, records } = setup();
    const tab = await runs.startRun(opts);
    feed("max-turns");
    exit(0);
    expect(records.recordForSession(tab.sessionId)!.outcome).toBe("limit-turns");
  });

  it("the final line without a newline is read at exit", async () => {
    const { runs } = setup();
    const tab = await runs.startRun(opts);
    const all = lines("max-turns");
    const last = all[all.length - 1];
    lines("max-turns").slice(0, -1).forEach((l) => push(l + "\n"));
    push(last);
    expect(runs.stateOf("/t", tab).lastEnd).toBeNull();
    exit(0);
    expect(runs.stateOf("/t", tab).lastEnd).not.toBeNull();
  });

  it("a follow-up is refused while working, sent at your turn", async () => {
    const { runs, send } = setup();
    const tab = await runs.startRun(opts);
    tab.status = "working";
    await expect(runs.sendFollowUp(tab, "more")).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    tab.status = "yourTurn";
    await runs.sendFollowUp(tab, "more");
    expect(send).toHaveBeenCalledWith(tab.sessionId, "more");
    exit(0);
    await expect(runs.sendFollowUp(tab, "later")).rejects.toThrow();
  });

  it("the instruction shows once: the stream's echo is the only user step", async () => {
    const { runs } = setup();
    const tab = await runs.startRun({ ...opts, prompt: "Reply with the single word one." });
    expect(runs.stateOf("/t", tab).steps).toEqual([]);
    feed("follow-up");
    const users = runs.stateOf("/t", tab).steps.filter((s) => s.kind === "message" && s.role === "user");
    expect(users.map((u) => u.kind === "message" && u.text)).toEqual(["Reply with the single word one.", "Now reply with the single word two."]);
    // init repeats each turn: its notices are not duplicated
    const modes = runs.stateOf("/t", tab).steps.filter((s) => s.kind === "notice" && s.code === "mode");
    expect(modes.length).toBeLessThanOrEqual(1);
  });

  it("an adopted run tab with no record gets one from its first start", async () => {
    const { sessions, runs, records } = setup();
    const tab = await sessions.openTab("/t", "/t", (id, c) => routeOutput(id, c), { type: "run", agent: "claude", spawn: async () => 90 });
    runs.ensureFed("/t", tab);
    feed0(tab.id, "allow-deny");
    expect(records.recordForSession(90)).toMatchObject({ taskPath: "/t", agent: "claude" });
  });

  it("a run records the origin it is started with", async () => {
    const { runs, records } = setup();
    const origin = { kind: "action" as const, key: "fix-ci", source: "builtin" as const, name: "Fix the CI" };
    const tab = await runs.startRun({ ...opts, origin });
    expect(records.recordForSession(tab.sessionId)!.origin).toEqual(origin);
  });

  it("a run started with no origin records null", async () => {
    const { runs, records } = setup();
    const tab = await runs.startRun(opts);
    expect(records.recordForSession(tab.sessionId)!.origin).toBeNull();
  });

  it("a resumed run inherits the origin of the run it resumes, whatever origin it is given", async () => {
    const { runs, records } = setup();
    const origin = { kind: "action" as const, key: "fix-ci", source: "builtin" as const, name: "Fix the CI" };
    const earlier = records.add({ taskPath: "/t", agent: "claude", title: "old", level: "read", maxTurns: 5, maxBudgetUsd: 1, startedAt: Date.now() - 1000, agentSessionId: "abc-12345678", endedAt: 1, outcome: "done", turns: 1, costUsd: null, dismissed: false, origin });
    const tab = await runs.startRun({ ...opts, level: "read", resumeOf: earlier, origin: null });
    expect(records.recordForSession(tab.sessionId)!.origin).toEqual(origin);
    const plain = records.add({ taskPath: "/t", agent: "claude", title: "old", level: "read", maxTurns: 5, maxBudgetUsd: 1, startedAt: Date.now() - 1000, agentSessionId: "abc-12345678", endedAt: 1, outcome: "done", turns: 1, costUsd: null, dismissed: false, origin: null });
    const tab2 = await runs.startRun({ ...opts, level: "read", resumeOf: plain, origin });
    expect(records.recordForSession(tab2.sessionId)!.origin).toBeNull();
  });

  it("a resumed run passes the earlier Claude session id and stores a new record", async () => {
    const { runs, records } = setup();
    const earlier = records.add({ taskPath: "/t", agent: "claude", title: "old", level: "read", maxTurns: 5, maxBudgetUsd: 1, startedAt: Date.now() - 1000, agentSessionId: "abc-12345678", endedAt: 1, outcome: "done", turns: 1, costUsd: null, dismissed: false, origin: null });
    const tab = await runs.startRun({ ...opts, level: "read", resumeOf: earlier });
    expect(started?.resume).toBe("abc-12345678");
    const rec = records.recordForSession(tab.sessionId)!;
    expect(rec.id).not.toBe(earlier.id);
    expect(rec.agentSessionId).toBe("abc-12345678");
  });

  it("closing a tab is the registry's: the feed is dropped with it", async () => {
    const { runs, sessions } = setup();
    const tab = await runs.startRun(opts);
    await sessions.closeTab("/t", tab.id);
    expect(() => push(lines("max-turns")[0] + "\n")).not.toThrow();
  });

  it("closing a live run's tab records it as stopped", async () => {
    const { runs, sessions, records } = setup();
    const tab = await runs.startRun(opts);
    runs.ensureFed("/t", tab);
    feed("allow-deny");
    const sid = tab.sessionId;
    expect(records.recordForSession(sid)!.endedAt).toBeNull();
    await sessions.closeTab("/t", tab.id);
    expect(records.recordForSession(sid)).toMatchObject({ outcome: "stopped" });
    expect(records.recordForSession(sid)!.endedAt).not.toBeNull();
  });
});

describe("useRuns: Codex", () => {
  const codexDir = join(__dirname, "..", "runReaders", "__fixtures__", "codex");
  const codexLines = (name: string) => readFileSync(join(codexDir, `${name}.jsonl`), "utf8").split("\n").filter(Boolean);
  const copts = { ...opts, agent: "codex" as const, level: "read" as const };

  it("a Codex run reads its stream with the Codex reader, through two turns", async () => {
    const { runs, applyStatus, records } = setup();
    const tab = await runs.startRun(copts);
    expect(tab).toMatchObject({ type: "run", agentSeen: "codex" });
    expect(started).toMatchObject({ agent: "codex" });
    codexLines("follow-up").forEach((l) => push(l + "\n"));
    const st = runs.stateOf("/t", tab);
    expect(st.agent).toBe("codex");
    expect(st.steps.filter((s) => s.kind === "message" && s.role === "user")).toHaveLength(2);
    expect(applyStatus.mock.calls.filter((c) => c[2] === "end")).toHaveLength(2);
    expect(records.recordForSession(tab.sessionId)).toMatchObject({ agent: "codex", agentSessionId: "00000000-0000-4000-8000-000000000001" });
  });

  it("the tab stays alive across turns and takes a follow-up at your turn", async () => {
    const { runs, send } = setup();
    const tab = await runs.startRun(copts);
    codexLines("follow-up").forEach((l) => push(l + "\n"));
    expect(tab.alive).toBe(true);
    tab.status = "yourTurn";
    await runs.sendFollowUp(tab, "more");
    expect(send).toHaveBeenCalledWith(tab.sessionId, "more");
  });

  it("a limit marker gives your turn (an end), not an exit", async () => {
    const { runs, applyStatus } = setup();
    const tab = await runs.startRun(copts);
    codexLines("limit-marker").forEach((l) => push(l + "\n"));
    expect(applyStatus.mock.calls[applyStatus.mock.calls.length - 1][2]).toBe("end");
    expect(tab.alive).toBe(true);
    expect(runs.stateOf("/t", tab).lastEnd).toMatchObject({ outcome: "limit-steps" });
  });

  it("a Codex start sends no budget, whatever the form held", async () => {
    const { runs, records } = setup();
    const tab = await runs.startRun({ ...copts, maxBudgetUsd: 2 });
    expect(started?.maxBudgetUsd).toBeNull();
    expect(records.recordForSession(tab.sessionId)!.maxBudgetUsd).toBeNull();
  });

  it("resuming with a Claude record is refused for Codex", async () => {
    const { runs, records } = setup();
    const earlier = records.add({ taskPath: "/t", agent: "claude", title: "old", level: "read", maxTurns: 5, maxBudgetUsd: 1, startedAt: Date.now() - 1000, agentSessionId: "abc-12345678", endedAt: 1, outcome: "done", turns: 1, costUsd: null, dismissed: false, origin: null });
    await expect(runs.startRun({ ...copts, resumeOf: earlier })).rejects.toThrow("another agent");
  });

  it("resuming a Codex record passes its thread id", async () => {
    const { runs, records } = setup();
    const earlier = records.add({ taskPath: "/t", agent: "codex", title: "old", level: "read", maxTurns: 5, maxBudgetUsd: null, startedAt: Date.now() - 1000, agentSessionId: "00000000-0000-4000-8000-000000000001", endedAt: 1, outcome: "done", turns: null, costUsd: null, dismissed: false, origin: null });
    await runs.startRun({ ...copts, resumeOf: earlier });
    expect(started?.resume).toBe("00000000-0000-4000-8000-000000000001");
  });

  it("a state made before its record takes the record's level and limits", async () => {
    const { sessions, runs, records } = setup();
    // The workspace may feed the tab before startRun adds its record: the defaults are "read" and 30.
    const tab = await sessions.openTab("/t", "/t", (id, c) => routeOutput(id, c), { type: "run", agent: "codex", spawn: async () => 92 });
    runs.ensureFed("/t", tab);
    expect(runs.stateOf("/t", tab)).toMatchObject({ level: "read", maxTurns: 30 });
    const rec = records.add({ taskPath: "/t", agent: "codex", title: "x", level: "write", maxTurns: 3, maxBudgetUsd: null, startedAt: Date.now(), agentSessionId: null, endedAt: null, outcome: null, turns: null, costUsd: null, dismissed: false, origin: null });
    records.linkSession(92, rec.id);
    for (const l of codexLines("write-edit")) routeOutput(tab.id, l + "\n");
    expect(runs.stateOf("/t", tab)).toMatchObject({ level: "write", levelKnown: true, maxTurns: 3 });
  });

  it("an adopted Codex tab gets a record with agent codex and an unknown level", async () => {
    const { sessions, runs, records } = setup();
    const tab = await sessions.openTab("/t", "/t", (id, c) => routeOutput(id, c), { type: "run", agent: "codex", spawn: async () => 91 });
    runs.ensureFed("/t", tab);
    for (const l of codexLines("spike-read-only")) routeOutput(tab.id, l + "\n");
    expect(records.recordForSession(91)).toMatchObject({ taskPath: "/t", agent: "codex" });
    expect(runs.stateOf("/t", tab)).toMatchObject({ agent: "codex", levelKnown: false });
  });
});

describe("useRuns, Vibe and OpenCode", () => {
  const fx = (agent: string, name: string) =>
    readFileSync(join(__dirname, "..", "runReaders", "__fixtures__", agent, `${name}.jsonl`), "utf8").split("\n").filter(Boolean);
  const vopts = { ...opts, agent: "vibe" as const };
  const oopts = { ...opts, agent: "opencode" as const };

  it("a Vibe run: one user step per turn from the stream, the fixed uuid, the tab alive", async () => {
    const { runs, records } = setup();
    const tab = await runs.startRun(vopts);
    expect(tab).toMatchObject({ type: "run", agentSeen: "vibe" });
    fx("vibe", "write-run").forEach((l) => push(l + "\n"));
    const st = runs.stateOf("/t", tab);
    expect(st.agent).toBe("vibe");
    expect(st.steps.filter((s) => s.kind === "message" && s.role === "user")).toHaveLength(1);
    expect(records.recordForSession(tab.sessionId)!.agentSessionId).toBe("00000000-0000-4000-8000-000000000001");
    expect(tab.alive).toBe(true);
  });

  it("a Vibe turn exit (the stream's turn-exit line) keeps the tab alive and takes a follow-up", async () => {
    const { runs, send } = setup();
    const tab = await runs.startRun(vopts);
    const stream = fx("vibe", "write-run");
    expect(stream[stream.length - 1]).toContain("gitwand/turn-exit");
    stream.forEach((l) => push(l + "\n"));
    expect(tab.alive).toBe(true);
    expect(runs.stateOf("/t", tab).lastEnd).not.toBeNull();
    tab.status = "yourTurn";
    await runs.sendFollowUp(tab, "more");
    expect(send).toHaveBeenCalledWith(tab.sessionId, "more");
  });

  it("an OpenCode run reaches your turn at the end, with the session id recorded", async () => {
    const { runs, records, applyStatus } = setup();
    const tab = await runs.startRun(oopts);
    fx("opencode", "write-run").forEach((l) => push(l + "\n"));
    expect(applyStatus.mock.calls[applyStatus.mock.calls.length - 1][2]).toBe("end");
    expect(tab.alive).toBe(true);
    expect(records.recordForSession(tab.sessionId)!.agentSessionId).toBe("ses_FixtureSession000000000001");
  });

  it("an OpenCode record keeps the cost the usage item filled in", async () => {
    const { runs, records } = setup();
    const tab = await runs.startRun(oopts);
    fx("opencode", "write-run")
      .map((l) => (l.includes("session.usage.updated") ? l.replace('"cost":0}}', '"cost":0.42}}') : l))
      .forEach((l) => push(l + "\n"));
    const st = runs.stateOf("/t", tab);
    expect(st.lastEnd?.costUsd).toBe(0.42);
    expect(records.recordForSession(tab.sessionId)!.costUsd).toBe(0.42);
  });

  it("OpenCode sends no budget, Vibe keeps it", async () => {
    const { runs, records } = setup();
    started = null as RunStartOptions | null;
    const t1 = await runs.startRun({ ...oopts, maxBudgetUsd: 2 });
    expect(started?.maxBudgetUsd).toBeNull();
    expect(records.recordForSession(t1.sessionId)!.maxBudgetUsd).toBeNull();
    started = null as RunStartOptions | null;
    const t2 = await runs.startRun({ ...vopts, maxBudgetUsd: 2 });
    expect(started?.maxBudgetUsd).toBe(2);
    expect(records.recordForSession(t2.sessionId)!.maxBudgetUsd).toBe(2);
  });

  it("an adopted Vibe tab has an unknown level", async () => {
    const { sessions, runs, records } = setup();
    const tab = await sessions.openTab("/t", "/t", (id, c) => routeOutput(id, c), { type: "run", agent: "vibe", spawn: async () => 93 });
    runs.ensureFed("/t", tab);
    for (const l of fx("vibe", "write-run")) routeOutput(tab.id, l + "\n");
    expect(records.recordForSession(93)).toMatchObject({ agent: "vibe" });
    expect(runs.stateOf("/t", tab)).toMatchObject({ agent: "vibe", levelKnown: false });
  });

  it("a Codex record cannot resume as OpenCode", async () => {
    const { runs, records } = setup();
    const earlier = records.add({ taskPath: "/t", agent: "codex", title: "old", level: "read", maxTurns: 5, maxBudgetUsd: null, startedAt: Date.now() - 1000, agentSessionId: "00000000-0000-4000-8000-000000000001", endedAt: 1, outcome: "done", turns: null, costUsd: null, dismissed: false, origin: null });
    await expect(runs.startRun({ ...oopts, resumeOf: earlier })).rejects.toThrow("another agent");
  });
});

function feed0(tabId: number, name: string) {
  for (const l of lines(name)) routeOutput(tabId, l + "\n");
}
