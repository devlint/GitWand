/**
 * The workspace's "send to the task's agent" (v4, slice 15): target, mode
 * switch, paste, disabled reason, failure line, built on a real
 * `createAgentSend` (slice 16). The sessions are a reactive stand-in; the
 * shell-level wiring is in WorkspacePrSend.test.ts.
 */
import { describe, it, expect, vi } from "vitest";
import { nextTick, reactive, ref } from "vue";
import type { PrReviewComment } from "../../utils/backend-pr";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import { createPrSendToAgent, PR_SEND_PROVIDE_KEY } from "../usePrSendToAgent";
import { createAgentSend } from "../agentSend";
import type { TaskMode } from "../useTaskMode";
import { PR_SEND_KEY } from "../../composables/usePrPane";
import { formatReviewForAgent, sendableThreads } from "../agentReviewText";

const P = "/r1.worktrees/fix";

function c(o: Partial<PrReviewComment>): PrReviewComment {
  return {
    id: 1, body: "b", author: "devlint", created_at: "2026-12-09T10:00:00Z", updated_at: "",
    path: "a.txt", line: 1, original_line: 1, side: "RIGHT", start_line: null, start_side: null,
    in_reply_to_id: null, ...o,
  } as PrReviewComment;
}
const COMMENTS = [
  c({ id: 1, path: "a.txt", line: 1, body: "first" }),
  c({ id: 2, path: "b.txt", line: 4, body: "second" }),
  c({ id: 3, path: "c.txt", line: 2, body: "done", resolved: true }),
];

function tab(id: number, over: Partial<TerminalTab> = {}): TerminalTab {
  return { id, sessionId: id, alive: true, agentSeen: "claude", type: "claude" , ...over } as TerminalTab;
}

function setup(tabs: TerminalTab[]) {
  const list = reactive(tabs) as TerminalTab[];
  const active = ref<number | null>(tabs[0]?.id ?? null);
  const calls: string[] = [];
  const paste = vi.fn(async (_id: number, _text: string) => {
    calls.push("paste");
    return result.value;
  });
  const result = ref(true);
  const surface = ref<{ pasteText: typeof paste } | undefined>({ pasteText: paste });
  const number = ref<number | null>(14);
  const path = ref<string | null>(P);
  const mode = ref<TaskMode>("session");
  const agent = createAgentSend({
    sessions: {
      tabsFor: (p) => (p === P ? list : []),
      activeTabId: (p) => (p === P ? active.value : null),
      setActive: (_p, id) => {
        calls.push(`active:${id}`);
        active.value = id;
      },
    },
    taskPaths: () => [P],
    modeOf: () => mode.value,
    setMode: (_p, m) => {
      calls.push(`mode:${m}`);
      mode.value = m;
    },
    surface: () => surface.value,
  });
  const pr = createPrSendToAgent({
    send: agent.api,
    path: () => path.value,
    prNumber: () => number.value,
    branch: () => "task/fix",
  });
  const s = {
    ...pr,
    stop() {
      pr.stop();
      agent.stop();
    },
  };
  return { s, list, active, mode, calls, paste, result, surface, number, path };
}

