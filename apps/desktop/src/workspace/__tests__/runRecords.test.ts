import { describe, it, expect } from "vitest";
import { createRunRecords, readOrigin, RUNS_KEY, RUN_TABS_KEY, runTitle, type RunOrigin, type RunRecord } from "../runRecords";

const DAY = 24 * 3600 * 1000;
function mem() {
  const m = new Map<string, string>();
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m };
}
const base = (over: Partial<Omit<RunRecord, "id">> = {}): Omit<RunRecord, "id"> => ({
  taskPath: "/t", agent: "claude", title: "x", level: "write", maxTurns: 30, maxBudgetUsd: null,
  startedAt: 1_000_000_000_000, agentSessionId: "sess-1234", endedAt: null, outcome: null, turns: null, costUsd: null, dismissed: false, origin: null,
  ...over,
});
function make(now = { t: 1_000_000_000_000 }, local = mem(), session = mem()) {
  return { r: createRunRecords({ local, session, now: () => now.t }), local, session, now };
}

describe("runRecords", () => {
  it("adds, updates and persists", () => {
    const { r, local } = make();
    const a = r.add(base());
    r.update(a.id, { turns: 3 });
    expect(r.all()[0].turns).toBe(3);
    const again = createRunRecords({ local, session: mem(), now: () => 1_000_000_000_000 });
    expect(again.all()).toHaveLength(1);
    expect(JSON.parse(local.m.get(RUNS_KEY)!).v).toBe(1);
  });

  it("prunes by age (30 days) and by count (100 newest)", () => {
    const now = { t: 1_000_000_000_000 };
    const { r } = make(now);
    r.add(base({ startedAt: now.t - 31 * DAY }));
    expect(r.all()).toHaveLength(0);
    for (let i = 0; i < 105; i++) r.add(base({ startedAt: now.t - i * 1000, title: String(i) }));
    expect(r.all()).toHaveLength(100);
    expect(r.all().some((x) => x.title === "104")).toBe(false);
    expect(r.all().some((x) => x.title === "0")).toBe(true);
  });

  it("links a backend session to its record", () => {
    const { r, session } = make();
    const a = r.add(base());
    r.linkSession(7, a.id);
    expect(r.recordForSession(7)?.id).toBe(a.id);
    expect(r.recordForSession(8)).toBeNull();
    expect(JSON.parse(session.m.get(RUN_TABS_KEY)!)).toEqual({ "7": a.id });
  });

  it("settleOrphans marks a record with no live tab as gitwand-closed", () => {
    const { r } = make();
    const live = r.add(base());
    const orphan = r.add(base());
    const done = r.add(base({ endedAt: 1_000_000_000_000, outcome: "done" }));
    r.settleOrphans(new Set([live.id]));
    const by = (id: string) => r.all().find((x) => x.id === id)!;
    expect(by(live.id).outcome).toBeNull();
    expect(by(orphan.id)).toMatchObject({ outcome: "gitwand-closed" });
    expect(by(orphan.id).endedAt).not.toBeNull();
    expect(by(done.id).outcome).toBe("done");
  });

  it("continuable: this task, no live tab, not dismissed, last 24 h, resumable, newest first, at most 3", () => {
    const now = { t: 1_000_000_000_000 };
    const { r } = make(now);
    const ok = [1, 2, 3, 4].map((i) => r.add(base({ startedAt: now.t - i * 1000, endedAt: now.t - i * 1000, outcome: "done" })));
    const live = r.add(base({ startedAt: now.t, endedAt: now.t, outcome: "done" }));
    r.add(base({ taskPath: "/other", startedAt: now.t }));
    r.add(base({ dismissed: true, startedAt: now.t }));
    r.add(base({ agentSessionId: null, startedAt: now.t }));
    r.add(base({ startedAt: now.t - 2 * DAY, endedAt: now.t - 2 * DAY }));
    const got = r.continuable("/t", new Set([live.id]));
    expect(got.map((x) => x.id)).toEqual([ok[0].id, ok[1].id, ok[2].id]);
  });

  it("a record stored by slice 2 loads, its claudeSessionId read as agentSessionId", () => {
    const local = mem();
    local.m.set(RUNS_KEY, JSON.stringify({ v: 1, runs: [{ id: "a", taskPath: "/t", agent: "claude", title: "old", level: "write", maxTurns: 30, maxBudgetUsd: null, startedAt: 1_000_000_000_000, claudeSessionId: "abc-12345678", endedAt: null, outcome: null, turns: null, costUsd: null, dismissed: false }] }));
    const { r } = make(undefined, local);
    expect(r.all()[0]).toMatchObject({ id: "a", agentSessionId: "abc-12345678" });
    expect("claudeSessionId" in r.all()[0]).toBe(false);
  });

  it("a Codex record round-trips and is continuable with a thread id", () => {
    const { r, local } = make();
    const a = r.add(base({ agent: "codex", agentSessionId: "00000000-0000-4000-8000-000000000001", endedAt: 1_000_000_000_000, outcome: "done" }));
    const again = createRunRecords({ local, session: mem(), now: () => 1_000_000_000_000 });
    expect(again.all()[0]).toMatchObject({ id: a.id, agent: "codex" });
    expect(again.continuable("/t", new Set()).map((x) => x.id)).toEqual([a.id]);
  });

  it("storage that throws is tolerated", () => {
    const boom = { getItem: () => { throw new Error("no"); }, setItem: () => { throw new Error("no"); } };
    const r = createRunRecords({ local: boom, session: boom, now: () => 1 });
    const a = r.add(base({ startedAt: 1 }));
    r.linkSession(1, a.id);
    expect(r.recordForSession(1)?.id).toBe(a.id);
  });

  it("damaged storage is ignored", () => {
    const local = mem();
    local.m.set(RUNS_KEY, "{not json");
    const r = createRunRecords({ local, session: mem(), now: () => 1 });
    expect(r.all()).toEqual([]);
    local.m.set(RUNS_KEY, JSON.stringify({ v: 1, runs: [{ nope: 1 }, null] }));
    expect(createRunRecords({ local, session: mem(), now: () => 1 }).all()).toEqual([]);
  });

  it("runTitle: first non-blank line, capped", () => {
    expect(runTitle("\n\n  hello \nworld")).toBe("hello");
    expect(runTitle("x".repeat(100)).length).toBe(80);
    expect(runTitle("x".repeat(100), 40).length).toBe(40);
  });
});

