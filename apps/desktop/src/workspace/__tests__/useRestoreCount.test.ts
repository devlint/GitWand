import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";
import { useRestoreCount } from "../useRestoreCount";
import type { SnapshotMeta } from "../../utils/backend";

function turn(id: string, path: string, key = "k", n = 1): SnapshotMeta {
  return {
    id, commit: "c" + id, kind: "agent-turn", label: "t", timestampMs: n, headSha: "h", headRef: "main", mergeHead: null,
    worktree: { path, branch: "main", name: "wt" },
    session: { key, ptySession: 1, agent: "claude", startedAtMs: 1, turn: n },
  };
}

const A = "/repo/a";
const B = "/repo/b";
let scope: EffectScope | null = null;

function setup(over: { enabled?: () => boolean; list?: (cwd: string) => Promise<SnapshotMeta[]> } = {}) {
  const selected = ref<string | null>(A);
  const enabled = ref(true);
  const listeners = new Set<(p: string) => void>();
  const list = vi.fn(over.list ?? (async (cwd: string) => [turn("1", cwd), turn("2", cwd, "k", 2)]));
  scope = effectScope();
  const rc = scope.run(() =>
    useRestoreCount({
      selectedPath: selected,
      enabled: over.enabled ?? (() => enabled.value),
      onCaptured: (cb) => {
        listeners.add(cb);
        return () => void listeners.delete(cb);
      },
      list: list as never,
    }),
  )!;
  const capture = (p: string) => listeners.forEach((l) => l(p));
  return { rc, list, selected, enabled, capture };
}

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve();
  await nextTick();
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  scope?.stop();
  scope = null;
  vi.useRealTimers();
});

describe("useRestoreCount", () => {
  it("reads on selection", async () => {
    const { rc, list, selected } = setup();
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith(A);
    expect(rc.count.value).toBe(2);
    selected.value = B;
    expect(rc.count.value).toBeNull();
    await flush();
    expect(list).toHaveBeenLastCalledWith(B);
    expect(rc.count.value).toBe(2);
  });

  it("a capture for the selected task reads again, another task's does not", async () => {
    const { list, capture } = setup();
    await flush();
    vi.advanceTimersByTime(5000);
    capture(B);
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    capture(A + "/");
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("refs, focus and turn ends within 5 s read once, at the 5 s mark", async () => {
    const { rc, list, capture } = setup();
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    rc.onRefs();
    vi.advanceTimersByTime(1000);
    rc.onFocus();
    vi.advanceTimersByTime(1000);
    capture(A);
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1999);
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(20000);
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("a request during a read reads once more after it", async () => {
    let release: (() => void) | null = null;
    let calls = 0;
    const { rc, list } = setup({
      list: (cwd) => {
        calls++;
        if (calls > 1) return Promise.resolve([turn("1", cwd)]);
        return new Promise((r) => {
          release = () => r([turn("1", cwd), turn("2", cwd, "k", 2)]);
        });
      },
    });
    await flush();
    vi.advanceTimersByTime(6000);
    rc.onRefs();
    rc.onFocus();
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    release!();
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    expect(rc.count.value).toBe(1);
  });

  it("disabled: no read at all, on any trigger", async () => {
    const { rc, list, capture, enabled } = setup();
    enabled.value = false;
    await flush();
    list.mockClear();
    vi.advanceTimersByTime(10000);
    rc.onRefs();
    rc.onFocus();
    capture(A);
    await flush();
    vi.advanceTimersByTime(10000);
    await flush();
    expect(list).not.toHaveBeenCalled();
    expect(rc.count.value).toBeNull();
  });

  it("turned on: reads", async () => {
    const { rc, list, enabled } = setup();
    await flush();
    enabled.value = false;
    await flush();
    expect(rc.count.value).toBeNull();
    list.mockClear();
    enabled.value = true;
    await flush();
    expect(list).toHaveBeenCalledTimes(0); // the last read is < 5 s old: trailing
    vi.advanceTimersByTime(5000);
    await flush();
    expect(list).toHaveBeenCalledTimes(1);
    expect(rc.count.value).toBe(2);
  });

  it("a trailing timer pending for the old selection does not read again", async () => {
    const { rc, list, selected } = setup();
    await flush();
    rc.onRefs(); // trailing timer pending for A
    selected.value = B;
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(20000);
    await flush();
    expect(list).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenLastCalledWith(B);
  });

  it("an answer landing after Time Machine was turned off stays null", async () => {
    let release: ((l: SnapshotMeta[]) => void) | null = null;
    const { rc, enabled } = setup({ list: () => new Promise((r) => (release = r)) });
    await flush();
    enabled.value = false;
    await flush();
    release!([turn("1", A)]);
    await flush();
    expect(rc.count.value).toBeNull();
  });

  it("an answer for a previous selection is dropped", async () => {
    const pending = new Map<string, (l: SnapshotMeta[]) => void>();
    const { rc, selected } = setup({ list: (cwd) => new Promise((r) => pending.set(cwd, r)) });
    await flush();
    selected.value = B;
    await flush();
    pending.get(B)!([turn("b1", B)]);
    await flush();
    expect(rc.count.value).toBe(1);
    pending.get(A)!([turn("1", A), turn("2", A, "k", 2), turn("3", A, "k", 3)]);
    await flush();
    expect(rc.count.value).toBe(1);
  });

  it("disabled, failed or 0: null", async () => {
    const failing = setup({ list: async () => { throw new Error("boom"); } });
    await flush();
    expect(failing.rc.count.value).toBeNull();
    scope?.stop();
    const zero = setup({ list: async () => [] });
    await flush();
    expect(zero.rc.count.value).toBeNull();
    scope?.stop();
    const off = setup({ enabled: () => false });
    await flush();
    expect(off.rc.count.value).toBeNull();
  });

  it("stop ends the work", async () => {
    const { rc, list, capture } = setup();
    await flush();
    rc.onRefs();
    rc.stop();
    list.mockClear();
    vi.advanceTimersByTime(10000);
    capture(A);
    rc.onFocus();
    await flush();
    expect(list).not.toHaveBeenCalled();
  });
});