describe("createPrSendToAgent", () => {
  it("provides under the very key the PR components inject", () => {
    expect(PR_SEND_PROVIDE_KEY).toBe(PR_SEND_KEY);
  });

  it("send all: Session, the agent tab active, then the formatted text pasted", async () => {
    const h = setup([tab(1, { agentSeen: null, type: "shell" }), tab(2)]);
    expect(h.s.api.disabledReason.value).toBeNull();
    expect(h.s.api.labels.value).toEqual({ one: "Send to agent", all: "Send all to agent", none: "No unresolved review comments" });
    expect(h.s.api.sendableCount(COMMENTS)).toBe(2);
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalled());
    expect(h.calls).toEqual(["mode:session", "active:2", "paste"]);
    expect(h.paste).toHaveBeenCalledWith(2, formatReviewForAgent({ number: 14, branch: "task/fix", threads: sendableThreads(COMMENTS) }));
    expect(h.paste.mock.calls[0][1]).not.toMatch(/[\r\n]$/);
    expect(h.s.error.value).toBeNull();
    h.s.stop();
  });

  it("one thread: only that thread", async () => {
    const h = setup([tab(1)]);
    h.s.api.send(COMMENTS, 2);
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalled());
    const text = h.paste.mock.calls[0][1];
    expect(text).toContain("second");
    expect(text).not.toContain("first");
  });

  it("nothing sendable (or the thread is resolved): no-op", async () => {
    const h = setup([tab(1)]);
    h.s.api.send(COMMENTS, 3);
    h.s.api.send([COMMENTS[2]], null);
    await nextTick();
    await nextTick();
    expect(h.calls).toEqual([]);
    expect(h.s.error.value).toBeNull();
  });

  it("no live agent: the reason, and it follows the tab list", async () => {
    const h = setup([tab(1, { agentSeen: null, type: "shell" }), tab(2, { alive: false })]);
    expect(h.s.api.disabledReason.value).toBe("Start an agent in this task");
    h.list.push(tab(3));
    expect(h.s.api.disabledReason.value).toBeNull();
    h.list[2].alive = false;
    expect(h.s.api.disabledReason.value).toBe("Start an agent in this task");
  });

  it("the most recently active agent tab is the target", async () => {
    const h = setup([tab(1), tab(2), tab(3, { agentSeen: null, type: "shell" })]);
    h.active.value = 2;
    await nextTick();
    h.active.value = 3;
    await nextTick();
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalled());
    expect(h.paste.mock.calls[0][0]).toBe(2);
  });

  it("agent gone at click time: failure line, nothing pasted, no mode change", async () => {
    const h = setup([tab(1)]);
    h.list[0].alive = false;
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.s.error.value).toBe("Could not paste into the agent's terminal"));
    expect(h.calls).toEqual([]);
  });

  it("paste false or no surface: failure line; the next send clears it", async () => {
    const h = setup([tab(1)]);
    h.result.value = false;
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.s.error.value).toBe("Could not paste into the agent's terminal"));
    h.result.value = true;
    h.s.api.send(COMMENTS, 1);
    expect(h.s.error.value).toBeNull();
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalledTimes(2));
    expect(h.s.error.value).toBeNull();
    h.surface.value = undefined;
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.s.error.value).toBe("Could not paste into the agent's terminal"));
  });

  it("a second send while one runs (a double click) is ignored; the next one after it goes", async () => {
    const h = setup([tab(1)]);
    let release: (v: boolean) => void = () => {};
    h.paste.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)));
    h.s.api.send(COMMENTS, null);
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalledTimes(1));
    h.s.api.send(COMMENTS, 1);
    await nextTick();
    await nextTick();
    expect(h.paste).toHaveBeenCalledTimes(1);
    // One mode switch and one activation (the held paste does not record itself).
    expect(h.calls).toEqual(["mode:session", "active:1"]);
    release(true);
    await vi.waitFor(() => expect(h.s.error.value).toBeNull());
    await nextTick();
    h.s.api.send(COMMENTS, 1);
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalledTimes(2));
  });

  it("an ignored double click keeps the running send's failure line", async () => {
    const h = setup([tab(1)]);
    let release: (v: boolean) => void = () => {};
    h.paste.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)));
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalledTimes(1));
    h.s.api.send(COMMENTS, null);
    release(false);
    await vi.waitFor(() => expect(h.s.error.value).toBe("Could not paste into the agent's terminal"));
  });

  it("a refused paste switches the task back to the mode it was in", async () => {
    const h = setup([tab(1)]);
    h.mode.value = "integration";
    h.result.value = false;
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.s.error.value).toBe("Could not paste into the agent's terminal"));
    expect(h.calls).toEqual(["mode:session", "active:1", "paste", "mode:integration"]);
  });

  it("no surface for the path: failure line, mode and active tab unchanged", async () => {
    const h = setup([tab(1), tab(2)]);
    h.surface.value = undefined;
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.s.error.value).toBe("Could not paste into the agent's terminal"));
    expect(h.calls).toEqual([]);
    expect(h.active.value).toBe(1);
  });

  it("a paste failing after the PR view moved to another task sets no failure line", async () => {
    const h = setup([tab(1)]);
    let release: (v: boolean) => void = () => {};
    h.paste.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)));
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalledTimes(1));
    h.path.value = "/other";
    await nextTick();
    release(false);
    await nextTick();
    await nextTick();
    await new Promise((r) => setTimeout(r, 0));
    expect(h.s.error.value).toBeNull();
  });

  it("setMode or pasteText throwing: the failure line, no unhandled rejection, the next send goes", async () => {
    const h = setup([tab(1)]);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      h.paste.mockImplementationOnce(async () => {
        throw new Error("boom");
      });
      h.s.api.send(COMMENTS, null);
      await vi.waitFor(() => expect(h.s.error.value).toBe("Could not paste into the agent's terminal"));
      h.s.api.send(COMMENTS, null);
      await vi.waitFor(() => expect(h.paste).toHaveBeenCalledTimes(2));
      expect(h.s.error.value).toBeNull();
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
    // setMode throwing: the same.
    const g = setup([tab(1)]);
    const a2 = createAgentSend({
      sessions: { tabsFor: () => g.list, activeTabId: () => 1, setActive: () => {} },
      taskPaths: () => [P],
      modeOf: () => "integration",
      setMode: () => {
        throw new Error("mode");
      },
      surface: () => ({ pasteText: g.paste }),
    });
    const s2 = createPrSendToAgent({ send: a2.api, path: () => P, prNumber: () => 14, branch: () => "task/fix" });
    s2.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(s2.error.value).toBe("Could not paste into the agent's terminal"));
    expect(g.paste).not.toHaveBeenCalled();
    s2.stop();
    a2.stop();
  });

  it("another task's PR view clears the failure line", async () => {
    const h = setup([tab(1)]);
    h.result.value = false;
    h.s.api.send(COMMENTS, null);
    await vi.waitFor(() => expect(h.s.error.value).toBe("Could not paste into the agent's terminal"));
    h.path.value = "/other";
    await nextTick();
    expect(h.s.error.value).toBeNull();
    expect(h.s.api.disabledReason.value).toBe("Start an agent in this task");
    h.s.stop();
  });
});
