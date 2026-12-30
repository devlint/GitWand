/**
 * The store of background runs: one `RunState` per run tab, fed from the
 * tab's output (one stream line per chunk) through the agent's reader. Lazy:
 * workspace chunk only. A run is a session of the terminal registry, so its
 * tab, its replay after a reload and its closing are the registry's; this
 * module adds what the stream says (steps, status) and the record that
 * outlives the app (`runRecords.ts`).
 */
import { reactive } from "vue";
import { applyRunToTab } from "../composables/useAgentStatus";
import { attachTerminal, routeOutput } from "../composables/terminalOutput";
import { onTabExit, onTabRemoved, useTerminalSessions, type TerminalTab } from "../composables/useTerminalSessions";
import { runSend, runStart, runStop, type RunAgentId, type RunLevel } from "../utils/backend-runs";
import { sharedRunRecords, __resetRunRecordsForTests, runTitle, type RunOrigin, type RunRecord, type RunRecords } from "./runRecords";
import { agentCaps, isRunAgent } from "./runAgents";
import { endSentence } from "./runChrome";
import { readerFor, type RunReader } from "./runReaders";
import { applyItems, exitOutcome, interruptOpenTools, newRunState, type RunState } from "./runState";
import { sessionHasPendingRequest } from "./usePermissionRequests";

export interface RunDeps {
  start: typeof runStart;
  send: typeof runSend;
  stop: typeof runStop;
  sessions: ReturnType<typeof useTerminalSessions>;
  records: RunRecords;
  applyStatus: typeof applyRunToTab;
  /** A request of the session still waits on a card (`usePermissionRequests`). */
  hasPendingRequest: (sessionId: number) => boolean;
}

export interface StartRunOptions {
  scope: string;
  /** Claude Code when absent (made required with the form, Task 10). */
  agent?: RunAgentId;
  taskPath: string;
  prompt: string;
  level: RunLevel;
  maxTurns: number;
  maxBudgetUsd: number | null;
  resumeOf?: RunRecord;
  /** What started the run; a resumed run keeps the origin of the run it resumes. */
  origin?: RunOrigin | null;
}

// Module state, by tab id (ids are never reused in a page).
const states = reactive(new Map<number, RunState>());
const feeds = new Map<number, { carry: string; first: boolean; reader: RunReader; off: () => void; offExit: () => void }>();
/**
 * Tabs whose state was made before their run record existed. `startRun` adds the record only once
 * its process is spawned, and the workspace may feed the tab first: the state then holds the
 * defaults ("read", 30) until the record is found, and takes the record's level and limits then.
 */
const beforeRecord = new Set<number>();
/**
 * What to do when a fed run tab leaves its list (closed, its repo closed, its
 * worktree removed): GitWand ended the run, so a record still open reads
 * stopped, not "GitWand closed". A page reload removes no tab.
 */
const onRemoved = new Map<number, () => void>();
let removedHooked = false;

/** Tests only. */
export function __resetRunsForTests(): void {
  for (const f of feeds.values()) {
    f.off();
    f.offExit();
  }
  feeds.clear();
  onRemoved.clear();
  removedHooked = false;
  states.clear();
  beforeRecord.clear();
  __resetRunRecordsForTests();
}

function defaultsFor(tab: TerminalTab, record: RunRecord | null): RunState {
  return reactive(
    newRunState({
      agent: record?.agent ?? (isRunAgent(tab.agentSeen) ? tab.agentSeen : "claude"),
      taskPath: record?.taskPath ?? tab.cwd,
      level: record?.level ?? "read",
      maxTurns: record?.maxTurns ?? 30,
      maxBudgetUsd: record?.maxBudgetUsd ?? null,
    }),
  ) as RunState;
}

