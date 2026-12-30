import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
}));

import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { agentTabIn, createActiveTracker } from "../agentTab";

const SCOPES = ["/r", "/other"];
let tracker: ReturnType<typeof createActiveTracker>;
const pick = (s: ReturnType<typeof useTerminalSessions>, scope: string) =>
  agentTabIn(s.tabsFor(scope), tracker.lastActiveAt);

let now = 1000;

/** Opens a tab whose session exit the test fires. */
async function open(
  s: ReturnType<typeof useTerminalSessions>,
  type: "shell" | "claude" | "run",
  scope = "/r",
) {
  let exit: (code: number | null) => void = () => {};
  const tab = await s.openTab(scope, scope, () => {}, {
    type,
    ...(type === "run" ? { agent: "claude" as const } : {}),
    spawn: async (_o, onExit) => {
      exit = onExit;
      return 5;
    },
  });
  return { tab, exit: (code: number | null) => exit(code) };
}

describe("agentTabIn", () => {
  beforeEach(() => {
    __resetForTests();
    now = 1000;
    tracker?.stop();
    vi.spyOn(Date, "now").mockImplementation(() => (now += 10));
    tracker = createActiveTracker(useTerminalSessions(), () => SCOPES);
  });
  afterEach(() => {
    tracker.stop();
    vi.restoreAllMocks();
  });

  it("never picks a run tab: it takes messages through its own form", async () => {
    const s = useTerminalSessions();
    const { tab } = await open(s, "run");
    expect(tab.agentSeen).toBe("claude");
    expect(pick(s, "/r")).toBeNull();
  });

  it("active shell, older agent tab -> the agent tab", async () => {
    const s = useTerminalSessions();
    const { tab: agent } = await open(s, "claude");
    await open(s, "shell");
    expect(pick(s, "/r")?.id).toBe(agent.id);
  });

  it("two agent tabs -> the one active last", async () => {
    const s = useTerminalSessions();
    const { tab: a } = await open(s, "claude");
    const { tab: b } = await open(s, "claude");
    expect(pick(s, "/r")?.id).toBe(b.id);
    s.setActive("/r", a.id);
    expect(pick(s, "/r")?.id).toBe(a.id);
  });

  it("exited agent tab -> null", async () => {
    const s = useTerminalSessions();
    const { exit } = await open(s, "claude");
    exit(0);
    expect(pick(s, "/r")).toBeNull();
  });

  it("no agent tab -> null", async () => {
    const s = useTerminalSessions();
    await open(s, "shell");
    expect(pick(s, "/r")).toBeNull();
  });

  it("another scope's agent is ignored", async () => {
    const s = useTerminalSessions();
    await open(s, "claude", "/other");
    expect(pick(s, "/r")).toBeNull();
  });

  it("the tracker stamps on switch", async () => {
    const s = useTerminalSessions();
    const { tab: a } = await open(s, "claude");
    const { tab: b } = await open(s, "claude");
    const before = tracker.lastActiveAt(a.id);
    s.setActive("/r", a.id);
    expect(tracker.lastActiveAt(a.id)).toBeGreaterThan(before);
    expect(tracker.lastActiveAt(a.id)).toBeGreaterThan(tracker.lastActiveAt(b.id));
    expect(tracker.lastActiveAt(9999)).toBe(0);
  });

  it("a closed tab's stamp is dropped", async () => {
    const s = useTerminalSessions();
    const { tab: a } = await open(s, "claude");
    const { tab: b } = await open(s, "claude");
    expect(tracker.lastActiveAt(b.id)).toBeGreaterThan(0);
    await s.closeTab("/r", b.id); // falls back to a: a run, b is gone
    expect(tracker.lastActiveAt(b.id)).toBe(0);
    expect(tracker.lastActiveAt(a.id)).toBeGreaterThan(0);
  });
});
