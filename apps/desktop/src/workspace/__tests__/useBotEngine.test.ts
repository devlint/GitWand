import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import en from "../../locales/workspace/en";
import type { RepoActionFile, RepoActionListing } from "../../utils/backend-actions";
import type { RunLevel } from "../../utils/backend-runs";
import type { NewEntry } from "../activityFeed";
import { createActionTrust } from "../actionTrust";
import type { BotEntry } from "../botCatalog";
import type { TaskCi, TaskCiSource } from "../botCiSource";
import type { BotLaunchResult, CiEvent } from "../botLaunch";
import { createBotStore, type BotStore } from "../botStore";
import { BOT_FIRST_TICK_MS, BOT_POLL_MS, createBotEngine, hostBotEngine, type BotEngineDeps } from "../useBotEngine";
import type { Task, TaskGroup } from "../useTasks";

const ROOT = "/r";
const BOT = "fix-ci-bot.md";
const BOT_TEXT = "---\nname: Fix bot\non: ci-failed\naction: fix-ci\nperDay: 3\n---\n";
const PR = (n: number) => `https://github.com/o/r/pull/${n}`;

const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const file = (name: string, text: string): RepoActionFile => ({ name, size: Buffer.byteLength(text), hash: sha(text), text, error: null });
const listing = (files: RepoActionFile[]): RepoActionListing => ({ repoRoot: ROOT, files, truncated: false });

function task(i: number, o: Partial<Task> = {}): Task {
  return {
    repoPath: ROOT, path: `/r/t${i}`, branch: `feat/t${i}`, head: `h${i}`, isMain: false, isLocked: false,
    error: null, id: `t${i}`, name: null, owned: true, dismissedPr: null, ...o,
  };
}
const MAIN = task(0, { path: ROOT, branch: "main", isMain: true });
const DETACHED = task(99, { branch: "" });

function failing(n: number, head: string): TaskCi {
  return {
    prNumber: n, prUrl: PR(n), headSha: head,
    rollup: { kind: "failing", failing: 1, passing: 0, failed: [{ name: "build", conclusion: "FAILURE", url: "https://ci/1" }] },
  };
}
function passing(n: number, head: string): TaskCi {
  return { prNumber: n, prUrl: PR(n), headSha: head, rollup: { kind: "passing", passing: 1 } };
}

function memStorage(): Pick<Storage, "getItem" | "setItem"> {
  const m = new Map<string, string>();
  return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
}

interface World {
  storage: Pick<Storage, "getItem" | "setItem">;
  trustStorage: Pick<Storage, "getItem" | "setItem">;
  bots: Map<string, RepoActionFile[]>;
  actions: Map<string, RepoActionFile[]>;
  ci: Map<string, TaskCi | null>;
  tasks: Task[];
  active: Set<string>;
  live: Set<string>;
  /** The task worktree's HEAD; absent: the failing PR head (the worktree is at it). */
  heads: Map<string, string | null>;
  offline: boolean;
}

function world(tasks: Task[]): World {
  const w: World = {
    storage: memStorage(), trustStorage: memStorage(), bots: new Map(), actions: new Map(), ci: new Map(),
    tasks, active: new Set(), live: new Set(), heads: new Map(), offline: false,
  };
  for (const t of tasks) w.bots.set(t.path, [file(BOT, BOT_TEXT)]);
  return w;
}

/** Turns a Bot on as the enable dialog would: trust its file, store the record. */
function enableBot(w: World, o: { file?: string; text?: string; actionId?: string; level?: RunLevel; actionFiles?: RepoActionFile[] } = {}) {
  const f = file(o.file ?? BOT, o.text ?? BOT_TEXT);
  const trust = createActionTrust({ store: w.trustStorage, now: () => Date.now() });
  trust.trust(ROOT, [{ name: `bots/${f.name}`, hash: f.hash! }, ...(o.actionFiles ?? []).map((a) => ({ name: a.name, hash: a.hash! }))]);
  const store = createBotStore({ store: w.storage, now: () => Date.now() });
  store.enable(ROOT, f.name, { level: o.level ?? "read", botHash: f.hash!, actionId: o.actionId ?? "builtin:fix-ci", trigger: "ci-failed", name: "Fix bot" });
}

