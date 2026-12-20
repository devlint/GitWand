import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { reactive } from "vue";
import type { PermissionEvent, PermissionRequestInfo } from "../../utils/agentPermissions";

const h = vi.hoisted(() => ({
  cbs: [] as Array<(e: unknown) => void>,
  pending: [] as unknown[],
  attach: vi.fn(async () => {}),
  detach: vi.fn(async () => {}),
  beacon: vi.fn(() => true),
  off: vi.fn(),
  answer: vi.fn(async (..._args: unknown[]): Promise<string> => "answered"),
  noteAnswered: vi.fn(),
  handleHookEvent: vi.fn(),
  tabBySession: vi.fn((_id: number): unknown => null),
  pendingFn: vi.fn(async (): Promise<unknown[]> => {
    if (h.pendingFails) throw new Error("hub gone");
    return h.pendingGate ? h.pendingGate : h.pending;
  }),
  pendingGate: null as Promise<unknown[]> | null,
  pendingFails: false,
  subscribeGate: null as Promise<() => void> | null,
}));
vi.mock("../../utils/backend-agent", () => ({
  agentPermissionsAttach: h.attach,
  agentPermissionsDetach: h.detach,
  agentPermissionsDetachOnUnload: h.beacon,
  agentPermissionsPending: h.pendingFn,
  agentPermissionAnswer: h.answer,
  onAgentPermission: vi.fn(async (cb: (e: unknown) => void) => {
    h.cbs.push(cb);
    return h.subscribeGate ? h.subscribeGate : h.off;
  }),
}));
vi.mock("../../composables/useAgentStatus", () => ({ noteAnswered: h.noteAnswered, handleHookEvent: h.handleHookEvent }));
vi.mock("../../composables/useTerminalSessions", () => ({ useTerminalSessions: () => ({ tabBySession: h.tabBySession }) }));

import { sessionHasPendingRequest, startPermissionRequests } from "../usePermissionRequests";

const req = (id: string, sessionId: number, receivedAt: number): PermissionRequestInfo => ({
  requestId: id,
  sessionId,
  toolName: "Bash",
  summary: { text: "ls", detail: null, lineCount: null, truncated: false },
  receivedAt,
});
const emit = (e: PermissionEvent) => h.cbs.forEach((cb) => cb(e));
const flush = () => new Promise((r) => setTimeout(r, 0));

