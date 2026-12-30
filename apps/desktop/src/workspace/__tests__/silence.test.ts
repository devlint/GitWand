// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, reactive, type EffectScope } from "vue";
import { routeOutput } from "../../composables/terminalOutput";
import type { TerminalTab } from "../../composables/useTerminalSessions";
import { silentMinutes, SILENCE_MS, TICK_MS, useSilence } from "../silence";

const MIN = 60_000;
let nextId = 9000;
let tabs: TerminalTab[];
let scope: EffectScope;
let silence: ReturnType<typeof useSilence>;
function tab(over: Partial<TerminalTab> = {}): TerminalTab {
  const t = reactive({ id: nextId++, type: "claude", alive: true, status: "working", statusSince: Date.now(), agentSeen: null, ...over } as TerminalTab);
  tabs.push(t);
  return t;
}
const start = () => (silence = scope.run(() => useSilence(() => tabs))!);
beforeEach(() => {
  vi.useFakeTimers();
  tabs = reactive([]) as TerminalTab[];
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});

describe("silence of a working agent", () => {
  it("is said from five minutes, in whole minutes", () => {
    expect(silentMinutes(0, SILENCE_MS - 1)).toBeNull();
    expect(silentMinutes(0, SILENCE_MS)).toBe(5);
    expect(silentMinutes(0, 6 * MIN + 59_000)).toBe(6);
  });

  it("counts from the last output, and output ends it", () => {
    const t = tab();
    start();
    vi.advanceTimersByTime(3 * MIN);
    routeOutput(t.id, "spinner");
    vi.advanceTimersByTime(4 * MIN);
    expect(silence.of(t)).toBeNull();
    vi.advanceTimersByTime(2 * MIN);
    expect(silence.of(t)).toBe(6);
    routeOutput(t.id, "spinner");
    vi.advanceTimersByTime(TICK_MS);
    expect(silence.of(t)).toBeNull();
  });

  it("a new turn starts the count again, and a turn that ended has none", () => {
    const t = tab();
    start();
    vi.advanceTimersByTime(6 * MIN);
    expect(silence.of(t)).toBe(6);
    t.status = "yourTurn";
    expect(silence.of(t)).toBeNull();
    t.status = "working";
    t.statusSince = Date.now();
    expect(silence.of(t)).toBeNull();
  });

  it("is not read for a run, a shell, an agent not checked or one that ended", () => {
    const none = [tab({ type: "run", agentSeen: "claude" }), tab({ type: "shell" }), tab({ type: "antigravity" }), tab({ alive: false }), tab({ status: "blocked" })];
    const typed = tab({ type: "shell", agentSeen: "codex" });
    start();
    vi.advanceTimersByTime(10 * MIN);
    for (const t of none) expect(silence.of(t)).toBeNull();
    expect(silence.of(null)).toBeNull();
    expect(silence.of(typed)).toBe(10);
  });

  it("a machine that slept starts the count again", () => {
    const t = tab();
    start();
    vi.advanceTimersByTime(MIN);
    vi.setSystemTime(Date.now() + 60 * MIN); // asleep: no tick
    vi.advanceTimersByTime(TICK_MS);
    expect(silence.of(t)).toBeNull();
    vi.advanceTimersByTime(6 * MIN);
    expect(silence.of(t)).toBe(6);
  });

  it("nothing ticks while the window is hidden; the silence is said once back", () => {
    const t = tab();
    start();
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(8 * MIN);
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(silence.of(t)).toBeNull();
    vi.advanceTimersByTime(TICK_MS);
    expect(silence.of(t)).toBe(8);
    hidden.mockRestore();
  });

  it("a task says its longest silence, and nothing ticks without a working agent", () => {
    const a = tab();
    start();
    vi.advanceTimersByTime(MIN);
    const b = tab();
    vi.advanceTimersByTime(6 * MIN);
    expect(silence.longest([a, b])).toBe(7);
    expect(silence.longest([])).toBeNull();
    scope.stop();
    expect(vi.getTimerCount()).toBe(0);
  });
});
