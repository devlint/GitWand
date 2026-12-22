// @vitest-environment jsdom
/**
 * Background runs in the shell: the launcher and the "+" menu open the form,
 * Start lists a Run tab (no terminal host), the stream drives the task's
 * status, a file link switches to Files mode, and the main task offers no run.
 * Harness: `workspaceShellHarness.ts`; FilesMode is the stand-in of
 * `workspaceShellMocks.ts`; the run commands are faked here.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const fake = vi.hoisted(() => ({
  onOutput: null as null | ((chunk: string) => void),
  onExit: null as null | ((code: number | null) => void),
  started: [] as Array<Record<string, unknown>>,
  nextId: 700,
}));
vi.mock("../../utils/backend-runs", () => ({
  runAgentInfo: vi.fn(async () => ({ installed: true, supported: true, login: "subscription", platformRefused: false })),
  runStart: vi.fn(async (o: Record<string, unknown> & { onExit?: (c: number | null) => void }, onOutput: (c: string) => void) => {
    fake.started.push(o);
    fake.onOutput = onOutput;
    fake.onExit = o.onExit ?? null;
    return fake.nextId++;
  }),
  runSend: vi.fn(async () => {}),
  runStop: vi.fn(async () => {}),
}));

vi.mock("../../utils/backend", async (importOriginal) =>
  (await import("./workspaceShellMocks")).backendMock(await importOriginal<typeof import("../../utils/backend")>(), {
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
    worktreeHooksTrust: vi.fn(),
    worktreeRunHook: vi.fn(),
    worktreeUrl: vi.fn(async () => null),
    worktreeGuard: vi.fn(),
  }),
);
vi.mock("../../utils/backend-tasks", async () => (await import("./workspaceShellMocks")).backendTasksMock());
vi.mock("../FilesMode.vue", async () => (await import("./workspaceShellMocks")).filesModeStub());
vi.mock("../workspaceMenu", async (importOriginal) =>
  (await import("./workspaceShellMocks")).workspaceMenuMock(await importOriginal<typeof import("../workspaceMenu")>()),
);
vi.mock("../../utils/backend-agent", async (importOriginal) => ({
  ...(await import("./workspaceShellMocks")).backendAgentMock(await importOriginal<typeof import("../../utils/backend-agent")>()),
  agentPermissionAnswer: vi.fn(async () => "answered"),
}));
vi.mock("../../utils/focusVisible", async (importOriginal) => {
  const { focusState } = await import("./workspaceShellMocks");
  return { ...(await importOriginal<typeof import("../../utils/focusVisible")>()), focusIsVisible: () => focusState.visible };
});
vi.mock("../../utils/interfaceSwitchAction", () => ({ switchInterface: vi.fn(async () => {}), onBeforeInterfaceSwitch: vi.fn(() => () => {}) }));

import { fakeFiles, perm } from "./workspaceShellMocks";
import { runAgentInfo, runSend } from "../../utils/backend-runs";
import { agentPermissionAnswer } from "../../utils/backend-agent";
import { ALLOW_ARM_MS } from "../permissionAnswers";
import { X, container, mountShell, radio, settle, useShellHarness } from "./workspaceShellHarness";
import { useTasks } from "../useTasks";
import { useTerminalSessions } from "../../composables/useTerminalSessions";
import { __resetRunsForTests } from "../useRuns";
import { summarizeSessions } from "../taskSummary";
import { sharedRunRecords } from "../runRecords";
import { tw } from "../../utils/workspaceStrings";
import { beforeEach } from "vitest";

useShellHarness();
beforeEach(() => {
  fake.onOutput = null;
  fake.onExit = null;
  fake.started = [];
  fake.nextId = 700;
  __resetRunsForTests();
  sessionStorage.clear();
});

const fixture = (name: string) => readFileSync(join(__dirname, "..", "runReaders", "__fixtures__", "claude", name + ".jsonl"), "utf8").split("\n").filter(Boolean);
const push = (name: string) => fixture(name).forEach((l) => fake.onOutput!(l + "\n"));
const form = () => document.querySelector<HTMLElement>(".base-modal");
const launcher = (what: string) => container.querySelector<HTMLElement>(`.ws-launcher [data-launch="${what}"]`);

async function type(text: string) {
  const area = form()!.querySelector<HTMLTextAreaElement>("textarea")!;
  area.value = text;
  area.dispatchEvent(new Event("input"));
  await settle();
}
async function startFromLauncher(prompt = "Reply with the single word one.") {
  useTasks().select(X);
  await settle();
  launcher("run")!.click();
  await vi.waitFor(() => expect(form()).not.toBeNull(), { timeout: 5000 });
  await settle();
  await type(prompt);
  form()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
  await settle();
}
const tabs = (path: string) => useTerminalSessions().tabsFor(path);

describe("WorkspaceShell — background runs", () => {
  it("the launcher's run button opens the form; Start lists a Run tab with no terminal host", async () => {
    await mountShell();
    await startFromLauncher();
    expect(fake.started).toHaveLength(1);
    expect(fake.started[0]).toMatchObject({ taskPath: X, agent: "claude", level: "write", maxTurns: 30, maxBudgetUsd: null, resume: null });
    expect(form()).toBeNull();
    const t = tabs(X);
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ type: "run", agentSeen: "claude", readOnly: true });
    await vi.waitFor(() => expect(container.querySelector(".ws-runview")).not.toBeNull(), { timeout: 5000 });
    // a run has no terminal host: only the run's own
    expect(container.querySelectorAll(".tp__host:not(.tp__host--run)")).toHaveLength(0);
    expect(container.querySelector(".ws-launcher")).toBeNull();
  });

  it("choosing Codex in the form starts a Codex run that stays alive through its turns", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    launcher("run")!.click();
    await vi.waitFor(() => expect(form()).not.toBeNull(), { timeout: 5000 });
    await settle();
    const codexRadio = form()!.querySelector<HTMLInputElement>('input[type="radio"][value="codex"]')!;
    codexRadio.click();
    codexRadio.dispatchEvent(new Event("change"));
    await settle();
    await type("List the files.");
    form()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await settle();
    expect(fake.started).toHaveLength(1);
    expect(fake.started[0]).toMatchObject({ taskPath: X, agent: "codex", level: "write", maxBudgetUsd: null, resume: null });
    const t = tabs(X);
    expect(t[0]).toMatchObject({ type: "run", agentSeen: "codex", readOnly: true });
    const cx = readFileSync(join(__dirname, "..", "runReaders", "__fixtures__", "codex", "follow-up.jsonl"), "utf8").split("\n").filter(Boolean);
    cx.forEach((l) => fake.onOutput!(l + "\n"));
    await settle();
    await vi.waitFor(() => expect(container.querySelector(".ws-runview__end")).not.toBeNull(), { timeout: 5000 });
    expect(t[0].alive).toBe(true);
    expect(t[0].status).toBe("yourTurn");
    expect(container.querySelector(".ws-runview__head")!.textContent).toContain("Codex · background run");
  });

  it("the stream drives the task: working, then your turn at the result", async () => {
    await mountShell();
    await startFromLauncher();
    const tab = tabs(X)[0];
    // up to and including the init line: the hook_* lines before it say nothing
    const all = fixture("allow-deny");
    all.slice(0, all.findIndex((l) => l.includes('"subtype":"init"')) + 1).forEach((l) => fake.onOutput!(l + "\n"));
    await settle();
    expect(tab.status).toBe("working");
    expect(summarizeSessions(tabs(X)).status).toBe("working");
    push("allow-deny");
    await settle();
    await vi.waitFor(() => expect(container.querySelector(".ws-runview__end")).not.toBeNull(), { timeout: 5000 });
    expect(tab.status).toBe("yourTurn");
    expect(tab.statusSource).toBe("run");
    expect(summarizeSessions(tabs(X)).status).toBe("yourTurn");
    expect(container.querySelector(".ws-runview__end")!.textContent).toContain("Done in 3 turns");
  });

  it("a changed-file link switches the task to Files mode and opens that change", async () => {
    await mountShell();
    await startFromLauncher();
    push("bash-edit");
    await vi.waitFor(() => expect(container.querySelector(".ws-runview__link")).not.toBeNull(), { timeout: 5000 });
    const link = [...container.querySelectorAll<HTMLButtonElement>(".ws-runview__link")].find((b) => b.textContent!.includes("hello.txt"))!;
    link.click();
    await settle();
    expect(radio("files").getAttribute("aria-checked")).toBe("true");
    expect(fakeFiles.opened).toEqual([`${X}:hello.txt`]);
  });

  it("the '+' menu offers Run in background on a task, and it opens the form", async () => {
    await mountShell();
    useTasks().select(X);
    await settle();
    launcher("shell")!.click();
    await settle();
    container.querySelector<HTMLButtonElement>(".tp__new")!.click();
    await settle();
    const item = [...container.querySelectorAll<HTMLButtonElement>('.tp__menu [role="menuitem"]')].find((b) => b.textContent!.includes(tw("run.menuItem")))!;
    expect(item).toBeDefined();
    item.click();
    await settle();
    expect(form()).not.toBeNull();
    expect(form()!.textContent).toContain(tw("run.formTitle"));
  });

  it("the main task has no run: no launcher button, no menu item", async () => {
    await mountShell();
    useTasks().select("/r1");
    await settle();
    expect(launcher("run")).toBeNull();
    expect(container.querySelector('.ws-launcher [data-launch-hint="run"]')!.textContent).toBe(tw("run.mainTaskHint"));
    launcher("shell")!.click();
    await settle();
    container.querySelector<HTMLButtonElement>(".tp__new")!.click();
    await settle();
    const items = [...container.querySelectorAll<HTMLButtonElement>('.tp__menu [role="menuitem"]')];
    expect(items.length).toBeGreaterThan(0);
    expect(items.some((b) => b.textContent!.includes(tw("run.menuItem")))).toBe(false);
  });

  it("an exit marks the tab dead and keeps it listed (a run never auto-closes)", async () => {
    await mountShell();
    await startFromLauncher();
    push("allow-deny");
    fake.onExit!(0);
    await vi.waitFor(() => expect(container.querySelector(".ws-runview")).not.toBeNull(), { timeout: 5000 });
    await settle();
    const tab = tabs(X)[0];
    expect(tab.alive).toBe(false);
    expect(tabs(X)).toHaveLength(1);
    expect(container.querySelector(".ws-runview")!.textContent).toContain("This run has ended: it finished.");
  });

  it("after a restart: an unfinished record shows 'GitWand closed', Continue starts --resume with its session id", async () => {
    // A record that never ended and has no tab (the page was reloaded, the process is gone).
    localStorage.setItem(
      "gitwand-runs",
      JSON.stringify({
        v: 1,
        runs: [
          { id: "old", taskPath: X, agent: "claude", title: "Fix the build", level: "read", maxTurns: 12, maxBudgetUsd: null, startedAt: Date.now() - 60_000, agentSessionId: "feedbeef-1234", endedAt: null, outcome: null, turns: null, costUsd: null, dismissed: false },
        ],
      }),
    );
    await mountShell();
    useTasks().select(X);
    await settle();
    await vi.waitFor(() => expect(container.querySelector(".ws-resume")).not.toBeNull(), { timeout: 5000 });
    expect(container.querySelector(".ws-resume")!.textContent).toContain("Fix the build");
    expect(container.querySelector(".ws-resume")!.textContent).toContain("GitWand closed");
    container.querySelector<HTMLElement>('[data-resume="continue"]')!.click();
    await vi.waitFor(() => expect(form()).not.toBeNull(), { timeout: 5000 });
    expect(form()!.textContent).toContain(tw("run.formTitleContinue"));
    await settle();
    await type("Carry on");
    form()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await settle();
    expect(fake.started[0]).toMatchObject({ taskPath: X, resume: "feedbeef-1234", level: "read", maxTurns: 12 });
  });

  it("Continue keeps the origin of the run it resumes", async () => {
    const origin = { kind: "bot", bot: "ci", botName: "Fix the CI", trigger: "ci-failed", actionKey: "fix-ci", prUrl: "https://x/pull/7", prNumber: 7, eventId: "e1" };
    localStorage.setItem(
      "gitwand-runs",
      JSON.stringify({
        v: 1,
        runs: [
          { id: "old", taskPath: X, agent: "claude", title: "Fix the build", level: "read", maxTurns: 12, maxBudgetUsd: null, startedAt: Date.now() - 60_000, agentSessionId: "feedbeef-1234", endedAt: null, outcome: null, turns: null, costUsd: null, dismissed: false, origin },
        ],
      }),
    );
    await mountShell();
    useTasks().select(X);
    await settle();
    await vi.waitFor(() => expect(container.querySelector(".ws-resume")).not.toBeNull(), { timeout: 5000 });
    container.querySelector<HTMLElement>('[data-resume="continue"]')!.click();
    await vi.waitFor(() => expect(form()).not.toBeNull(), { timeout: 5000 });
    await settle();
    await type("Carry on");
    form()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
    await settle();
    expect(fake.started[0]).toMatchObject({ resume: "feedbeef-1234" });
    const fresh = sharedRunRecords().all().find((r) => r.id !== "old")!;
    expect(fresh.origin).toEqual(origin);
  });

  it("Dismiss hides a run from the strip", async () => {
    localStorage.setItem(
      "gitwand-runs",
      JSON.stringify({
        v: 1,
        runs: [
          { id: "old", taskPath: X, agent: "claude", title: "Fix the build", level: "read", maxTurns: 12, maxBudgetUsd: null, startedAt: Date.now() - 60_000, agentSessionId: "feedbeef-1234", endedAt: Date.now() - 30_000, outcome: "done", turns: 1, costUsd: null, dismissed: false },
        ],
      }),
    );
    await mountShell();
    useTasks().select(X);
    await vi.waitFor(() => expect(container.querySelector(".ws-resume")).not.toBeNull(), { timeout: 5000 });
    container.querySelector<HTMLElement>('[data-resume="dismiss"]')!.click();
    await settle();
    expect(container.querySelector(".ws-resume")).toBeNull();
  });
});

// ─── Vibe and OpenCode runs, end to end in the shell ─────────────────

const agentFixture = (agent: string, name: string) =>
  readFileSync(join(__dirname, "..", "runReaders", "__fixtures__", agent, name + ".jsonl"), "utf8").split("\n").filter(Boolean);
const feedLines = (lines: string[]) => lines.forEach((l) => fake.onOutput!(l + "\n"));
/** The lines up to and including the first one that contains `marker`. */
const through = (lines: string[], marker: string) => lines.slice(0, lines.findIndex((l) => l.includes(marker)) + 1);
const after = (lines: string[], marker: string) => lines.slice(lines.findIndex((l) => l.includes(marker)) + 1);
const runTabs = () => tabs(X).filter((t) => t.type === "run");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** "+" menu, "Run in background…", pick the agent, type, Start. */
async function startFromMenu(agent: "vibe" | "opencode", prompt = "Create a.txt with one line.") {
  useTasks().select(X);
  await settle();
  launcher("shell")!.click();
  await settle();
  container.querySelector<HTMLButtonElement>(".tp__new")!.click();
  await settle();
  [...container.querySelectorAll<HTMLButtonElement>('.tp__menu [role="menuitem"]')].find((b) => b.textContent!.includes(tw("run.menuItem")))!.click();
  await vi.waitFor(() => expect(form()).not.toBeNull(), { timeout: 5000 });
  await settle();
  const pick = form()!.querySelector<HTMLInputElement>(`input[type="radio"][value="${agent}"]`)!;
  pick.click();
  pick.dispatchEvent(new Event("change"));
  await settle();
  await type(prompt);
  form()!.querySelector<HTMLButtonElement>(".bm-btn--primary")!.click();
  await settle();
}
async function followUp(text: string) {
  const area = container.querySelector<HTMLTextAreaElement>(".ws-runview__input")!;
  area.value = text;
  area.dispatchEvent(new Event("input"));
  await settle();
  [...container.querySelectorAll<HTMLButtonElement>(".ws-runview__btn--primary")].find((b) => b.textContent!.trim() === tw("run.send"))!.click();
  await settle();
}