describe("records of Vibe and OpenCode runs", () => {
  it("round-trips through the storage and is continuable", () => {
    const local = mem();
    const session = mem();
    const now = () => 1_000_000_000_000 + 1000;
    const a = createRunRecords({ local, session, now });
    a.add(base({ agent: "vibe", agentSessionId: "00000000-0000-4000-8000-000000000001", endedAt: now() }));
    a.add(base({ agent: "opencode", agentSessionId: "ses_FixtureSession000000000001", endedAt: now() }));
    const b = createRunRecords({ local, session, now });
    expect(b.all().map((r) => r.agent).sort()).toEqual(["opencode", "vibe"]);
    expect(b.all().find((r) => r.agent === "vibe")!.agentSessionId).toBe("00000000-0000-4000-8000-000000000001");
    expect(b.all().find((r) => r.agent === "opencode")!.agentSessionId).toBe("ses_FixtureSession000000000001");
    expect(b.continuable("/t", new Set()).map((r) => r.agent).sort()).toEqual(["opencode", "vibe"]);
  });

  it("a record of an unknown agent is dropped", () => {
    const local = mem();
    const now = () => 1_000_000_000_000 + 1000;
    const a = createRunRecords({ local, session: mem(), now });
    const rec = a.add(base({ agent: "claude", endedAt: now() }));
    const raw = JSON.parse(local.getItem(RUNS_KEY)!);
    raw.runs.push({ ...rec, id: "other", agent: "gemini" });
    local.setItem(RUNS_KEY, JSON.stringify(raw));
    const b = createRunRecords({ local, session: mem(), now });
    expect(b.all().map((r) => r.id)).toEqual([rec.id]);
  });
});

describe("run origin", () => {
  const bot: RunOrigin = { kind: "bot", bot: "ci", botName: "Fix the CI", trigger: "ci-failed", actionKey: "fix-ci", prUrl: "https://x/pull/7", prNumber: 7, eventId: "e1" };
  it("a bot origin reads back equal after a reload", () => {
    const { r, local } = make();
    r.add(base({ origin: bot }));
    const again = createRunRecords({ local, session: mem(), now: () => 1_000_000_000_000 });
    expect(again.all()[0].origin).toEqual(bot);
  });
  it("a stored record with no origin reads origin null", () => {
    const local = mem();
    local.m.set(RUNS_KEY, JSON.stringify({ v: 1, runs: [{ ...base(), id: "a", origin: undefined }] }));
    expect(make(undefined, local).r.all()[0].origin).toBeNull();
  });
  it("a malformed origin is dropped, the record is kept", () => {
    const local = mem();
    local.m.set(RUNS_KEY, JSON.stringify({ v: 1, runs: [{ ...base(), id: "a", origin: { kind: "bot", prNumber: "7" } }] }));
    const all = make(undefined, local).r.all();
    expect(all).toHaveLength(1);
    expect(all[0].origin).toBeNull();
  });
  it("readOrigin cuts every string at 200 code points and rejects other shapes", () => {
    const long = "😀".repeat(300);
    const o = readOrigin({ kind: "action", key: "k", source: "personal", name: long });
    expect(o && o.kind === "action" && Array.from(o.name)).toHaveLength(200);
    expect(readOrigin({ kind: "action", key: "k", source: "other", name: "n" })).toBeNull();
    expect(readOrigin(null)).toBeNull();
    expect(readOrigin("x")).toBeNull();
  });
});