export function useRuns(over: Partial<RunDeps> = {}) {
  const deps: RunDeps = {
    start: runStart,
    send: runSend,
    stop: runStop,
    sessions: useTerminalSessions(),
    records: sharedRunRecords(),
    applyStatus: applyRunToTab,
    hasPendingRequest: sessionHasPendingRequest,
    ...over,
  };
  function stateOf(_scope: string, tab: TerminalTab): RunState {
    let st = states.get(tab.id);
    if (!st) {
      const rec = deps.records.recordForSession(tab.sessionId);
      st = defaultsFor(tab, rec);
      states.set(tab.id, st);
      if (!rec) beforeRecord.add(tab.id);
    } else {
      catchUp(tab, st);
    }
    return st;
  }

  /** Give a state made before its record the record's level and limits, once it exists. */
  function catchUp(tab: TerminalTab, st: RunState): void {
    if (!beforeRecord.has(tab.id)) return;
    const rec = deps.records.recordForSession(tab.sessionId);
    if (!rec) return;
    beforeRecord.delete(tab.id);
    st.agent = rec.agent;
    st.taskPath = rec.taskPath;
    st.level = rec.level;
    st.levelKnown = true;
    st.maxTurns = rec.maxTurns;
    st.maxBudgetUsd = rec.maxBudgetUsd;
  }

  function recordOf(tab: TerminalTab): RunRecord | null {
    return deps.records.recordForSession(tab.sessionId);
  }

  function feedLine(scope: string, tab: TerminalTab, st: RunState, line: string, replay: boolean): void {
    const feed = feeds.get(tab.id);
    if (!feed || line === "") return;
    const first = feed.first;
    feed.first = false;
    // `turn` is read before this line is applied: a Codex user echo carries the previous turn's number.
    const items = feed.reader(line, { first, turn: st.turn });
    if (items.length === 0) return;
    catchUp(tab, st);
    const reading = applyItems(st, items);
    let rec = recordOf(tab);
    const start = items.find((i) => i.op === "start");
    if (start && start.op === "start") {
      if (rec) {
        if (start.sessionId && rec.agentSessionId !== start.sessionId) {
          deps.records.update(rec.id, { agentSessionId: start.sessionId });
        }
      } else {
        // A session adopted without a record (another page started it): rebuild one from its first start.
        // Only a Claude stream carries the level: the head then shows none.
        if (st.agent !== "claude") st.levelKnown = false;
        st.level = st.agent === "claude" && start.permissionMode === "acceptEdits" ? "write" : "read";
        st.taskPath = tab.cwd;
        rec = deps.records.add({
          taskPath: tab.cwd,
          agent: st.agent,
          title: tab.title.slice(0, 80),
          level: st.level,
          maxTurns: st.maxTurns,
          maxBudgetUsd: st.maxBudgetUsd,
          startedAt: Date.now(),
          agentSessionId: start.sessionId,
          endedAt: null,
          outcome: null,
          turns: null,
          costUsd: null,
          dismissed: false,
          origin: null,
        });
        deps.records.linkSession(tab.sessionId, rec.id);
        // Its state is the record's source here, not the other way round.
        beforeRecord.delete(tab.id);
      }
    }
    // The merged end (not the reader's item): runState fills OpenCode's cost from its usage, also from
    // a usage that comes after the end (the step limit's end is written before the turn's last usage).
    const revised = items.some((i) => i.op === "end") || (st.endTakesUsage !== null && items.some((i) => i.op === "usage"));
    if (revised && rec && st.lastEnd) {
      deps.records.update(rec.id, { turns: st.lastEnd.turns, costUsd: st.lastEnd.costUsd });
    }
    if (reading !== null) {
      const message = reading === "end" && st.lastEnd ? endSentence(st.lastEnd, st) : undefined;
      // A parallel call's result does not clear "blocked" while another card of the run is up.
      const shown = reading === "toolDone" && deps.hasPendingRequest(tab.sessionId) ? "activity" : reading;
      deps.applyStatus(scope, tab.id, shown, message, replay);
    }
  }

  function ensureFed(scope: string, tab: TerminalTab): void {
    if (feeds.has(tab.id)) return;
    const st = stateOf(scope, tab);
    const feed = { carry: "", first: true, reader: readerFor(st.agent), off: () => {}, offExit: () => {} };
    feeds.set(tab.id, feed);
    if (!removedHooked) {
      removedHooked = true;
      onTabRemoved((id) => onRemoved.get(id)?.());
    }
    onRemoved.set(tab.id, () => {
      onRemoved.delete(tab.id);
      feeds.delete(tab.id);
      feed.off();
      feed.offExit();
      const rec = recordOf(tab);
      if (rec && rec.endedAt === null) {
        interruptOpenTools(st);
        deps.records.update(rec.id, { endedAt: Date.now(), outcome: "stopped" });
      }
    });
    feed.off = attachTerminal(tab.id, (chunk, replay) => {
      const text = feed.carry + chunk;
      const parts = text.split("\n");
      feed.carry = parts.pop() ?? "";
      for (const line of parts) feedLine(scope, tab, st, line, replay);
    });
    feed.offExit = onTabExit((s, t, code) => {
      if (t !== tab) return;
      // A final line the process left without a newline.
      if (feed.carry !== "") {
        const rest = feed.carry;
        feed.carry = "";
        feedLine(s, tab, st, rest, false);
      }
      interruptOpenTools(st);
      const outcome = exitOutcome(st, code);
      if (outcome === "crashed") {
        st.steps.push({ kind: "notice", id: `notice:${st.seq++}`, code: "crashed", text: "" });
      }
      const rec = recordOf(tab);
      if (rec) deps.records.update(rec.id, { endedAt: Date.now(), outcome });
    });
  }

  async function startRun(options: StartRunOptions): Promise<TerminalTab> {
    const o = { ...options, agent: options.agent ?? ("claude" as const) };
    if (o.resumeOf && o.resumeOf.agent !== o.agent) throw new Error("This run was started with another agent.");
    const resume = o.resumeOf?.agentSessionId ?? null;
    // Codex and OpenCode take no dollar limit.
    const maxBudgetUsd = agentCaps(o.agent).dollar ? o.maxBudgetUsd : null;
    const firstLine = o.prompt.split("\n").find((l) => l.trim() !== "") ?? "";
    const tab = await deps.sessions.openTab(
      o.scope,
      o.taskPath,
      (id, chunk) => {
        routeOutput(id, chunk);
        deps.sessions.notifyOutput(o.scope);
      },
      {
        type: "run",
        agent: o.agent,
        title: runTitle(firstLine, 40),
        readOnly: true,
        spawn: async (onChunk, onExit) => {
          const id = await deps.start(
            {
              taskPath: o.taskPath,
              agent: o.agent,
              prompt: o.prompt,
              level: o.level,
              maxTurns: o.maxTurns,
              maxBudgetUsd,
              resume,
              onExit,
            },
            onChunk,
          );
          // The record exists before the tab is listed with its session id: whoever feeds the
          // tab first (the workspace's watcher, or this function) finds it and its limits.
          const rec = deps.records.add({
            taskPath: o.taskPath,
            agent: o.agent,
            title: runTitle(o.prompt),
            level: o.level,
            maxTurns: o.maxTurns,
            maxBudgetUsd,
            startedAt: Date.now(),
            agentSessionId: resume,
            endedAt: null,
            outcome: null,
            turns: null,
            costUsd: null,
            dismissed: false,
            origin: o.resumeOf ? (o.resumeOf.origin ?? null) : (o.origin ?? null),
          });
          deps.records.linkSession(id, rec.id);
          return id;
        },
      },
    );
    // The instruction is in the stream (Claude's `--replay-user-messages`, Codex's `gitwand/user` line): no user step is added here.
    ensureFed(o.scope, tab);
    return tab;
  }

  async function sendFollowUp(tab: TerminalTab, text: string): Promise<void> {
    if (!tab.alive || (tab.status !== "yourTurn" && tab.status !== "idle")) {
      throw new Error("The run is not waiting for a message.");
    }
    // The stream carries the message back: no user step is added here.
    await deps.send(tab.sessionId, text);
  }

  async function stopRun(tab: TerminalTab): Promise<void> {
    const st = states.get(tab.id);
    if (st) st.stopRequested = true;
    await deps.stop(tab.sessionId);
  }

  return { stateOf, ensureFed, startRun, sendFollowUp, stopRun, records: deps.records };
}