describe("usePermissionRequests", () => {
  const tabs = reactive<Record<number, { scope: string; tabId: number }>>({ 3: { scope: "s", tabId: 7 } });
  const locate = (id: number) => tabs[id] ?? null;

  beforeEach(() => {
    vi.clearAllMocks();
    h.cbs.length = 0;
    h.pending = [];
    h.pendingGate = null;
    h.pendingFails = false;
    h.subscribeGate = null;
    for (const k of Object.keys(tabs)) delete tabs[Number(k)];
    tabs[3] = { scope: "s", tabId: 7 };
  });

  it("lists an added request, oldest first", async () => {
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("b", 3, 20) });
    emit({ kind: "added", request: req("a", 3, 10) });
    expect(api.list.value.map((r) => r.requestId)).toEqual(["a", "b"]);
    api.stop();
  });

  it("says whether a session still has a request waiting, while the store runs", async () => {
    const api = startPermissionRequests({ locate });
    await flush();
    expect(sessionHasPendingRequest(3)).toBe(false);
    emit({ kind: "added", request: req("a", 3, 10) });
    expect(sessionHasPendingRequest(3)).toBe(true);
    expect(sessionHasPendingRequest(4)).toBe(false);
    emit({ kind: "resolved", requestId: "a", by: "terminal" });
    expect(sessionHasPendingRequest(3)).toBe(false);
    emit({ kind: "added", request: req("b", 3, 11) });
    api.stop();
    expect(sessionHasPendingRequest(3)).toBe(false);
  });

  it("removes a request on resolved", async () => {
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    emit({ kind: "resolved", requestId: "a", by: "terminal" });
    expect(api.list.value).toEqual([]);
    api.stop();
  });

  it("reloads the pending list on start", async () => {
    h.pending = [req("a", 3, 10)];
    const api = startPermissionRequests({ locate });
    await flush();
    expect(h.attach).toHaveBeenCalled();
    expect(api.list.value.map((r) => r.requestId)).toEqual(["a"]);
    emit({ kind: "added", request: req("a", 3, 10) });
    expect(api.list.value).toHaveLength(1);
    api.stop();
  });

  it("forTab maps through locate", async () => {
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    emit({ kind: "added", request: req("b", 9, 11) });
    expect(api.forTab("s", 7).map((r) => r.requestId)).toEqual(["a"]);
    expect(api.list.value.find((r) => r.requestId === "a")).toMatchObject({ scope: "s", tabId: 7 });
    api.stop();
  });

  it("keeps a request with no tab yet, and finds its tab later", async () => {
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("b", 9, 11) });
    expect(api.list.value[0]).toMatchObject({ scope: null, tabId: null });
    expect(api.forTab("s", 8)).toEqual([]);
    tabs[9] = { scope: "s", tabId: 8 };
    expect(api.forTab("s", 8).map((r) => r.requestId)).toEqual(["b"]);
    api.stop();
  });

  it("answer allow removes the request and calls noteAnswered", async () => {
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    expect(await api.answer("a", "allow")).toBe("answered");
    expect(h.answer).toHaveBeenCalledWith("a", "allow", undefined);
    expect(h.noteAnswered).toHaveBeenCalledWith(3);
    expect(api.list.value).toEqual([]);
    api.stop();
  });

  it("answer notPending re-syncs the list with the hub", async () => {
    h.answer.mockResolvedValueOnce("notPending");
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    h.pending = []; // the hub no longer holds it
    expect(await api.answer("a", "deny", "no")).toBe("notPending");
    expect(h.noteAnswered).not.toHaveBeenCalled();
    expect(api.list.value).toEqual([]);
    api.stop();
  });

  it("answer notPending keeps what the hub still holds", async () => {
    h.answer.mockResolvedValueOnce("notPending");
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    h.pending = [req("a", 3, 10), req("c", 3, 30)];
    await api.answer("zzz", "deny");
    expect(api.list.value.map((r) => r.requestId)).toEqual(["a", "c"]);
    api.stop();
  });

  it("answer maps a thrown error to error and re-syncs", async () => {
    h.answer.mockRejectedValueOnce(new Error("boom"));
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    h.pending = [];
    expect(await api.answer("a", "allow")).toBe("error");
    expect(api.list.value).toEqual([]);
    api.stop();
  });

  it("a failing re-sync leaves the list as it was", async () => {
    h.answer.mockResolvedValueOnce("notPending");
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    h.pendingFails = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await api.answer("a", "allow")).toBe("notPending");
    expect(api.list.value).toHaveLength(1);
    h.pendingFails = false;
    api.stop();
  });

  it("a resolved that arrives before pending() returns is not resurrected", async () => {
    let release!: (v: unknown[]) => void;
    h.pendingGate = new Promise<unknown[]>((r) => (release = r));
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "resolved", requestId: "a", by: "terminal" });
    release([req("a", 3, 10), req("b", 3, 11)]);
    await flush();
    expect(api.list.value.map((r) => r.requestId)).toEqual(["b"]);
    h.pendingGate = null;
    api.stop();
  });

  it("stop before start finishes: the late snapshot and events change nothing", async () => {
    let release!: (v: unknown[]) => void;
    h.pendingGate = new Promise<unknown[]>((r) => (release = r));
    const api = startPermissionRequests({ locate });
    await flush();
    api.stop();
    expect(h.off).toHaveBeenCalledTimes(1);
    expect(h.detach).toHaveBeenCalledTimes(1);
    release([req("a", 3, 10)]);
    await flush();
    expect(api.list.value).toEqual([]);
    expect(h.attach).toHaveBeenCalledTimes(1);
    expect(h.detach).toHaveBeenCalledTimes(1);
    api.stop();
    expect(h.detach).toHaveBeenCalledTimes(1);
  });

  it("a resolved during a re-sync is not resurrected by the older snapshot", async () => {
    h.answer.mockResolvedValueOnce("notPending");
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    emit({ kind: "added", request: req("b", 3, 20) });
    let release!: (v: unknown[]) => void;
    h.pendingGate = new Promise<unknown[]>((r) => (release = r));
    const answering = api.answer("a", "allow");
    await flush();
    emit({ kind: "resolved", requestId: "b", by: "terminal" });
    release([req("a", 3, 10), req("b", 3, 20)]);
    await answering;
    expect(api.list.value.map((r) => r.requestId)).toEqual(["a"]);
    api.stop();
  });

  it("an added during a re-sync is not lost", async () => {
    h.answer.mockResolvedValueOnce("notPending");
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    let release!: (v: unknown[]) => void;
    h.pendingGate = new Promise<unknown[]>((r) => (release = r));
    const answering = api.answer("a", "allow");
    await flush();
    emit({ kind: "added", request: req("c", 3, 5) });
    release([req("a", 3, 10)]);
    await answering;
    expect(api.list.value.map((r) => r.requestId)).toEqual(["c", "a"]);
    api.stop();
  });

  it("an older concurrent re-sync that finishes last is discarded", async () => {
    h.answer.mockResolvedValueOnce("notPending").mockResolvedValueOnce("notPending");
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    const releases: Array<(v: unknown[]) => void> = [];
    h.pendingGate = null;
    const spy = h.pendingFn;
    const original = spy.getMockImplementation()!;
    spy.mockImplementation(() => new Promise<unknown[]>((r) => releases.push(r)));
    const first = api.answer("x", "allow");
    await flush();
    const second = api.answer("y", "allow");
    await flush();
    releases[1]([req("b", 3, 20)]); // the latest one answers first
    releases[0]([req("a", 3, 10)]); // the older one must not overwrite it
    await Promise.all([first, second]);
    expect(api.list.value.map((r) => r.requestId)).toEqual(["b"]);
    spy.mockImplementation(original);
    api.stop();
  });

  it("stop before the subscription resolves still unsubscribes", async () => {
    let release!: (off: () => void) => void;
    h.subscribeGate = new Promise<() => void>((r) => (release = r));
    const api = startPermissionRequests({ locate });
    api.stop();
    release(h.off);
    await flush();
    expect(h.off).toHaveBeenCalled();
    expect(h.detach).toHaveBeenCalled();
    h.subscribeGate = null;
  });

  describe("page lifecycle", () => {
    const page = new EventTarget();
    const pageEvent = (type: string, persisted = false) => Object.assign(new Event(type), { persisted });
    beforeEach(() => {
      vi.stubGlobal("window", page);
    });
    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it("a page going away (tab closed, reload) detaches with a beacon", async () => {
      const api = startPermissionRequests({ locate });
      await flush();
      page.dispatchEvent(pageEvent("pagehide"));
      expect(h.beacon).toHaveBeenCalledTimes(1);
      api.stop();
      page.dispatchEvent(pageEvent("pagehide"));
      expect(h.beacon).toHaveBeenCalledTimes(1);
    });

    it("a page back from the back/forward cache attaches again and re-syncs", async () => {
      const api = startPermissionRequests({ locate });
      await flush();
      expect(h.attach).toHaveBeenCalledTimes(1);
      page.dispatchEvent(pageEvent("pageshow", false));
      await flush();
      expect(h.attach).toHaveBeenCalledTimes(1);
      h.pending = [req("a", 3, 10)];
      page.dispatchEvent(pageEvent("pagehide", true));
      page.dispatchEvent(pageEvent("pageshow", true));
      await flush();
      expect(h.attach).toHaveBeenCalledTimes(2);
      expect(api.list.value.map((r) => r.requestId)).toEqual(["a"]);
      api.stop();
      page.dispatchEvent(pageEvent("pageshow", true));
      await flush();
      expect(h.attach).toHaveBeenCalledTimes(2);
    });
  });

  it("stop unsubscribes and detaches", async () => {
    const api = startPermissionRequests({ locate });
    await flush();
    api.stop();
    await flush();
    expect(h.off).toHaveBeenCalled();
    expect(h.detach).toHaveBeenCalled();
  });

  describe("ready (tabs being restored after a reload)", () => {
    it("lists nothing until ready settles, then everything, located", async () => {
      let done: () => void = () => {};
      const ready = new Promise<void>((r) => (done = r));
      h.pending = [req("a", 3, 10)];
      const api = startPermissionRequests({ locate, ready });
      await flush();
      // Attached and subscribed at once: the hub's grace period keeps running.
      expect(h.attach).toHaveBeenCalled();
      expect(h.pendingFn).toHaveBeenCalled();
      emit({ kind: "added", request: req("b", 9, 20) });
      expect(api.list.value).toEqual([]);
      expect(api.forTab("s", 7)).toEqual([]);
      // The restore lists session 9's tab, then settles.
      tabs[9] = { scope: "s", tabId: 8 };
      done();
      await flush();
      expect(api.list.value.map((r) => [r.requestId, r.scope, r.tabId])).toEqual([
        ["a", "s", 7],
        ["b", "s", 8],
      ]);
      api.stop();
    });

    it("a ready that rejects still lists", async () => {
      let fail: (e: Error) => void = () => {};
      const ready = new Promise<void>((_, rej) => (fail = rej));
      const api = startPermissionRequests({ locate, ready });
      await flush();
      emit({ kind: "added", request: req("a", 3, 10) });
      expect(api.list.value).toEqual([]);
      fail(new Error("restore failed"));
      await flush();
      expect(api.list.value.map((r) => r.requestId)).toEqual(["a"]);
      api.stop();
    });

    it("with no ready, lists at once", async () => {
      h.pending = [req("a", 3, 10)];
      const api = startPermissionRequests({ locate });
      await flush();
      emit({ kind: "added", request: req("b", 9, 11) });
      // Synchronously, with no settle in between.
      expect(api.list.value.map((r) => [r.requestId, r.tabId])).toEqual([
        ["a", 7],
        ["b", null],
      ]);
      api.stop();
    });
  });

  describe("a request of a run that GitWand holds itself", () => {
    const withTab = (type: string, agentSeen: string | null) => h.tabBySession.mockImplementation((id) => (id === 3 ? { scope: "s", tab: { type, agentSeen } } : null));

    it("an OpenCode run tab turns blocked through a PermissionRequest event naming the tool and its text", async () => {
      withTab("run", "opencode");
      const api = startPermissionRequests({ locate });
      await flush();
      emit({ kind: "added", request: { ...req("a", 3, 1), toolName: "shell", summary: { text: "ls", detail: null, lineCount: null, truncated: false } } });
      expect(h.handleHookEvent).toHaveBeenCalledWith({ sessionId: 3, event: "PermissionRequest", toolName: "shell", message: "shell: ls" });
      api.stop();
    });

    it("an empty summary text gives the tool name alone", async () => {
      withTab("run", "vibe");
      const api = startPermissionRequests({ locate });
      await flush();
      emit({ kind: "added", request: { ...req("a", 3, 1), toolName: "shell", summary: { text: "", detail: null, lineCount: null, truncated: false } } });
      expect(h.handleHookEvent).toHaveBeenCalledWith(expect.objectContaining({ message: "shell" }));
      api.stop();
    });

    it.each([
      ["a Claude run tab", "run", "claude"],
      ["a shell tab", "shell", null],
      ["a Claude Code terminal tab", "claude", "claude"],
      ["an OpenCode terminal tab", "opencode", "opencode"],
    ])("%s is left to its own hooks", async (_n, type, seen) => {
      withTab(type, seen);
      const api = startPermissionRequests({ locate });
      await flush();
      emit({ kind: "added", request: req("a", 3, 1) });
      expect(h.handleHookEvent).not.toHaveBeenCalled();
      api.stop();
    });

    it("no tab for the session: nothing", async () => {
      const api = startPermissionRequests({ locate });
      await flush();
      emit({ kind: "added", request: req("a", 3, 1) });
      expect(h.handleHookEvent).not.toHaveBeenCalled();
      api.stop();
    });

    it("answering one of two requests of a session keeps the row blocked; the last answer releases it", async () => {
      const api = startPermissionRequests({ locate });
      await flush();
      emit({ kind: "added", request: req("a", 3, 1) });
      emit({ kind: "added", request: req("b", 3, 2) });
      await api.answer("a", "allow");
      expect(h.noteAnswered).not.toHaveBeenCalled();
      expect(api.list.value.map((r) => r.requestId)).toEqual(["b"]);
      await api.answer("b", "allow");
      expect(h.noteAnswered).toHaveBeenCalledTimes(1);
      expect(h.noteAnswered).toHaveBeenCalledWith(3);
      api.stop();
    });

    it("another session's request does not hold a session in blocked", async () => {
      tabs[4] = { scope: "s", tabId: 8 };
      const api = startPermissionRequests({ locate });
      await flush();
      emit({ kind: "added", request: req("a", 3, 1) });
      emit({ kind: "added", request: req("b", 4, 2) });
      await api.answer("a", "allow");
      expect(h.noteAnswered).toHaveBeenCalledWith(3);
      api.stop();
    });
  });
});
