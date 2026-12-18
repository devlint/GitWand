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

const opts = { scope: "/t", taskPath: "/t", prompt: "Reply with the single word one.", level: "write" as const, maxTurns: 30, maxBudgetUsd: null };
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
    expect(rec.claudeSessionId).toMatch(/^00000000/);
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

  it("a resumed run passes the earlier Claude session id and stores a new record", async () => {
    const { runs, records } = setup();
    const earlier = records.add({ taskPath: "/t", agent: "claude", title: "old", level: "read", maxTurns: 5, maxBudgetUsd: 1, startedAt: Date.now() - 1000, claudeSessionId: "abc-12345678", endedAt: 1, outcome: "done", turns: 1, costUsd: null, dismissed: false });
    const tab = await runs.startRun({ ...opts, level: "read", resumeOf: earlier });
    expect(started?.resume).toBe("abc-12345678");
    const rec = records.recordForSession(tab.sessionId)!;
    expect(rec.id).not.toBe(earlier.id);
    expect(rec.claudeSessionId).toBe("abc-12345678");
  });

  it("closing a tab is the registry's: the feed is dropped with it", async () => {
    const { runs, sessions } = setup();
    const tab = await runs.startRun(opts);
    await sessions.closeTab("/t", tab.id);
    expect(() => push(lines("max-turns")[0] + "\n")).not.toThrow();
  });
});

function feed0(tabId: number, name: string) {
  for (const l of lines(name)) routeOutput(tabId, l + "\n");
}
