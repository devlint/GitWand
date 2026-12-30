// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, defineComponent, h, nextTick, reactive, type App } from "vue";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TerminalTab } from "../../composables/useTerminalSessions";

const send = vi.fn(async () => {});
const stop = vi.fn(async () => {});
vi.mock("../../utils/backend-runs", () => ({
  runStart: vi.fn(),
  runSend: (...a: unknown[]) => send(...(a as [])),
  runStop: (...a: unknown[]) => stop(...(a as [])),
  runAgentInfo: vi.fn(),
}));

import RunView from "../RunView.vue";
import { readerFor } from "../runReaders";
import { applyItems } from "../runState";
import { sharedRunRecords } from "../runRecords";
import { useRuns, __resetRunsForTests } from "../useRuns";
import { tw } from "../../utils/workspaceStrings";

const dir = join(__dirname, "..", "runReaders", "__fixtures__", "claude");
const lines = (name: string) => readFileSync(join(dir, name + ".jsonl"), "utf8").split("\n").filter(Boolean);

let app: App | null = null;
let nextTab = 1;
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  __resetRunsForTests();
  send.mockClear();
  stop.mockClear();
});
afterEach(() => {
  app?.unmount();
  app = null;
  document.body.innerHTML = "";
});
const flush = async () => {
  for (let i = 0; i < 3; i++) {
    await new Promise((r) => setTimeout(r, 0));
    await nextTick();
  }
};

function makeTab(over: Partial<TerminalTab> = {}): TerminalTab {
  const id = nextTab++;
  return reactive({
    id, sessionId: 500 + id, title: "run", titleManual: false, alive: true, exitCode: null, type: "run", hasUnread: false,
    cwd: "/repo", readOnly: true, status: "working", statusSource: "run", statusSince: 1, agentSeen: "claude", hooked: false,
    ...over,
  }) as TerminalTab;
}

/** Feeds the store with a fixture, as the stream would. */
function feed(tab: TerminalTab, ...names: string[]) {
  const st = useRuns().stateOf("/repo", tab);
  st.taskPath = "/repo";
  st.cwd = "/repo";
  const read = readerFor("claude");
  for (const name of names) lines(name).forEach((l, i) => applyItems(st, read(l, { first: i === 0, turn: 0 })));
  return st;
}

async function mount(tab: TerminalTab) {
  const events = { files: [] as string[], continued: [] as unknown[] };
  app = createApp(
    defineComponent({
      render: () =>
        h(RunView, {
          scope: "/repo",
          tab,
          shown: true,
          "onOpen-file": (rel: string) => events.files.push(rel),
          onContinue: (r: unknown) => events.continued.push(r),
        }),
    }),
  );
  const host = document.createElement("div");
  document.body.appendChild(host);
  app.mount(host);
  await flush();
  return events;
}
const root = () => document.querySelector<HTMLElement>(".ws-runview")!;
const btn = (label: string) => [...root().querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent!.trim() === label);
const draft = () => root().querySelector<HTMLTextAreaElement>("textarea")!;

