/**
 * useBotEngine.ts: the Bot engine. Every BOT_POLL_MS, while at least one Bot is
 * enabled, it reads the PR CI of each task (never the main checkout, never a
 * detached worktree, never a task whose branch has none of the enabled Bots'
 * files) on its own (`botCiSource`, D8), and for each enabled Bot of a failing
 * head takes one decision (`decideBot`, D9): start the Bot's Action as a run,
 * or write why not in the feed. Every outcome marks the head handled in the
 * persisted store, so a reload never re-fires it; turning the Bot on again
 * forgets the heads it skipped, never one it started on.
 *
 * One case is not a decision: the task's worktree is not at the failing head
 * (behind the PR, or ahead with local commits). The agent must fix the code CI
 * ran on, so the Bot waits: one feed line per head, and the head is decided
 * again once the worktree is at it.
 *
 * It does not depend on the notification level or filters, on the Launchpad
 * list, or on the window being visible (B1/B2). A permission card raised by a
 * Bot run waits for a person: the engine never answers it (B5). No "caused by
 * the Bot's own run" check: a run cannot push, so CI never runs on its commits.
 *
 * Loaded by lazy workspace code only: never import it from the main chunk.
 */
import type { WorkspaceKey } from "../locales/workspace/en";
import type { runActionsList, runBotsList } from "../utils/backend-actions";
import type { RunLevel } from "../utils/backend-runs";
import { tw } from "../utils/workspaceStrings";
import type { NewEntry } from "./activityFeed";
import type { ActionTrust } from "./actionTrust";
import { buildBots, type BotEntry } from "./botCatalog";
import type { TaskCiSource } from "./botCiSource";
import { decideBot, type BotSkip } from "./botDecide";
import { PER_DAY_DEFAULT } from "./botFile";
import type { CiEvent, launchBot } from "./botLaunch";
import type { BotEnable, BotStore } from "./botStore";
import type { Task, TaskGroup } from "./useTasks";

export const BOT_POLL_MS = 60_000;
export const BOT_FIRST_TICK_MS = 5_000;

export interface BotEngineDeps {
  groups(): readonly TaskGroup[];
  store: BotStore;
  trust: Pick<ActionTrust, "state">;
  listBots: typeof runBotsList;
  listActions: typeof runActionsList;
  ci: TaskCiSource;
  /** A live run tab in the task, whatever its status: `tabsFor(path).some(isOpenRun)` (D7). */
  activeRun(taskPath: string): boolean;
  /** A person's session in the task: `tabsFor(path).some(isPersonSession)` (D6). */
  liveSession(taskPath: string): boolean;
  /** The commit the task's worktree is at; null when it has none. Throws when it cannot be read. */
  worktreeHead(taskPath: string): Promise<string | null>;
  launch(task: Task, bot: BotEntry, level: RunLevel, ev: CiEvent): ReturnType<typeof launchBot>;
  record(e: NewEntry): void;
  /** taskTitle(task) */
  label(task: Task): string;
  builtinText(key: WorkspaceKey): string;
  offline(): boolean;
  /** Runs `fn` once after `ms`; the returned function cancels it. */
  setTimer(fn: () => void, ms: number): () => void;
}

