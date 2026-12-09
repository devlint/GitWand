/**
 * The workspace's one "send a text to the task's agent" service (v4, slice 16):
 * target, sanitising, mode switch and switch-back, paste, in-flight guard,
 * disabled reason. The sessions are a reactive stand-in.
 */
import { describe, it, expect, vi } from "vitest";
import { nextTick, reactive, ref } from "vue";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import type { TaskMode } from "../useTaskMode";
import { createAgentSend } from "../agentSend";

const P = "/r1.worktrees/fix";

function tab(id: number, over: Partial<TerminalTab> = {}): TerminalTab {
  return { id, sessionId: id, alive: true, agentSeen: "claude", type: "claude", ...over } as TerminalTab;
}

function setup(tabs: TerminalTab[], startMode: TaskMode = "integration") {
  const paths = ref<string[]>([P]);
  const list = reactive(tabs) as TerminalTab[];
  const active = ref<number | null>(tabs[0]?.id ?? null);
  const mode = ref<TaskMode>(startMode);
  const calls: string[] = [];
  const result = ref(true);
  const paste = vi.fn(async (_id: number, _text: string) => {
    calls.push("paste");
    return result.value;
  });
  const surface = ref<{ pasteText: typeof paste } | undefined>({ pasteText: paste });
  const s = createAgentSend({
    sessions: {
      tabsFor: (p) => (p === P ? list : []),
      activeTabId: (p) => (p === P ? active.value : null),
      setActive: (_p, id) => {
        calls.push(`active:${id}`);
        active.value = id;
      },
    },
    taskPaths: () => paths.value,
    modeOf: () => mode.value,
    setMode: (_p, m) => {
      calls.push(`mode:${m}`);
      mode.value = m;
    },
    surface: () => surface.value,
  });
  return { s, list, active, mode, calls, paste, result, surface, paths };
}

describe("createAgentSend", () => {
  it("pastes into the last-used live agent tab, switching to session", async () => {
    const h = setup([tab(1), tab(2), tab(3, { agentSeen: null, type: "shell" })]);
    h.active.value = 2;
    await nextTick();
    h.active.value = 3;
    await nextTick();
    h.calls.length = 0;
    expect(await h.s.api.send(P, "hello")).toBe("pasted");
    expect(h.calls).toEqual(["mode:session", "active:2", "paste"]);
    expect(h.paste).toHaveBeenCalledWith(2, "hello");
    h.s.stop();
  });

  it("sanitises and trims the text", async () => {
    const h = setup([tab(1)]);
    expect(await h.s.api.send(P, "a\x1b[31mb\r\n\n")).toBe("pasted");
    expect(h.paste).toHaveBeenCalledWith(1, "ab");
  });

  it("an empty text is \"failed\" before any switch", async () => {
    const h = setup([tab(1)]);
    expect(await h.s.api.send(P, "\x1b[0m \n")).toBe("failed");
    expect(h.calls).toEqual([]);
  });

  it("no agent tab → \"failed\", mode untouched", async () => {
    const h = setup([tab(1, { alive: false }), tab(2, { agentSeen: null, type: "shell" })]);
    expect(await h.s.api.send(P, "x")).toBe("failed");
    expect(h.calls).toEqual([]);
    expect(h.mode.value).toBe("integration");
  });

  it("no surface → \"failed\", mode untouched", async () => {
    const h = setup([tab(1), tab(2)]);
    h.surface.value = undefined;
    expect(await h.s.api.send(P, "x")).toBe("failed");
    expect(h.calls).toEqual([]);
    expect(h.active.value).toBe(1);
  });

  it("refused paste switches back to the mode before", async () => {
    const h = setup([tab(1)], "integration");
    h.result.value = false;
    expect(await h.s.api.send(P, "x")).toBe("failed");
    expect(h.calls).toEqual(["mode:session", "active:1", "paste", "mode:integration"]);
  });

  it("refused paste on a task removed meanwhile does not switch back", async () => {
    const h = setup([tab(1)], "integration");
    h.paste.mockImplementationOnce(async () => {
      h.calls.push("paste");
      h.paths.value = [];
      return false;
    });
    expect(await h.s.api.send(P, "x")).toBe("failed");
    expect(h.calls).toEqual(["mode:session", "active:1", "paste"]);
  });

  it("refused paste from session stays in session", async () => {
    const h = setup([tab(1)], "session");
    h.result.value = false;
    expect(await h.s.api.send(P, "x")).toBe("failed");
    expect(h.calls).toEqual(["mode:session", "active:1", "paste"]);
  });

  it("refused paste after the user moved away does not switch back", async () => {
    const h = setup([tab(1)], "integration");
    h.paste.mockImplementationOnce(async () => {
      h.calls.push("paste");
      h.mode.value = "files";
      return false;
    });
    expect(await h.s.api.send(P, "x")).toBe("failed");
    expect(h.calls).toEqual(["mode:session", "active:1", "paste"]);
    expect(h.mode.value).toBe("files");
  });

  it("a throw is \"failed\" (with switch-back), no unhandled rejection", async () => {
    const h = setup([tab(1)], "files");
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      h.paste.mockImplementationOnce(async () => {
        h.calls.push("paste");
        throw new Error("boom");
      });
      expect(await h.s.api.send(P, "x")).toBe("failed");
      expect(h.calls).toEqual(["mode:session", "active:1", "paste", "mode:files"]);
      expect(h.s.api.busy()).toBe(false);
      expect(await h.s.api.send(P, "x")).toBe("pasted");
      await new Promise((r) => setTimeout(r, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a second send while one runs → \"ignored\"; busy() meanwhile", async () => {
    const h = setup([tab(1)]);
    let release: (v: boolean) => void = () => {};
    h.paste.mockImplementationOnce(() => new Promise<boolean>((r) => (release = r)));
    expect(h.s.api.busy()).toBe(false);
    const first = h.s.api.send(P, "x");
    expect(h.s.api.busy()).toBe(true);
    expect(await h.s.api.send(P, "y")).toBe("ignored");
    await vi.waitFor(() => expect(h.paste).toHaveBeenCalledTimes(1));
    release(true);
    expect(await first).toBe("pasted");
    expect(h.s.api.busy()).toBe(false);
    expect(h.paste).toHaveBeenCalledTimes(1);
  });

  it("disabledReason: null with a live agent tab, the reason without; it follows the tab list", () => {
    const h = setup([tab(1, { agentSeen: null, type: "shell" })]);
    expect(h.s.api.disabledReason(P)).toBe("Start an agent in this task");
    h.list.push(tab(2));
    expect(h.s.api.disabledReason(P)).toBeNull();
    h.list[1].alive = false;
    expect(h.s.api.disabledReason(P)).toBe("Start an agent in this task");
    expect(h.s.api.disabledReason("/other")).toBe("Start an agent in this task");
  });
});
