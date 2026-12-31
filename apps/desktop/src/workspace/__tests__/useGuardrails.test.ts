import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import type { GuardEvents, GuardMove, GuardRefusal, GuardRules, Guardrails } from "../../utils/backend-guardrails";
import { MAX_PATHS, commandRule, gapKeys, heldKey, heldParts, isOutside, pathRule, refusalText, sameRules } from "../guardrails";
import { tw } from "../../utils/workspaceStrings";
import { GUARD_POLL_MS, useGuardrails } from "../useGuardrails";

const OPEN: GuardRules = { push: "agent", commit: "agent" };
const NO_COMMIT: GuardRules = { push: "agent", commit: "blocked" };
const answer = (rules: GuardRules, own = false, defaults: GuardRules | null = null): Guardrails => ({ rules, own, defaults });
const refusal = (id: number, cwd = "/a", rule: GuardRefusal["rule"] = "commit"): GuardRefusal => ({ id, sessionId: 1, cwd, rule, command: rule === "other" ? "" : rule, at: id });

let events: GuardEvents;
const live = ref(false);
const selectedPath = ref<string | null>("/a");
const announce = vi.fn();
const announceMove = vi.fn();
const api = { get: vi.fn(), set: vi.fn(), setDefaults: vi.fn(), events: vi.fn() };
let g: ReturnType<typeof useGuardrails>;
const start = () => (g = useGuardrails({ selectedPath, anyLive: () => live.value, announce, announceMove, api }));
const settle = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  events = { sessions: [], refusals: [], moves: [] };
  live.value = false;
  selectedPath.value = "/a";
  api.get.mockImplementation(async () => answer(OPEN));
  api.set.mockImplementation(async (_p: string, r: GuardRules | null) => answer(r ?? OPEN, r !== null));
  api.setDefaults.mockImplementation(async (_p: string, r: GuardRules) => answer(r, true, r));
  api.events.mockImplementation(async () => events);
});
afterEach(() => {
  g.stop();
  vi.useRealTimers();
});

describe("useGuardrails", () => {
  it("a move not seen before is told once, in the refusals' sequence", async () => {
    const move = (id: number, cwd = "/a"): GuardMove => ({ id, sessionId: 1, cwd, branch: null, from: "a", to: "b", count: 1, at: id });
    events = { sessions: [], refusals: [refusal(1)], moves: [move(2)] };
    live.value = true;
    start();
    await settle();
    expect(announceMove).not.toHaveBeenCalled(); // there before the page: listed only
    expect(g.moves.value.map((m) => m.id)).toEqual([2]);
    events = { sessions: [], refusals: [refusal(1)], moves: [move(2), move(3), move(4, "/b")] };
    await vi.advanceTimersByTimeAsync(GUARD_POLL_MS * 2);
    expect(announceMove.mock.calls.map(([m]) => m.id)).toEqual([3, 4]);
    expect(announce).not.toHaveBeenCalled();
    expect(g.moves.value.map((m) => m.id)).toEqual([3, 2]);
  });

  it("drops the answer of a task left since", async () => {
    let late!: (g: Guardrails) => void;
    api.get.mockImplementationOnce(() => new Promise((r) => (late = r)));
    start();
    selectedPath.value = "/b";
    await settle();
    late(answer(NO_COMMIT));
    await settle();
    expect(g.data.value?.rules).toEqual(OPEN);
  });

  it("a failed read is an error, never 'nothing held'", async () => {
    api.get.mockRejectedValueOnce(new Error("damaged"));
    start();
    await settle();
    expect(g.error.value).toBe("damaged");
    expect(g.data.value).toBeNull();
  });

  it("a failed save keeps what is in force and says why", async () => {
    start();
    await settle();
    api.set.mockRejectedValueOnce(new Error("full"));
    await g.set(NO_COMMIT);
    expect(g.data.value?.rules).toEqual(OPEN);
    expect(g.error.value).toBe("full");
    expect(g.saving.value).toBe(false);
  });

  it("a task selected during a save is read, and so is the one saved when come back to", async () => {
    start();
    await settle();
    let done!: (g: Guardrails) => void;
    api.set.mockImplementationOnce(() => new Promise((r) => (done = r)));
    void g.set(NO_COMMIT);
    selectedPath.value = "/b";
    await settle();
    expect(api.get).toHaveBeenLastCalledWith("/b");
    expect(g.data.value).not.toBeNull();
    selectedPath.value = "/a";
    await settle();
    done(answer(NO_COMMIT, true));
    await settle();
    expect(api.get).toHaveBeenLastCalledWith("/a");
    expect(g.data.value).not.toBeNull();
  });

  it("keeps an entry for an open task only when there is a default to differ from", async () => {
    start();
    await settle();
    await g.set(OPEN);
    expect(api.set).toHaveBeenLastCalledWith("/a", null);
    api.get.mockResolvedValue(answer(NO_COMMIT, false, NO_COMMIT));
    g.reload();
    await settle();
    await g.set(OPEN);
    expect(api.set).toHaveBeenLastCalledWith("/a", OPEN);
  });

  it("the default takes the task's rules, and the task follows it", async () => {
    api.get.mockResolvedValue(answer(NO_COMMIT, true));
    start();
    await settle();
    await g.useAsDefault();
    expect(api.setDefaults).toHaveBeenCalledWith("/a", NO_COMMIT);
    expect(api.set).toHaveBeenLastCalledWith("/a", null);
  });

  it("announces what is new, not what was there before, and everything after a restart", async () => {
    events = { sessions: [], refusals: [refusal(1), refusal(2)], moves: [] };
    live.value = true;
    start();
    await settle();
    expect(announce).not.toHaveBeenCalled();
    expect(g.refusals.value.map((r) => r.id)).toEqual([2, 1]);
    events = { sessions: [], refusals: [refusal(1), refusal(2), refusal(3, "/b")], moves: [] };
    await vi.advanceTimersByTimeAsync(GUARD_POLL_MS);
    expect(announce.mock.calls.map(([r]) => r.id)).toEqual([3]);
    expect(g.refusals.value).toHaveLength(2);
    events = { sessions: [], refusals: [refusal(1)], moves: [] };
    await vi.advanceTimersByTimeAsync(GUARD_POLL_MS);
    expect(announce).toHaveBeenCalledTimes(2);
  });

  it("asks while a session is live, once more after, then stops", async () => {
    start();
    await vi.advanceTimersByTimeAsync(GUARD_POLL_MS * 3);
    expect(api.events).toHaveBeenCalledTimes(1);
    live.value = true;
    await vi.advanceTimersByTimeAsync(GUARD_POLL_MS * 2);
    expect(api.events).toHaveBeenCalledTimes(3);
    live.value = false;
    await vi.advanceTimersByTimeAsync(GUARD_POLL_MS * 4);
    expect(api.events).toHaveBeenCalledTimes(4);
  });

  it("says when a live session of the task started with other rules", async () => {
    events = { sessions: [{ id: 1, cwd: "/a", rules: NO_COMMIT }], refusals: [], moves: [] };
    start();
    await settle();
    expect(g.stale.value).toBe(false);
    live.value = true;
    expect(g.stale.value).toBe(true);
    selectedPath.value = "/b";
    await settle();
    expect(g.stale.value).toBe(false);
  });
});