function engineFor(w: World, o: {
  launch?: (t: Task, b: BotEntry, l: RunLevel, ev: CiEvent) => Promise<BotLaunchResult>;
  /** Replaces the store the engine is given (the test keeps the real one under it). */
  wrapStore?: (real: BotStore) => BotStore;
} = {}) {
  const real: BotStore = createBotStore({ store: w.storage, now: () => Date.now() });
  const store = o.wrapStore ? o.wrapStore(real) : real;
  const trust = createActionTrust({ store: w.trustStorage, now: () => Date.now() });
  const records: NewEntry[] = [];
  const group: TaskGroup = {
    repoPath: ROOT, name: "r", tasks: w.tasks, archived: [], defaultBranch: "main", registryError: null, showsArchive: true, commonDir: null, blocked: null,
  };
  const ci: TaskCiSource & { read: ReturnType<typeof vi.fn> } = { read: vi.fn(async (t: Task) => w.ci.get(t.path) ?? null) };
  const deps = {
    groups: () => [group],
    store,
    trust,
    listBots: vi.fn(async (p: string) => listing(w.bots.get(p) ?? [])),
    listActions: vi.fn(async (p: string) => listing(w.actions.get(p) ?? [])),
    ci,
    activeRun: vi.fn((p: string) => w.active.has(p)),
    liveSession: vi.fn((p: string) => w.live.has(p)),
    worktreeHead: vi.fn(async (p: string) => (w.heads.has(p) ? w.heads.get(p)! : w.ci.get(p)?.headSha ?? null)),
    launch: vi.fn(o.launch ?? (async (): Promise<BotLaunchResult> => ({ ok: true, tab: { sessionId: 42 } as unknown as TerminalTab }))),
    record: vi.fn((e: NewEntry) => void records.push(e)),
    label: (t: Task) => `label ${t.branch}`,
    builtinText: (k: keyof typeof en) => en[k],
    offline: () => w.offline,
    setTimer: (fn: () => void, ms: number) => {
      const h = setTimeout(fn, ms);
      return () => clearTimeout(h);
    },
  };
  const engine = createBotEngine(deps as unknown as BotEngineDeps);
  return { engine, deps, store, records, ci, group };
}

/** The next `ci.read` waits until `release()`; the others answer at once. */
function holdNextRead(ci: { read: ReturnType<typeof vi.fn> }, w: World) {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  ci.read.mockImplementationOnce(async (t: Task) => {
    await gate;
    return w.ci.get(t.path) ?? null;
  });
  return () => release();
}