describe("RunView", () => {
  it("shows the Bash command in mono, the end block and the head chips", async () => {
    const tab = makeTab({ status: "yourTurn" });
    feed(tab, "bash-edit");
    await mount(tab);
    const bash = [...root().querySelectorAll<HTMLElement>(".ws-runview__tool")].find((t) => t.textContent!.includes("Bash"))!;
    expect(bash.querySelector(".ws-runview__mono")!.textContent).toBe("ls");
    expect(root().querySelector(".ws-runview__end")!.textContent).toContain("Done in 4 turns");
    expect(root().querySelector(".ws-runview__head")!.textContent).toContain("Claude Code · background run");
    expect(root().querySelector(".ws-runview__head")!.textContent).toContain("30 turns · no dollar limit");
  });

  it("a Codex run: head, sandbox chip, step limit, no-ask line, delete label, agent error, follow-up note", async () => {
    const tab = makeTab({ status: "yourTurn", agentSeen: "codex" });
    const st = useRuns().stateOf("/repo", tab);
    st.taskPath = "/repo";
    st.cwd = "/repo";
    const read = readerFor("codex");
    const cdir = join(__dirname, "..", "runReaders", "__fixtures__", "codex");
    readFileSync(join(cdir, "write-edit.jsonl"), "utf8").split("\n").filter(Boolean)
      .forEach((l, i) => applyItems(st, read(l, { first: i === 0, turn: st.turn })));
    applyItems(st, [
      { op: "fileChange", toolId: "x", path: "/repo/old.txt", change: "delete" },
      { op: "notice", code: "agentError", text: "boom" },
    ]);
    await mount(tab);
    const head = root().querySelector(".ws-runview__head")!.textContent!;
    expect(head).toContain("Codex · background run");
    expect(head).toContain("30 steps");
    expect(head).not.toContain("dollar");
    expect(head).toContain(tw("run.sandboxRead"));
    expect(root().textContent).toContain(tw("run.codexNoAsk"));
    expect(root().textContent).toContain("Deleted old.txt");
    expect(root().textContent).toContain("The agent reported an error: boom");
    expect(root().textContent).toContain(tw("run.followNoteCodex"));
  });

  it("an adopted Codex run (level unknown) shows no sandbox chip", async () => {
    const tab = makeTab({ status: "yourTurn", agentSeen: "codex" });
    const st = useRuns().stateOf("/repo", tab);
    st.levelKnown = false;
    await mount(tab);
    const head = root().querySelector(".ws-runview__head")!.textContent!;
    expect(head).not.toContain("Sandbox");
  });

  it("the Edit file link emits open-file with the path relative to the task", async () => {
    const tab = makeTab({ status: "yourTurn" });
    feed(tab, "bash-edit");
    const events = await mount(tab);
    const link = [...root().querySelectorAll<HTMLButtonElement>(".ws-runview__link")].find((b) => b.textContent!.includes("hello.txt"))!;
    expect(link.textContent).toBe("Changed hello.txt");
    link.click();
    expect(events.files).toEqual(["hello.txt"]);
  });

  it("a file outside the task is plain text, not a link", async () => {
    const tab = makeTab({ status: "yourTurn" });
    const st = feed(tab);
    applyItems(st, [
      { op: "tool", toolId: "t", name: "Write", summary: "/elsewhere/x", path: "/elsewhere/x" },
      { op: "toolResult", toolId: "t", ok: true, output: "", outputTruncated: false, file: { path: "/elsewhere/x", change: "add" } },
    ]);
    await mount(tab);
    expect(root().querySelector(".ws-runview__link")).toBeNull();
    expect(root().textContent).toContain("/elsewhere/x · outside this task");
  });

  it("Send is disabled while working, enabled at your turn, and calls sendFollowUp", async () => {
    const tab = makeTab({ status: "working" });
    feed(tab, "bash-edit");
    await mount(tab);
    expect(btn("Send")!.disabled).toBe(true);
    expect(draft().disabled).toBe(true);
    expect(root().textContent).toContain(tw("run.workingLine"));
    tab.status = "yourTurn";
    await nextTick();
    expect(draft().disabled).toBe(false);
    draft().value = "More please";
    draft().dispatchEvent(new Event("input"));
    await nextTick();
    expect(btn("Send")!.disabled).toBe(false);
    btn("Send")!.click();
    await flush();
    expect(send).toHaveBeenCalledWith(tab.sessionId, "More please");
    expect(draft().value).toBe("");
  });

  it("Stop calls stopRun while the run is working", async () => {
    const tab = makeTab({ status: "working" });
    feed(tab, "bash-edit");
    await mount(tab);
    btn("Stop")!.click();
    await flush();
    expect(stop).toHaveBeenCalledWith(tab.sessionId);
    expect(useRuns().stateOf("/repo", tab).stopRequested).toBe(true);
  });

  it("no Stop at your turn or once ended", async () => {
    const tab = makeTab({ status: "yourTurn" });
    await mount(tab);
    expect(btn("Stop")).toBeUndefined();
  });

  it("a crashed exit shows its sentence and Continue, which emits the record", async () => {
    const tab = makeTab({ alive: false, status: "exited", exitCode: 1 });
    const st = feed(tab, "crash");
    const records = sharedRunRecords();
    const rec = records.add({
      taskPath: "/repo", agent: "claude", title: "x", level: "write", maxTurns: 30, maxBudgetUsd: null, startedAt: Date.now(),
      agentSessionId: "abc-12345678", endedAt: Date.now(), outcome: "crashed", turns: null, costUsd: null, dismissed: false, origin: null,
    });
    records.linkSession(tab.sessionId, rec.id);
    expect(st.lastEnd).toBeNull();
    const events = await mount(tab);
    expect(root().textContent).toContain("This run has ended: it ended unexpectedly.");
    btn("Continue")!.click();
    expect(events.continued).toEqual([expect.objectContaining({ id: rec.id })]);
    expect(btn("Send")).toBeUndefined();
  });

  it("a run started by a Bot shows who started it and why; a plain run shows no such line", async () => {
    const tab = makeTab({ alive: false, status: "exited", exitCode: 0 });
    feed(tab, "bash-edit");
    const records = sharedRunRecords();
    const rec = records.add({
      taskPath: "/repo", agent: "claude", title: "x", level: "write", maxTurns: 30, maxBudgetUsd: null, startedAt: Date.now(),
      agentSessionId: "abc-12345678", endedAt: Date.now(), outcome: "done", turns: null, costUsd: null, dismissed: false,
      origin: { kind: "bot", bot: "ci", botName: "Fix the CI", trigger: "ci-failed", actionKey: "fix-ci", prUrl: "u", prNumber: 7, eventId: "e" },
    });
    records.linkSession(tab.sessionId, rec.id);
    await mount(tab);
    expect(root().querySelector(".ws-runview__origin")!.textContent).toBe("Started by Bot Fix the CI: CI failed on PR #7");
  });

  it("a run with no origin shows no origin line", async () => {
    const tab = makeTab({ alive: false, status: "exited", exitCode: 0 });
    feed(tab, "bash-edit");
    await mount(tab);
    expect(root().querySelector(".ws-runview__origin")).toBeNull();
  });

  it("no Continue when the run has no agent session to resume", async () => {
    const tab = makeTab({ alive: false, status: "exited", exitCode: 0 });
    feed(tab, "bash-edit");
    await mount(tab);
    expect(btn("Continue")).toBeUndefined();
    expect(root().textContent).toContain("This run has ended: it finished.");
  });

  it("an unknown step renders its type, with the raw text folded", async () => {
    const tab = makeTab({ status: "yourTurn" });
    feed(tab, "unknown-and-missing");
    await mount(tab);
    expect(root().textContent).toContain("Something happened (banana)");
    expect(root().textContent).toContain("Something happened");
    expect(root().querySelector(".ws-runview__unknown details pre")).not.toBeNull();
  });

  it("the agent's text is text: an <img onerror> creates no element", async () => {
    const tab = makeTab({ status: "yourTurn" });
    const st = feed(tab);
    const evil = "<img src=x onerror=alert(1)> and <script>alert(2)</script>";
    applyItems(st, [
      { op: "message", id: "m1", role: "assistant", text: evil },
      { op: "message", id: "m2", role: "user", text: evil },
      { op: "tool", toolId: "t", name: "Bash", summary: evil, path: null },
      { op: "toolResult", toolId: "t", ok: true, output: evil, outputTruncated: false, file: null },
      { op: "denied", toolId: null, tool: "Write", reason: evil },
      { op: "notice", code: "stderr", text: evil },
    ]);
    await mount(tab);
    expect(root().querySelector("img")).toBeNull();
    expect(root().querySelector("script")).toBeNull();
    expect(root().textContent).toContain(evil);
  });

  it("an old subscription end shows tokens and the window share, no dollar", async () => {
    const tab = makeTab({ status: "yourTurn" });
    const st = feed(tab, "allow-deny");
    st.apiKeySource = "none";
    await mount(tab);
    const end = root().querySelector(".ws-runview__end")!.textContent!;
    expect(end).toContain("tokens");
    expect(end).toContain("% of the 5-hour window");
    expect(end).not.toContain("$");
  });

  it("a cut notice reads as the earlier steps being gone", async () => {
    const tab = makeTab({ status: "yourTurn" });
    feed(tab, "cut-start");
    await mount(tab);
    expect(root().textContent).toContain("Earlier steps are no longer kept.");
  });

  it("blocked: the warm line, and Stop is still offered", async () => {
    const tab = makeTab({ status: "blocked" });
    await mount(tab);
    expect(root().textContent).toContain("Waiting for your answer above.");
    expect(btn("Stop")).toBeDefined();
  });

  it("the live line announces status changes, not steps", async () => {
    const tab = makeTab({ status: "working" });
    feed(tab);
    await mount(tab);
    tab.status = "yourTurn";
    await flush();
    expect(root().querySelector('[aria-live="polite"]')!.textContent).toBe("Your turn");
  });

  it("no pill-shaped button", async () => {
    const tab = makeTab({ status: "working" });
    await mount(tab);
    for (const b of root().querySelectorAll("button")) expect(b.className).not.toMatch(/pill/);
  });

  const feedAgent = (tab: TerminalTab, agent: "vibe" | "opencode", name: string) => {
    const st = useRuns().stateOf("/repo", tab);
    st.taskPath = "/repo";
    st.cwd = "/repo";
    const read = readerFor(agent);
    readFileSync(join(__dirname, "..", "runReaders", "__fixtures__", agent, name + ".jsonl"), "utf8").split("\n").filter(Boolean)
      .forEach((l, i) => applyItems(st, read(l, { first: i === 0, turn: st.turn })));
    return st;
  };

  it("a Vibe run: icon, no-ask note, denied steps, no blocked line, per-turn notes", async () => {
    const tab = makeTab({ status: "blocked", agentSeen: "vibe" });
    feedAgent(tab, "vibe", "ask-denied");
    await mount(tab);
    expect(root().querySelector('.ws-runview__head path[fill="gold"]')).not.toBeNull();
    expect(root().querySelector(".ws-runview__head")!.textContent).toContain("30 turns");
    expect(root().textContent).toContain(tw("run.vibeNoAsk"));
    expect(root().querySelectorAll(".ws-runview__denied")).toHaveLength(2);
    expect(root().querySelector(".ws-runview__blocked")).toBeNull();
    // Blocked but not at your turn: the run is still working, so the working line, never the follow-up note.
    expect(root().textContent).toContain(tw("run.workingLineCodex"));
    expect(root().textContent).not.toContain(tw("run.followHintVibe"));
    const idleTab = makeTab({ status: "yourTurn", agentSeen: "vibe" });
    feedAgent(idleTab, "vibe", "ask-denied");
    document.body.innerHTML = "";
    app?.unmount();
    await mount(idleTab);
    expect(root().textContent).toContain(tw("run.followHintVibe"));
    expect(btn(tw("run.send"))).toBeDefined();
  });

  it("an OpenCode run: no no-ask note, the blocked line, a file link, Send enabled at your turn", async () => {
    const tab = makeTab({ status: "blocked", agentSeen: "opencode" });
    const st = feedAgent(tab, "opencode", "write-run");
    expect(st.agent).toBe("opencode");
    const ev = await mount(tab);
    const ocHead = root().querySelector(".ws-runview__head")!;
    expect(ocHead.querySelector(".ws-runview__chip--mono")!.textContent).toBe("30 turns");
    expect(root().textContent).not.toContain(tw("run.vibeNoAsk"));
    expect(root().textContent).not.toContain(tw("run.codexNoAsk"));
    expect(root().querySelector(".ws-runview__blocked")).not.toBeNull();
    root().querySelector<HTMLElement>("button.ws-runview__link")!.click();
    expect(ev.files.length).toBeGreaterThan(0);
    app?.unmount();
    document.body.innerHTML = "";
    const tab2 = makeTab({ status: "yourTurn", agentSeen: "opencode" });
    feedAgent(tab2, "opencode", "write-run");
    await mount(tab2);
    draft().value = "go on";
    draft().dispatchEvent(new Event("input"));
    await nextTick();
    expect(btn(tw("run.send"))!.disabled).toBe(false);
  });

  it("the OpenCode notices read in their own words", async () => {
    const tab = makeTab({ status: "yourTurn", agentSeen: "opencode" });
    const st = useRuns().stateOf("/repo", tab);
    applyItems(st, [
      { op: "notice", code: "serverStart", text: "port busy" },
      { op: "notice", code: "sessionGone", text: "" },
      { op: "notice", code: "retry", text: "rate limited" },
    ]);
    await mount(tab);
    expect(root().textContent).toContain("OpenCode's server did not start: port busy");
    expect(root().textContent).toContain("OpenCode no longer has this session.");
    expect(root().textContent).toContain("OpenCode is retrying: rate limited");
  });
});