describe("guardrails in words", () => {
  it("names what is held, and owns up to the gaps", () => {
    expect(heldKey(OPEN)).toBeNull();
    expect(heldKey(NO_COMMIT)).toBe("guard.heldCommit");
    expect(heldKey({ push: "blocked", commit: "blocked" })).toBe("guard.heldBoth");
    expect(gapKeys("commit", false)).toContain("guard.gapVibeCommit");
    expect(gapKeys("push", false)).not.toContain("guard.gapVibeCommit");
    expect(gapKeys("push", true)).toContain("guard.gapWindows");
  });
});

describe("rules on files and commands", () => {
  it("a typed path becomes the rule the backends take", () => {
    const rule = (typed: string, have: string[] = []) => pathRule(typed, "/r/task", have);
    expect(rule(" ./docs//new/ ")).toEqual({ rule: "docs/new/" });
    expect(rule("/r/task/README.md")).toEqual({ rule: "README.md" });
    expect(rule("apps\\desktop")).toEqual({ rule: "apps/desktop" });
    expect(pathRule("C:\\r\\task\\src", "C:\\r\\task", [])).toEqual({ rule: "src" });
    for (const bad of ["", ".", "/r/task", "/r/task2/a", "/etc", "../x", "a/../b", "~/x", "C:/x", ".git/x"]) expect(rule(bad), bad).toEqual({ error: "guard.errorPath" });
    expect(rule("a\u202eb")).toEqual({ error: "guard.errorHidden" });
    expect(rule("a".repeat(501))).toEqual({ error: "guard.errorLong" });
    expect(rule("docs", ["docs/"])).toEqual({ error: "guard.errorTwice" });
    expect(rule("z", Array.from({ length: MAX_PATHS }, (_, i) => `p${i}`))).toEqual({ error: "guard.errorMany" });
  });

  it("a typed command too", () => {
    expect(commandRule(" gh pr ", "prefix", [])).toEqual({ rule: { match: "prefix", text: "gh pr" } });
    expect(commandRule("  ", "prefix", [])).toEqual({ error: "guard.errorEmpty" });
    expect(commandRule("a", "exact", [{ match: "exact", text: "a" }])).toEqual({ error: "guard.errorTwice" });
    expect(commandRule("a", "exact", [{ match: "prefix", text: "a" }])).toHaveProperty("rule");
  });

  it("a file is outside only of the paths that are set", () => {
    const paths = ["docs/", "README.md"];
    expect(["docs/a", "README.md", "docs2/a", "src/README.md"].map((f) => isOutside(f, paths))).toEqual([false, false, true, true]);
    expect(isOutside("x", undefined)).toBe(false);
  });

  it("counts in what is held, in what is the same, and in the refusals", () => {
    const rules: GuardRules = { ...NO_COMMIT, paths: ["a", "b"], deny: [{ match: "exact", text: "x" }] };
    expect(heldParts(rules, tw)).toEqual([tw("guard.heldCommit"), tw("guard.heldPaths", 2), tw("guard.heldCommands", 1)]);
    expect(sameRules(rules, NO_COMMIT)).toBe(false);
    expect(sameRules({ ...OPEN, paths: [] }, OPEN)).toBe(true);
    expect(refusalText({ rule: "paths", command: "src/a" }, tw)).toBe(tw("guard.refusedPath", "src/a"));
    expect(refusalText({ rule: "deny", command: "gh" }, tw)).toBe(tw("guard.refusedCommand", "gh"));
    expect(refusalText({ rule: "deny", command: "" }, tw)).toBe(tw("guard.refusedUnread"));
  });

  it("made the default, a task keeps its own paths", async () => {
    const rules: GuardRules = { ...NO_COMMIT, paths: ["docs/"] };
    api.get.mockImplementation(async () => answer(rules, true));
    start();
    await settle();
    await g.useAsDefault();
    expect(api.setDefaults).toHaveBeenCalledWith("/a", rules);
    expect(api.set).toHaveBeenCalledWith("/a", rules);
  });
});
