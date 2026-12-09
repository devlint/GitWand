import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  terminalOpen: vi.fn(async () => 42),
  terminalWrite: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalClose: vi.fn(async () => {}),
  terminalAttach: vi.fn(async () => {}),
}));

import { useTerminalSessions, __resetForTests } from "../../composables/useTerminalSessions";
import { agentTabIn } from "../agentTab";

const pick = (s: ReturnType<typeof useTerminalSessions>, scope: string) => agentTabIn(s.tabsFor(scope));

let now = 1000;

/** Opens a tab whose session exit the test fires. */
async function open(
  s: ReturnType<typeof useTerminalSessions>,
  type: "shell" | "claude",
  scope = "/r",
) {
  let exit: (code: number | null) => void = () => {};
  const tab = await s.openTab(scope, scope, () => {}, {
    type,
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
    vi.spyOn(Date, "now").mockImplementation(() => (now += 10));
  });
  afterEach(() => vi.restoreAllMocks());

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

  it("a close that falls back to another tab stamps it", async () => {
    const s = useTerminalSessions();
    const { tab: a } = await open(s, "claude");
    const { tab: b } = await open(s, "claude");
    const { tab: c } = await open(s, "shell");
    s.setActive("/r", a.id);
    s.setActive("/r", c.id);
    await s.closeTab("/r", c.id); // falls back to the last tab, b
    expect(pick(s, "/r")?.id).toBe(b.id);
  });
});
