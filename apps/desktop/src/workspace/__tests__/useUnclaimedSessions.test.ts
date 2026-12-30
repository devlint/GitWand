import { describe, expect, it, vi } from "vitest";
import type { TerminalSessionInfo } from "../../utils/backend";
import type { ConfirmOptions } from "../useConfirmDialog";
import { kindLabel, useUnclaimedSessions } from "../useUnclaimedSessions";
import { tw } from "../../utils/workspaceStrings";

function info(id: number, cwd: string, kind: string, alive = true, exitCode: number | null = null): TerminalSessionInfo {
  return { id, cwd, kind, alive, exitCode, cols: 80, rows: 24 };
}

const CLAUDE = info(1, "/repo/src", "claude");
const SHELL = info(2, "/elsewhere", "shell");
const CODEX_ENDED = info(3, "/repo/.worktrees/a/lib", "codex", false, 0);

function setup(
  list: TerminalSessionInfo[],
  answer = true,
  hooks: { close?: (id: number) => Promise<void>; duringConfirm?: () => void } = {},
) {
  const closed: number[] = [];
  const opened: Array<[string, number]> = [];
  const asked: ConfirmOptions[] = [];
  const u = useUnclaimedSessions({
    unclaimed: () => list,
    taskPaths: () => ["/repo", "/repo/.worktrees/a"],
    close: vi.fn(async (id: number) => {
      closed.push(id);
      await hooks.close?.(id);
    }),
    openInTask: vi.fn(async (path: string, i: TerminalSessionInfo) => {
      opened.push([path, i.id]);
    }),
    confirm: vi.fn(async (o: ConfirmOptions) => {
      asked.push(o);
      hooks.duringConfirm?.();
      return answer;
    }),
  });
  return { u, closed, opened, asked };
}

describe("useUnclaimedSessions", () => {
  it("marks live agents and finds the deepest task holding the cwd", () => {
    const { u } = setup([CLAUDE, SHELL, CODEX_ENDED]);
    expect(u.rows.value.map((r) => [r.info.id, r.agent, r.openIn])).toEqual([
      [1, true, "/repo"],
      [2, false, null],
      [3, false, "/repo/.worktrees/a"],
    ]);
  });

  it("a command session is not an agent", () => {
    const { u } = setup([info(4, "/repo", "command")]);
    expect(u.rows.value[0].agent).toBe(false);
  });

  it("closeOne asks once for a live agent and closes only on yes", async () => {
    const no = setup([CLAUDE], false);
    await no.u.closeOne(1);
    expect(no.asked).toHaveLength(1);
    expect(no.closed).toEqual([]);
    const yes = setup([CLAUDE], true);
    await yes.u.closeOne(1);
    expect(yes.asked).toHaveLength(1);
    expect(yes.asked[0].danger).toBe(true);
    expect(yes.closed).toEqual([1]);
  });

  it("closeOne closes a shell or an ended agent without asking", async () => {
    const s = setup([SHELL, CODEX_ENDED]);
    await s.u.closeOne(2);
    await s.u.closeOne(3);
    expect(s.asked).toEqual([]);
    expect(s.closed).toEqual([2, 3]);
  });

  it("closeAll asks once when a live agent is among them, then closes every row", async () => {
    const s = setup([CLAUDE, SHELL, CODEX_ENDED, info(5, "/x", "opencode")]);
    await s.u.closeAll();
    expect(s.asked).toHaveLength(1);
    expect(s.closed.sort()).toEqual([1, 2, 3, 5]);
  });

  it("closeAll closes nothing on no", async () => {
    const s = setup([CLAUDE, SHELL], false);
    await s.u.closeAll();
    expect(s.closed).toEqual([]);
  });

  it("closeAll asks nothing without a live agent", async () => {
    const s = setup([SHELL, CODEX_ENDED]);
    await s.u.closeAll();
    expect(s.asked).toEqual([]);
    expect(s.closed.sort()).toEqual([2, 3]);
  });

  it("open sends the row to the task holding its cwd", async () => {
    const s = setup([CLAUDE, SHELL]);
    await s.u.open(1);
    await s.u.open(2); // no task holds it: nothing
    expect(s.opened).toEqual([["/repo", 1]]);
  });

  it("closeOne closes nothing when the session was taken during the dialog", async () => {
    const list = [CLAUDE];
    const s = setup(list, true, { duringConfirm: () => list.splice(0) });
    await s.u.closeOne(1);
    expect(s.asked).toHaveLength(1);
    expect(s.closed).toEqual([]);
  });

  it("closeAll closes only the sessions still unclaimed after the dialog", async () => {
    const list = [CLAUDE, SHELL, CODEX_ENDED];
    const s = setup(list, true, { duringConfirm: () => list.splice(1, 1) });
    await s.u.closeAll();
    expect(s.closed.sort()).toEqual([1, 3]);
  });

  it("closeAll tries every close and rejects with the first failure", async () => {
    const s = setup([SHELL, CODEX_ENDED, info(6, "/y", "shell")], true, {
      close: async (id) => {
        if (id !== 6) throw new Error(`fail ${id}`);
      },
    });
    await expect(s.u.closeAll()).rejects.toThrow("fail 2");
    expect(s.closed.sort()).toEqual([2, 3, 6]);
  });

  it("closeOne lets a failed close through, and the row stays", async () => {
    const list = [SHELL];
    const s = setup(list, true, {
      close: async () => {
        throw new Error("nope");
      },
    });
    await expect(s.u.closeOne(2)).rejects.toThrow("nope");
    expect(s.u.rows.value.map((r) => r.info.id)).toEqual([2]);
  });
});

describe("kindLabel", () => {
  it("translates shell and command, names agents as products", () => {
    expect(kindLabel("shell")).toBe(tw("unclaimed.kindShell"));
    expect(kindLabel("command")).toBe(tw("unclaimed.kindCommand"));
    expect(kindLabel("claude")).toBe("Claude Code");
    expect(kindLabel("opencode")).toBe("OpenCode");
    expect(kindLabel("run:claude")).toBe("Claude Code");
  });
});
