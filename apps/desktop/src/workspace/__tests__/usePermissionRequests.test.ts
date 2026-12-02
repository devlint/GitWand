import { describe, it, expect, vi, beforeEach } from "vitest";
import { reactive } from "vue";
import type { PermissionEvent, PermissionRequestInfo } from "../../utils/agentPermissions";

const h = vi.hoisted(() => ({
  cbs: [] as Array<(e: unknown) => void>,
  pending: [] as unknown[],
  attach: vi.fn(async () => {}),
  detach: vi.fn(async () => {}),
  off: vi.fn(),
  answer: vi.fn(async (..._args: unknown[]): Promise<string> => "answered"),
  noteAnswered: vi.fn(),
}));
vi.mock("../../utils/backend-agent", () => ({
  agentPermissionsAttach: h.attach,
  agentPermissionsDetach: h.detach,
  agentPermissionsPending: vi.fn(async () => h.pending),
  agentPermissionAnswer: h.answer,
  onAgentPermission: vi.fn(async (cb: (e: unknown) => void) => {
    h.cbs.push(cb);
    return h.off;
  }),
}));
vi.mock("../../composables/useAgentStatus", () => ({ noteAnswered: h.noteAnswered }));

import { startPermissionRequests } from "../usePermissionRequests";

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

  it("answer notPending keeps the request for the caller", async () => {
    h.answer.mockResolvedValueOnce("notPending");
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    expect(await api.answer("a", "deny", "no")).toBe("notPending");
    expect(h.noteAnswered).not.toHaveBeenCalled();
    expect(api.list.value).toHaveLength(1);
    api.stop();
  });

  it("answer maps a thrown error to error", async () => {
    h.answer.mockRejectedValueOnce(new Error("boom"));
    const api = startPermissionRequests({ locate });
    await flush();
    emit({ kind: "added", request: req("a", 3, 10) });
    expect(await api.answer("a", "allow")).toBe("error");
    expect(api.list.value).toHaveLength(1);
    api.stop();
  });

  it("stop unsubscribes and detaches", async () => {
    const api = startPermissionRequests({ locate });
    await flush();
    api.stop();
    await flush();
    expect(h.off).toHaveBeenCalled();
    expect(h.detach).toHaveBeenCalled();
  });
});