export interface BotEngine {
  /** One pass; never two at once (a call during a pass returns that pass). */
  tick(): Promise<void>;
  /** A Bot was turned on: schedule a tick in BOT_FIRST_TICK_MS (the timer starts if it was idle). */
  kick(): void;
  start(): void;
  stop(): void;
}

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createBotEngine(deps: BotEngineDeps): BotEngine {
  let running = false;
  let cancel: (() => void) | null = null;
  let pass: Promise<void> | null = null;
  /** Set by stop(): a pass in flight starts nothing more. Cleared by start(). */
  let stopped = false;

  function clearTimer(): void {
    cancel?.();
    cancel = null;
  }

  function arm(ms: number): void {
    clearTimer();
    if (!running) return;
    cancel = deps.setTimer(() => {
      cancel = null;
      // A pass still running (a kick's timer outlasted by it): run again once it ends.
      if (pass) void pass.then(() => (running ? tick() : undefined));
      else void tick();
    }, ms);
  }

  /** One decided event's feed line: `body` is the task label, `prNumber` is set (R3). */
  function line(group: TaskGroup, task: Task, ev: CiEvent, title: string, extra: Partial<NewEntry> = {}): void {
    deps.record({
      kind: "bot-skipped", repoPath: group.repoPath, taskPath: task.path, title, body: deps.label(task),
      prNumber: ev.prNumber, ...extra,
    });
  }

  function skipTitle(reason: BotSkip | "notAtHead", name: string, label: string, perDay: number, ev: CiEvent): string {
    const why = tw("bot.reason.ciFailed", ev.prNumber);
    switch (reason) {
      case "limit":
        return tw("feed.botSkipLimit", name, perDay);
      case "activeRun":
        return tw("feed.botSkipActive", name, label, why);
      case "liveSession":
        return tw("feed.botSkipLive", name, label, why);
      case "changed":
        return tw("feed.botSkipChanged", name, label, why);
      case "notAtHead":
        return tw("feed.botSkipNotAtHead", name, label, why);
    }
  }

  async function onBot(
    group: TaskGroup, task: Task, repoRoot: string, file: string, enable: BotEnable, entry: BotEntry | null, ev: CiEvent,
  ): Promise<void> {
    const { store } = deps;
    const perDay = entry?.perDay ?? PER_DAY_DEFAULT;
    const name = entry?.name ?? enable.name;
    const label = deps.label(task);

    /** A skip is final while the Bot stays on (D9); turning it on again decides the head anew. */
    function skip(reason: BotSkip, withLine: boolean): void {
      store.markHandled(repoRoot, file, ev.prUrl, ev.headSha, "skipped");
      if (reason === "limit" && withLine) store.noteLimit(repoRoot, file);
      if (!withLine) return;
      const extra: Partial<NewEntry> = {};
      if (reason === "liveSession" && entry?.actionKey) {
        extra.launch = { key: entry.actionKey, prNumber: ev.prNumber, prUrl: ev.prUrl, headSha: ev.headSha };
        if (entry.action) extra.actionName = entry.action.name;
      }
      line(group, task, ev, skipTitle(reason, name, label, perDay, ev), extra);
    }

    const decision = decideBot({
      enable,
      entry,
      headSha: ev.headSha,
      handledHead: store.handledHead(repoRoot, file, ev.prUrl),
      runsToday: store.runsToday(repoRoot, file),
      perDay,
      limitNoticedToday: store.limitNoticedToday(repoRoot, file),
      // Read per Bot: a run the previous Bot just started counts.
      activeRun: deps.activeRun(task.path),
      liveSession: deps.liveSession(task.path),
    });
    if (decision.kind === "silent") return;

    if (decision.kind === "start" && entry) {
      // Stopped, or the task archived or removed while the pass read: start nothing.
      if (stopped || !stillTask(task)) return;
      let head: string | null;
      try {
        head = await deps.worktreeHead(task.path);
      } catch {
        // Not a decision: a failed read must not mark the head handled.
        return;
      }
      if (head !== ev.headSha) {
        // Not at the commit CI ran on: wait, said once per head, decided again later (M2).
        if (store.waitingHead(repoRoot, file, ev.prUrl) === ev.headSha) return;
        store.markWaiting(repoRoot, file, ev.prUrl, ev.headSha);
        line(group, task, ev, skipTitle("notAtHead", name, label, perDay, ev));
        return;
      }
      if (stopped || !stillTask(task)) return;
      let result: Awaited<ReturnType<typeof launchBot>>;
      try {
        // The level the Bot was enabled at (the consent record); launchBot refuses any other.
        result = await deps.launch(task, entry, enable.level, ev);
      } catch (e) {
        result = { ok: false, reason: message(e) };
      }
      if (!result.ok && "busy" in result) {
        // A run or a session opened while the launch resolved: the gate's own skip (M6).
        skip(result.busy, true);
        return;
      }
      store.markHandled(repoRoot, file, ev.prUrl, ev.headSha, result.ok ? "started" : "skipped");
      if (result.ok) {
        store.countRun(repoRoot, file);
        line(group, task, ev, tw("feed.botStarted", name, label, tw("bot.reason.ciFailed", ev.prNumber)), {
          kind: "bot-started", sessionId: result.tab.sessionId,
        });
      } else {
        line(group, task, ev, tw("feed.botSkipCannot", name, label, tw("bot.reason.ciFailed", ev.prNumber), result.reason));
      }
      return;
    }
    if (decision.kind !== "skip") return;
    skip(decision.reason, decision.line);
  }

  /** The task is still listed, and not archived. */
  function stillTask(task: Task): boolean {
    return deps.groups().some(
      (g) => g.tasks.some((t) => t.path === task.path) && !g.archived.some((a) => a.path === task.path),
    );
  }

  async function onTask(group: TaskGroup, task: Task): Promise<void> {
    let bots;
    try {
      bots = await deps.listBots(task.path);
    } catch {
      return;
    }
    // Keyed on the root the listing returned, as trust and the store are (R23).
    const repoRoot = bots.repoRoot;
    // Only the Bots whose file this task's branch has (D8): another task is not read at all.
    const present = new Set(bots.files.map((f) => f.name));
    const enabled = [...deps.store.enabledIn(repoRoot)].filter(([file, e]) => e.trigger === "ci-failed" && present.has(file));
    if (enabled.length === 0) return;

    const ci = await deps.ci.read(task);
    if (!ci || ci.rollup.kind !== "failing") return;
    const ev: CiEvent = { prNumber: ci.prNumber, prUrl: ci.prUrl, headSha: ci.headSha, failed: ci.rollup.failed };

    let actions;
    try {
      actions = await deps.listActions(task.path);
    } catch {
      // Not a decision: a transient failure must not mark the head handled.
      return;
    }
    const entries = buildBots({
      repoRoot, bots, actions, trust: deps.trust, store: deps.store, builtinText: deps.builtinText,
    });
    enabled.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [file, enable] of enabled) {
      await onBot(group, task, repoRoot, file, enable, entries.find((b) => b.file === file) ?? null, ev);
    }
  }

  async function runPass(): Promise<void> {
    if (!deps.offline() && deps.store.anyEnabled()) {
      for (const group of deps.groups()) {
        for (const task of group.tasks) {
          if (stopped) return;
          if (task.isMain || task.branch === "" || task.error !== null) continue;
          try {
            await onTask(group, task);
          } catch (e) {
            console.warn(`[bots] pass failed on a task: ${message(e)}`);
          }
        }
      }
    }
  }

  function tick(): Promise<void> {
    if (pass) return pass;
    pass = runPass().finally(() => {
      pass = null;
      // A kick during the pass armed its own timer: keep it.
      if (cancel) return;
      // Offline keeps polling, so the engine reads again once back online.
      if (deps.store.anyEnabled()) arm(BOT_POLL_MS);
      else clearTimer();
    });
    return pass;
  }

  return {
    tick,
    kick() {
      if (!running) return;
      arm(BOT_FIRST_TICK_MS);
    },
    start() {
      if (running) return;
      running = true;
      stopped = false;
      if (deps.store.anyEnabled()) arm(BOT_FIRST_TICK_MS);
    },
    stop() {
      running = false;
      stopped = true;
      clearTimer();
    },
  };
}

/** The engines of the mounted workspaces, oldest first: only the last one runs. */
const hosted: BotEngine[] = [];

/**
 * Runs `engine` as the app's only Bot engine: two engines over the same store
 * could both start a run on one head. An engine already running (a workspace
 * mounted before this one and not yet gone) is stopped; it runs again if this
 * one is released first. Returns the release, for the workspace's unmount.
 */
export function hostBotEngine(engine: BotEngine): () => void {
  hosted[hosted.length - 1]?.stop();
  hosted.push(engine);
  engine.start();
  return () => {
    const i = hosted.indexOf(engine);
    if (i < 0) return;
    const wasRunning = i === hosted.length - 1;
    hosted.splice(i, 1);
    engine.stop();
    if (wasRunning) hosted[hosted.length - 1]?.start();
  };
}

/** Tests only: how many engines are hosted (mounted workspaces). */
export function __hostedBotEnginesForTests(): number {
  return hosted.length;
}

// A hot reload of this module starts a new, empty stack: stop the engines the old one hosted.
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    for (const e of hosted.splice(0)) e.stop();
  });
}