describe("WorkspaceShell — Vibe runs", () => {
  it("'+' > Run in background > Vibe > Start: a Vibe Run tab, the limits sent, the tab alive through the turn exit, a follow-up in the same tab", async () => {
    vi.mocked(runAgentInfo).mockResolvedValue({ installed: true, supported: true, login: "apiKey", platformRefused: false });
    await mountShell();
    await startFromMenu("vibe");
    expect(fake.started).toHaveLength(1);
    expect(fake.started[0]).toMatchObject({ taskPath: X, agent: "vibe", level: "write", maxTurns: 30, maxBudgetUsd: expect.any(Number), resume: null });
    const t = runTabs();
    expect(t).toHaveLength(1);
    expect(t[0]).toMatchObject({ type: "run", agentSeen: "vibe", readOnly: true });
    await vi.waitFor(() => expect(container.querySelector(".ws-runview")).not.toBeNull(), { timeout: 5000 });
    expect(container.querySelector(".ws-runview__head")!.textContent).toContain("Vibe · background run");

    const lines = agentFixture("vibe", "follow-up");
    feedLines(through(lines, '"type":"gitwand/vibe-end"'));
    await settle();
    expect(t[0].status).toBe("yourTurn");
    expect(summarizeSessions(tabs(X)).status).toBe("yourTurn");
    // the per-turn process exits: the tab stays alive and waiting
    feedLines(through(after(lines, '"type":"gitwand/vibe-end"'), '"type":"gitwand/turn-exit"'));
    await settle();
    expect(t[0].alive).toBe(true);
    expect(t[0].status).toBe("yourTurn");
    expect(container.querySelector(".ws-runview__end")).not.toBeNull();

    await followUp("Now add a second line.");
    expect(runSend).toHaveBeenCalledWith(t[0].sessionId, "Now add a second line.");
    // the second turn lands in the same tab
    feedLines(after(lines, '"type":"gitwand/turn-exit"'));
    await settle();
    expect(runTabs()).toHaveLength(1);
    expect(container.querySelector(".ws-runview")!.textContent).toContain("Added the second line.");
    expect(t[0].status).toBe("yourTurn");
    expect(t[0].alive).toBe(true);
  });
});

