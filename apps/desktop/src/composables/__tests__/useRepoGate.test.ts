/** The classic tab: a repository loads only once the backend says its folder may be used. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, shallowReactive, type EffectScope } from "vue";

type State = "admitted" | "not-opened" | "missing" | "not-a-repository" | "no-answer" | "unknown";
const h = vi.hoisted(() => ({ states: null as unknown as Map<string, string>, disk: {} as Record<string, string>, held: null as Promise<void> | null }));
vi.mock("../useRepoAdmission", () => {
  const blockOf = (p: string) => {
    const s = h.states.get(p) ?? "unknown";
    return s === "admitted" || s === "unknown" ? null : s;
  };
  return {
    useRepoAdmission: () => ({
      blockOf,
      enter: async (p: string) => {
        await h.held;
        h.states.set(p, h.disk[p] ?? "unknown");
        return blockOf(p);
      },
    }),
  };
});
import { useRepoGate } from "../useRepoGate";

let scope: EffectScope;
beforeEach(() => {
  h.states = shallowReactive(new Map());
  h.disk = {};
  h.held = null;
  scope = effectScope();
});
afterEach(() => scope.stop());

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r));
  await nextTick();
};

function gate(first: string | null, disk: Record<string, State>) {
  h.disk = disk;
  const active = ref(first);
  const loaded = ref<string | null>(null);
  const log: string[] = [];
  const mayLoad = vi.fn(async (_path: string) => true);
  const mayLeave = vi.fn((_from: string): boolean | Promise<boolean> => true);
  const g = scope.run(() =>
    useRepoGate({
      active,
      loaded,
      load: async (p) => void (log.push(`load ${p}`), (loaded.value = p)),
      close: () => void (log.push("close"), (loaded.value = null)),
      mayLoad,
      prepare: async (p) => void log.push(`prepare ${p}`),
      shown: async (p) => void log.push(`shown ${p}`),
      resume: async (p) => void log.push(`resume ${p}`),
      mayClose: () => true,
      mayLeave,
    }),
  )!;
  return { active, loaded, log, mayLoad, mayLeave, ...g };
}

describe("useRepoGate", () => {
  it("loads the restored tab, prepared first, once its folder is entered", async () => {
    let go!: () => void;
    h.held = new Promise((r) => (go = r));
    const g = gate("/a", { "/a": "admitted" });
    await settle();
    expect(g.log).toEqual([]);
    expect(g.opening.value).toBe(true);
    go();
    await settle();
    expect(g.log).toEqual(["prepare /a", "load /a", "shown /a"]);
    expect([g.opening.value, g.blocked.value]).toEqual([false, null]);
  });

  it.each(["not-opened", "missing", "not-a-repository", "no-answer"] as const)("%s: starts no load, and says so", async (state) => {
    const g = gate("/a", { "/a": state });
    await settle();
    expect(g.log.join()).not.toMatch(/load|prepare|shown/);
    expect(g.blocked.value).toBe(state);
    expect(g.opening.value).toBe(false);
  });

  it("mayLoad says no: nothing is loaded, and the repository of the tab before is closed", async () => {
    const g = gate("/a", { "/a": "admitted", "/a/sub": "admitted", "/shut": "not-opened" });
    await settle();
    g.mayLoad.mockResolvedValue(false);
    g.active.value = "/a/sub";
    await settle();
    expect(g.mayLoad.mock.calls).toEqual([["/a"], ["/a/sub"]]);
    expect(g.log).toEqual(["prepare /a", "load /a", "shown /a", "close"]);
    expect(g.opening.value).toBe(false);
    // A folder that may not be used is not asked about.
    g.active.value = "/shut";
    await settle();
    expect(g.mayLoad).toHaveBeenCalledTimes(2);
  });

  it("a blocked tab closes the repository of the tab before, and leaving it loads the other again", async () => {
    const g = gate("/a", { "/a": "admitted", "/b": "not-opened" });
    await settle();
    g.active.value = "/b";
    await settle();
    expect(g.loaded.value).toBeNull();
    g.active.value = "/a";
    await settle();
    expect(g.loaded.value).toBe("/a");
  });

  it("opened, forgotten, opened again: loads, closes, loads", async () => {
    const g = gate("/a", { "/a": "not-opened" });
    await settle();
    h.disk["/a"] = "admitted";
    h.states.set("/a", "admitted");
    await settle();
    expect(g.loaded.value).toBe("/a");
    h.disk["/a"] = "not-opened";
    h.states.set("/a", "not-opened");
    await settle();
    expect(g.loaded.value).toBeNull();
    expect(g.blocked.value).toBe("not-opened");
    h.disk["/a"] = "admitted";
    h.states.set("/a", "admitted");
    await settle();
    expect(g.log.filter((l) => l === "load /a")).toHaveLength(2);
  });

  it("a caller that opens the tab it has just made shares its load", async () => {
    const g = gate(null, { "/a": "admitted" });
    await settle();
    g.active.value = "/a";
    await g.openRepo("/a");
    await settle();
    expect(g.log.filter((l) => l === "load /a")).toHaveLength(1);
  });

  it("asked again for the one loaded, it reloads it", async () => {
    const g = gate("/a", { "/a": "admitted" });
    await settle();
    await g.openRepo("/a");
    expect(g.log.filter((l) => l === "load /a")).toHaveLength(2);
  });

  it("a tab left while its folder is checked never loads, even back on the first one", async () => {
    const g = gate("/a", { "/a": "admitted", "/b": "admitted" });
    await settle();
    let go!: () => void;
    h.held = new Promise((r) => (go = r));
    g.active.value = "/b";
    await nextTick();
    g.active.value = "/a";
    await nextTick();
    go();
    await settle();
    expect(g.log).not.toContain("load /b");
    expect(g.loaded.value).toBe("/a");
  });

  it("the last tab closed while its folder is checked: nothing loads", async () => {
    let go!: () => void;
    h.held = new Promise((r) => (go = r));
    const g = gate("/a", { "/a": "admitted" });
    g.active.value = null;
    await nextTick();
    go();
    await settle();
    expect(g.loaded.value).toBeNull();
    expect(g.opening.value).toBe(false);
  });
});

describe("leaving the repository on screen", () => {
  it.each(["admitted", "not-opened"] as const)("nothing moves on screen while it is asked, to a folder %s; a no loads and closes nothing", async (state) => {
    const g = gate("/a", { "/a": "admitted", "/b": state });
    await settle();
    // Its state is known already: the reason must not take the place of what is being asked about.
    h.states.set("/b", state);
    let answer!: (ok: boolean) => void;
    g.mayLeave.mockImplementation(() => new Promise((r) => (answer = r)));
    g.log.length = 0;
    g.active.value = "/b";
    await settle();
    expect(g.mayLeave.mock.calls).toEqual([["/a"]]);
    expect([g.opening.value, g.blocked.value, g.loaded.value]).toEqual([false, null, "/a"]);
    g.active.value = "/a";
    answer(false);
    await settle();
    expect([g.log, g.opening.value, g.loaded.value]).toEqual([[], false, "/a"]);
  });

  it("a yes goes on; the same repository loaded again asks nothing", async () => {
    const g = gate("/a", { "/a": "admitted", "/b": "admitted" });
    await settle();
    await g.openRepo("/a");
    expect(g.mayLeave).not.toHaveBeenCalled();
    g.active.value = "/b";
    await settle();
    expect(g.loaded.value).toBe("/b");
    expect(g.mayLeave).toHaveBeenCalledTimes(1);
  });
});