const fill = (key: keyof typeof en, ...args: Array<string | number>) =>
  en[key].replace(/\{(\d+)\}/g, (_m, i: string) => String(args[Number(i)]));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(2026, 11, 21, 10, 0, 0));
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useBotEngine", () => {
  it("fires for every task whatever the notification level and the PR's rank", async () => {
    const tasks = Array.from({ length: 12 }, (_, i) => task(i + 1));
    const w = world(tasks);
    tasks.forEach((t, i) => w.ci.set(t.path, passing(i + 1, `head${i + 1}`)));
    w.ci.set(tasks[11].path, failing(12, "head12"));
    enableBot(w);
    const { engine, deps, records } = engineFor(w);
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    const [t, b, level, ev] = deps.launch.mock.calls[0];
    expect(t).toBe(tasks[11]);
    expect((b as BotEntry).file).toBe(BOT);
    expect(level).toBe("read");
    expect(ev).toEqual({ prNumber: 12, prUrl: PR(12), headSha: "head12", failed: [{ name: "build", conclusion: "FAILURE", url: "https://ci/1" }] });
    expect(records).toEqual([{
      kind: "bot-started", repoPath: ROOT, taskPath: tasks[11].path,
      title: fill("feed.botStarted", "Fix bot", "label feat/t12", fill("bot.reason.ciFailed", 12)),
      body: "label feat/t12", sessionId: 42, prNumber: 12,
    }]);
  });

  it("a task whose repository is not available starts nothing", async () => {
    const w = world([task(1, { error: "not opened" })]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, ci } = engineFor(w);
    await engine.tick();
    expect(ci.read).not.toHaveBeenCalled();
    expect(deps.launch).not.toHaveBeenCalled();
  });

  it("imports nothing from the notification poller or the Launchpad", () => {
    const src = readFileSync(new URL("../useBotEngine.ts", import.meta.url), "utf8");
    const imports = src.split("\n").filter((l) => /^\s*(import|export)\b.*\bfrom\b/.test(l)).join("\n");
    expect(imports).not.toMatch(/usePrActivityNotifications|useLaunchpad|prFeedSink/);
  });

  it("the same failing head on two ticks starts once; a new failing head starts again", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, store } = engineFor(w);
    await engine.tick();
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    w.ci.set("/r/t1", failing(7, "b"));
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(2);
    expect(store.runsToday(ROOT, BOT)).toBe(2);
  });

  it("perDay 3: the 4th head skips with one limit line, the 5th says nothing, the next day starts", async () => {
    const w = world([task(1)]);
    enableBot(w);
    const { engine, deps, records } = engineFor(w);
    for (const h of ["a", "b", "c"]) {
      w.ci.set("/r/t1", failing(7, h));
      await engine.tick();
    }
    expect(deps.launch).toHaveBeenCalledTimes(3);
    w.ci.set("/r/t1", failing(7, "d"));
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(3);
    const limit = records.filter((r) => r.kind === "bot-skipped");
    expect(limit).toEqual([{
      kind: "bot-skipped", repoPath: ROOT, taskPath: "/r/t1", title: fill("feed.botSkipLimit", "Fix bot", 3),
      body: "label feat/t1", prNumber: 7,
    }]);
    w.ci.set("/r/t1", failing(7, "e"));
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(3);
    expect(records.filter((r) => r.kind === "bot-skipped")).toHaveLength(1);

    vi.setSystemTime(new Date(2026, 11, 22, 9, 0, 0));
    w.ci.set("/r/t1", failing(7, "f"));
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(4);
  });

  it("a second engine over the same storage does not start the same head again", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const first = engineFor(w);
    await first.engine.tick();
    expect(first.deps.launch).toHaveBeenCalledTimes(1);
    const second = engineFor(w);
    await second.engine.tick();
    expect(second.deps.launch).not.toHaveBeenCalled();
    expect(second.records).toEqual([]);
  });

  it("a run open in the task: one active line, the head handled, it does not fire when the run ends", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    w.active.add("/r/t1");
    enableBot(w);
    const { engine, deps, records } = engineFor(w);
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    expect(records).toEqual([{
      kind: "bot-skipped", repoPath: ROOT, taskPath: "/r/t1",
      title: fill("feed.botSkipActive", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7)),
      body: "label feat/t1", prNumber: 7,
    }]);
    w.active.clear();
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    expect(records).toHaveLength(1);
  });

  it("a person's session open in the task: a live line with the button's launch, no start", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    w.live.add("/r/t1");
    enableBot(w);
    const { engine, deps, records } = engineFor(w);
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    expect(records).toEqual([{
      kind: "bot-skipped", repoPath: ROOT, taskPath: "/r/t1",
      title: fill("feed.botSkipLive", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7)),
      body: "label feat/t1", prNumber: 7,
      launch: { key: "fix-ci", prNumber: 7, prUrl: PR(7), headSha: "a" },
      actionName: en["action.builtin.fixCi"],
    }]);
  });

  it("never reads the main task or a detached one", async () => {
    const w = world([MAIN, DETACHED, task(1)]);
    enableBot(w);
    const { engine, ci, deps } = engineFor(w);
    await engine.tick();
    expect(ci.read.mock.calls.map(([t]) => (t as Task).path)).toEqual(["/r/t1"]);
    expect(deps.listBots.mock.calls.map(([p]) => p)).toEqual(["/r/t1"]);
  });

  it("no Bot enabled: no listing and no timer; kick after enabling runs a pass 5 s later", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    const { engine, deps } = engineFor(w);
    engine.start();
    expect(vi.getTimerCount()).toBe(0);
    await engine.tick();
    expect(deps.listBots).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    enableBot(w);
    engine.kick();
    await vi.advanceTimersByTimeAsync(BOT_FIRST_TICK_MS - 1);
    expect(deps.listBots).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.listBots).toHaveBeenCalledTimes(1);
    expect(deps.launch).toHaveBeenCalledTimes(1);
    // Re-armed at the poll interval while a Bot is on.
    await vi.advanceTimersByTimeAsync(BOT_POLL_MS);
    expect(deps.listBots).toHaveBeenCalledTimes(2);
    engine.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(BOT_POLL_MS * 3);
    expect(deps.listBots).toHaveBeenCalledTimes(2);
  });

  it("start with a Bot on: the first pass 5 s later", async () => {
    const w = world([task(1)]);
    enableBot(w);
    const { engine, deps } = engineFor(w);
    engine.start();
    await vi.advanceTimersByTimeAsync(BOT_FIRST_TICK_MS);
    expect(deps.listBots).toHaveBeenCalledTimes(1);
    engine.stop();
  });

  it("offline: no listing; polling goes on and reads again once online", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    w.offline = true;
    enableBot(w);
    const { engine, deps } = engineFor(w);
    engine.start();
    await vi.advanceTimersByTimeAsync(BOT_FIRST_TICK_MS);
    expect(deps.listBots).not.toHaveBeenCalled();
    w.offline = false;
    await vi.advanceTimersByTimeAsync(BOT_POLL_MS);
    expect(deps.launch).toHaveBeenCalledTimes(1);
    engine.stop();
  });

  it("the Bot file absent from the task: silent, and its CI is not read", async () => {
    const w = world([task(1), task(2)]);
    w.bots.set("/r/t1", []);
    w.ci.set("/r/t1", failing(7, "a"));
    w.ci.set("/r/t2", failing(8, "b"));
    enableBot(w);
    const { engine, deps, records, ci } = engineFor(w);
    await engine.tick();
    expect(ci.read.mock.calls.map(([t]) => (t as Task).path)).toEqual(["/r/t2"]);
    expect(deps.listActions.mock.calls.map(([p]) => p)).toEqual(["/r/t2"]);
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect(records.filter((r) => r.taskPath === "/r/t1")).toEqual([]);
  });

  it("the Bot edited then turned on again: the head it skipped as changed starts", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, records } = engineFor(w);
    // Edited on the branch (and pushed): CI fails on that head, the Bot reads changed.
    const edited = "---\nname: Fix bot\non: ci-failed\naction: fix-ci\nperDay: 2\n---\n";
    w.bots.set("/r/t1", [file(BOT, edited)]);
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    expect(records.map((r) => r.title)).toEqual([fill("feed.botSkipChanged", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7))]);
    // Turned on again, as the line invites: the same head now starts (bot.enableAlready).
    enableBot(w, { text: edited });
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect(records[records.length - 1].kind).toBe("bot-started");
  });

  it("a head the Bot started on never fires again, even after turning it off and on", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, store } = engineFor(w);
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    store.disable(ROOT, BOT);
    enableBot(w);
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
  });

  it("a session open when the Bot skipped, turned off and on: the head is decided again", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    w.live.add("/r/t1");
    enableBot(w);
    const { engine, deps } = engineFor(w);
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    w.live.clear();
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    enableBot(w);
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
  });

  it("the worktree not at the failing head: no start, one line per head, decided again once it is", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    w.heads.set("/r/t1", "local");
    enableBot(w);
    const { engine, deps, records, store } = engineFor(w);
    await engine.tick();
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    expect(records).toEqual([{
      kind: "bot-skipped", repoPath: ROOT, taskPath: "/r/t1",
      title: fill("feed.botSkipNotAtHead", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7)),
      body: "label feat/t1", prNumber: 7,
    }]);
    expect(store.handledHead(ROOT, BOT, PR(7))).toBeNull();
    // A new failing head the worktree is not at either: one more line.
    w.ci.set("/r/t1", failing(7, "b"));
    await engine.tick();
    expect(records).toHaveLength(2);
    // The worktree pulled: it starts on that head.
    w.heads.set("/r/t1", "b");
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect(store.handledHead(ROOT, BOT, PR(7))).toBe("b");
  });

  it("started on A, then waiting on B, then the PR back to A: A does not fire again", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "A"));
    enableBot(w);
    const { engine, deps, records } = engineFor(w);
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    w.ci.set("/r/t1", failing(7, "B"));
    w.heads.set("/r/t1", "A");
    await engine.tick();
    expect(records.map((r) => r.title)).toContain(fill("feed.botSkipNotAtHead", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7)));
    // Force-pushed back to A, where the worktree is: already started on, nothing.
    w.ci.set("/r/t1", failing(7, "A"));
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
  });

  it("the worktree HEAD unreadable: nothing decided, no line", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, records, store } = engineFor(w);
    deps.worktreeHead.mockRejectedValueOnce(new Error("git failed"));
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    expect(records).toEqual([]);
    expect(store.handledHead(ROOT, BOT, PR(7))).toBeNull();
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
  });

  it("launch finds the task busy at the last moment (a session opened meanwhile): the gate's line, the head skipped", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, records, store } = engineFor(w, {
      launch: async () => ({ ok: false, busy: "liveSession" }),
    });
    await engine.tick();
    expect(records).toEqual([{
      kind: "bot-skipped", repoPath: ROOT, taskPath: "/r/t1",
      title: fill("feed.botSkipLive", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7)),
      body: "label feat/t1", prNumber: 7,
      launch: { key: "fix-ci", prNumber: 7, prUrl: PR(7), headSha: "a" },
      actionName: en["action.builtin.fixCi"],
    }]);
    expect(store.runsToday(ROOT, BOT)).toBe(0);
    expect(store.handledHead(ROOT, BOT, PR(7))).toBe("a");
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
  });

  it("the Action file edited: one changed line, no start", async () => {
    const w = world([task(1)]);
    const action = file("fix-ci.md", "---\nname: Repo fix\n---\nFix {failingChecks}");
    w.actions.set("/r/t1", [action]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w, { actionId: `file:fix-ci.md:${action.hash}`, actionFiles: [action] });
    const { engine, deps, records } = engineFor(w);
    w.actions.set("/r/t1", [file("fix-ci.md", "---\nname: Repo fix\n---\nFix it all, then push")]);
    await engine.tick();
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    expect(records).toEqual([{
      kind: "bot-skipped", repoPath: ROOT, taskPath: "/r/t1", title: fill("feed.botSkipChanged", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7)),
      body: "label feat/t1", prNumber: 7,
    }]);
  });

  it("the trusted repository Action unchanged: it starts", async () => {
    const w = world([task(1)]);
    const action = file("fix-ci.md", "---\nname: Repo fix\n---\nFix {failingChecks}");
    w.actions.set("/r/t1", [action]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w, { actionId: `file:fix-ci.md:${action.hash}`, actionFiles: [action], level: "write" });
    const { engine, deps } = engineFor(w);
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect(deps.launch.mock.calls[0][2]).toBe("write");
  });

  it("launches at the enable record's level, not the Action's suggestion nor the catalog entry's", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    // The built-in fix-ci suggests "write"; the Bot was turned on at "read".
    enableBot(w, { level: "read" });
    // The catalog's view of the record says "write": the engine must still pass the record it decided on.
    const { engine, deps } = engineFor(w, {
      wrapStore: (real) => ({
        ...real,
        enabled: (r: string, f: string) => {
          const e = real.enabled(r, f);
          return e ? { ...e, level: "write" as RunLevel } : null;
        },
      }),
    });
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    const [, b, level] = deps.launch.mock.calls[0];
    expect((b as BotEntry).action?.level).toBe("write");
    expect((b as BotEntry).level).toBe("write");
    expect(level).toBe("read");
  });

  it("launch refuses: a cannot line, runsToday unchanged, the head handled", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, records, store } = engineFor(w, { launch: async () => ({ ok: false, reason: "No agent." }) });
    await engine.tick();
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect(store.runsToday(ROOT, BOT)).toBe(0);
    expect(records).toEqual([{
      kind: "bot-skipped", repoPath: ROOT, taskPath: "/r/t1", title: fill("feed.botSkipCannot", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7), "No agent."),
      body: "label feat/t1", prNumber: 7,
    }]);
  });

  it("launch throws: read as a refusal with its message", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, records, store } = engineFor(w, { launch: async () => { throw new Error("boom"); } });
    await engine.tick();
    expect(store.runsToday(ROOT, BOT)).toBe(0);
    expect(records.map((r) => r.title)).toEqual([fill("feed.botSkipCannot", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7), "boom")]);
  });

  it("two Bots on one task: the second sees the run the first started", async () => {
    const w = world([task(1)]);
    const second = "second-bot.md";
    const secondText = "---\nname: Second bot\non: ci-failed\naction: fix-ci\n---\n";
    w.bots.set("/r/t1", [file(BOT, BOT_TEXT), file(second, secondText)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    enableBot(w, { file: second, text: secondText });
    const { engine, deps, records } = engineFor(w, {
      launch: async () => {
        w.active.add("/r/t1");
        return { ok: true, tab: { sessionId: 42 } as unknown as TerminalTab };
      },
    });
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect((deps.launch.mock.calls[0][1] as BotEntry).file).toBe(BOT);
    expect(records.map((r) => r.title)).toEqual([
      fill("feed.botStarted", "Fix bot", "label feat/t1", fill("bot.reason.ciFailed", 7)),
      fill("feed.botSkipActive", "Second bot", "label feat/t1", fill("bot.reason.ciFailed", 7)),
    ]);
  });

  it("a listing that throws skips the task; the others are still read", async () => {
    const w = world([task(1), task(2)]);
    w.ci.set("/r/t1", failing(7, "a"));
    w.ci.set("/r/t2", failing(8, "b"));
    enableBot(w);
    const { engine, deps } = engineFor(w);
    deps.listBots.mockImplementationOnce(async () => {
      throw new Error("gone");
    });
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
    expect((deps.launch.mock.calls[0][0] as Task).path).toBe("/r/t2");
  });

  it("an Actions listing that throws decides nothing for that head", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, records } = engineFor(w);
    deps.listActions.mockImplementationOnce(async () => {
      throw new Error("gone");
    });
    await engine.tick();
    expect(deps.launch).not.toHaveBeenCalled();
    expect(records).toEqual([]);
    await engine.tick();
    expect(deps.launch).toHaveBeenCalledTimes(1);
  });

  it("a kick outlasted by a slow pass: polling goes on after it", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps, ci } = engineFor(w);
    const release = holdNextRead(ci, w);
    engine.start();
    await vi.advanceTimersByTimeAsync(BOT_FIRST_TICK_MS);
    expect(deps.listBots).toHaveBeenCalledTimes(1);
    engine.kick();
    await vi.advanceTimersByTimeAsync(BOT_FIRST_TICK_MS);
    // The kick's timer fired while the pass still waited on the CI.
    expect(deps.listBots).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);
    // The kicked pass runs once the slow one ends, and a timer stays armed.
    expect(deps.listBots).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(BOT_POLL_MS);
    expect(deps.listBots).toHaveBeenCalledTimes(3);
    engine.stop();
  });

  it("stop during a pass: nothing more is started", async () => {
    const w = world([task(1), task(2)]);
    w.ci.set("/r/t1", failing(7, "a"));
    w.ci.set("/r/t2", failing(8, "b"));
    enableBot(w);
    const { engine, deps, ci } = engineFor(w);
    const release = holdNextRead(ci, w);
    engine.start();
    await vi.advanceTimersByTimeAsync(BOT_FIRST_TICK_MS);
    engine.stop();
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.launch).not.toHaveBeenCalled();
    expect(deps.listBots).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  for (const how of ["archived", "removed"] as const) {
    it(`a task ${how} during the pass is not started`, async () => {
      const w = world([task(1)]);
      w.ci.set("/r/t1", failing(7, "a"));
      enableBot(w);
      const { engine, deps, ci, group } = engineFor(w);
      const release = holdNextRead(ci, w);
      const done = engine.tick();
      await vi.advanceTimersByTimeAsync(0);
      if (how === "archived") group.archived = [{ id: "t1", path: "/r/t1", name: null, archivedAt: 1, removed: false, snapshotId: null, gone: false }];
      else group.tasks = [];
      release();
      await done;
      expect(deps.launch).not.toHaveBeenCalled();
    });
  }

  it("a tick called during a pass returns the same promise", async () => {
    const w = world([task(1)]);
    w.ci.set("/r/t1", failing(7, "a"));
    enableBot(w);
    const { engine, deps } = engineFor(w);
    const a = engine.tick();
    const b = engine.tick();
    expect(b).toBe(a);
    await a;
    expect(deps.listBots).toHaveBeenCalledTimes(1);
    const c = engine.tick();
    expect(c).not.toBe(a);
    await c;
  });
});

describe("hostBotEngine: one running engine for the app", () => {
  const fakeEngine = () => {
    const e = { running: false, tick: vi.fn(async () => {}), kick: vi.fn(), start: vi.fn(() => void (e.running = true)), stop: vi.fn(() => void (e.running = false)) };
    return e;
  };

  it("a second host stops the first; releasing the second runs the first again; releasing twice is a no-op", () => {
    const a = fakeEngine();
    const b = fakeEngine();
    const releaseA = hostBotEngine(a);
    expect(a.running).toBe(true);
    const releaseB = hostBotEngine(b);
    expect([a.running, b.running]).toEqual([false, true]);
    releaseB();
    expect([a.running, b.running]).toEqual([true, false]);
    releaseB();
    expect(a.running).toBe(true);
    releaseA();
    expect(a.running).toBe(false);
  });

  it("releasing the older host leaves the newer one running", () => {
    const a = fakeEngine();
    const b = fakeEngine();
    const releaseA = hostBotEngine(a);
    const releaseB = hostBotEngine(b);
    releaseA();
    expect([a.running, b.running]).toEqual([false, true]);
    expect(b.start).toHaveBeenCalledTimes(1);
    releaseB();
    expect(b.running).toBe(false);
  });
});