describe("WorkspaceShell — OpenCode runs", () => {
  it("Start sends agent opencode with no dollar limit; the stream drives the row; a follow-up goes to the same run", async () => {
    vi.mocked(runAgentInfo).mockResolvedValue({ installed: true, supported: true, login: "unknown", platformRefused: false });
    await mountShell();
    await startFromMenu("opencode", "Create a.txt.");
    expect(fake.started[0]).toMatchObject({ taskPath: X, agent: "opencode", level: "write", maxBudgetUsd: null, resume: null });
    const t = runTabs();
    expect(t[0]).toMatchObject({ type: "run", agentSeen: "opencode", readOnly: true });
    await vi.waitFor(() => expect(container.querySelector(".ws-runview")).not.toBeNull(), { timeout: 5000 });
    expect(container.querySelector(".ws-runview__head")!.textContent).toContain("OpenCode · background run");

    const lines = agentFixture("opencode", "follow-up");
    const firstEnd = lines.findIndex((l) => l.includes("session.execution.succeeded"));
    feedLines(lines.slice(0, firstEnd - 1));
    await settle();
    expect(t[0].status).toBe("working");
    feedLines(lines.slice(firstEnd - 1, firstEnd + 1));
    await settle();
    expect(t[0].status).toBe("yourTurn");
    expect(t[0].alive).toBe(true);

    await followUp("Now add a second line.");
    expect(runSend).toHaveBeenCalledWith(t[0].sessionId, "Now add a second line.");
    feedLines(lines.slice(firstEnd + 1));
    await settle();
    expect(runTabs()).toHaveLength(1);
    expect(container.querySelector(".ws-runview")!.textContent).toContain("Added it.");
    expect(t[0].status).toBe("yourTurn");
  });

  it("a permission request for the run's session shows the card in the task, the row reads blocked, and Allow answers through the existing wrapper", async () => {
    vi.mocked(runAgentInfo).mockResolvedValue({ installed: true, supported: true, login: "unknown", platformRefused: false });
    await mountShell();
    await startFromMenu("opencode", "Run ls.");
    const tab = runTabs()[0];
    const lines = agentFixture("opencode", "permission-denied");
    feedLines(through(lines, '"session.tool.called"'));
    await settle();
    expect(tab.status).toBe("working");
    await vi.waitFor(() => expect(perm.emit).not.toBeNull(), { timeout: 5000 });
    const requestId = "e".repeat(32);
    perm.emit!({
      kind: "added",
      request: {
        requestId,
        sessionId: tab.sessionId,
        toolName: "shell",
        summary: { text: "ls", detail: null, lineCount: null, truncated: false },
        receivedAt: 1,
      },
    });
    await settle();
    const card = container.querySelector(".ws-frame-perms .ws-perm");
    expect(card).not.toBeNull();
    expect(tab.status).toBe("blocked");
    expect(summarizeSessions(tabs(X)).status).toBe("blocked");
    await sleep(ALLOW_ARM_MS + 20);
    [...card!.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === tw("perm.allow"))!.click();
    await settle();
    expect(agentPermissionAnswer).toHaveBeenCalledWith(requestId, "allow", undefined);
    // answered from GitWand: the run goes on
    expect(tab.status).toBe("working");
  });

  it.each([
    ["a gitwand/denied line", '"type":"gitwand/denied"'],
    ["a session.tool.failed line", '"type":"session.tool.failed"'],
  ])("a request resolved without GitWand's answer leaves blocked when %s is fed", async (_name, marker) => {
    vi.mocked(runAgentInfo).mockResolvedValue({ installed: true, supported: true, login: "unknown", platformRefused: false });
    await mountShell();
    await startFromMenu("opencode", "Run ls.");
    const tab = runTabs()[0];
    const lines = agentFixture("opencode", "permission-denied");
    feedLines(through(lines, '"session.tool.called"'));
    await settle();
    await vi.waitFor(() => expect(perm.emit).not.toBeNull(), { timeout: 5000 });
    const requestId = "f".repeat(32);
    perm.emit!({
      kind: "added",
      // a tool name of its own: the hook deduper drops an identical event of the same session within 250 ms
      request: { requestId, sessionId: tab.sessionId, toolName: marker.includes("denied") ? "shell" : "bash", summary: { text: "ls", detail: null, lineCount: null, truncated: false }, receivedAt: 1 },
    });
    await settle();
    expect(tab.status).toBe("blocked");
    // timed out or answered elsewhere: the card goes, the row still waits for the stream
    perm.emit!({ kind: "resolved", requestId, by: "terminal" });
    await settle();
    expect(tab.status).toBe("blocked");
    // the denial (or the failed tool) is what moves the run on
    const next = lines.filter((l) => l.includes(marker));
    expect(next).toHaveLength(1);
    feedLines(next);
    await settle();
    expect(tab.status).toBe("working");
  });
});
