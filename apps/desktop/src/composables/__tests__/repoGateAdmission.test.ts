/**
 * The gate and the folders' states together, only the backend's answers being
 * played: a refused folder must never load, whatever the order they come in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";

vi.mock("../../utils/backend", () => ({
  repoAdmitListed: vi.fn(async () => ({ admitted: [], leftOut: [], noAnswer: [], sessionOnly: null })),
  repoAdmissionCheck: vi.fn(),
  repoOpenDialog: vi.fn(),
  repoRegistryForget: vi.fn(async () => true),
}));

type State = "admitted" | "not-opened" | "missing";
/** The checks sent and not answered yet, one per folder. */
const checksOf = (path: string) => asked.filter((c) => c.path === path);
let scope: EffectScope;
let api: ReturnType<typeof import("../useRepoAdmission").useRepoAdmission>;
let useRepoGate: typeof import("../useRepoGate").useRepoGate;
let word: typeof import("../../utils/repoRefusal").wordRefusal;
let asked: { path: string; answer(state: State): void; fail(): void }[];
/** When set, checks answer by themselves. */
let disk: Record<string, State | "away"> | null;

beforeEach(async () => {
  vi.resetModules();
  asked = [];
  disk = null;
  const backend = await import("../../utils/backend");
  vi.mocked(backend.repoAdmissionCheck).mockReset().mockImplementation(
    ([path, ...more]) =>
      new Promise((resolve, reject) => {
        // One that does not answer would hold up the others.
        if (more.length) throw new Error("several folders in one check");
        const answer = (state: State) => resolve([{ path, state }] as never);
        const fail = () => reject(new Error("IPC timeout"));
        const now = disk && (disk[path] ?? "admitted");
        if (now === "away") fail();
        else if (now) answer(now);
        else asked.push({ path, answer, fail });
      }),
  );
  api = (await import("../useRepoAdmission")).useRepoAdmission();
  ({ useRepoGate } = await import("../useRepoGate"));
  word = (await import("../../utils/repoRefusal")).wordRefusal;
  scope = effectScope();
});
afterEach(() => scope.stop());

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r));
  await nextTick();
};

function gate(first: string | null, over: Partial<Parameters<typeof useRepoGate>[0]> = {}) {
  const active = ref(first);
  const loaded = ref<string | null>(null);
  const log: string[] = [];
  const g = scope.run(() =>
    useRepoGate({
      active,
      loaded,
      load: async (p) => void (log.push(`load ${p}`), (loaded.value = p)),
      close: () => void (log.push("close"), (loaded.value = null)),
      mayLoad: async () => true,
      prepare: async (p) => void log.push(`prepare ${p}`),
      shown: async (p) => void log.push(`shown ${p}`),
      resume: async (p) => void log.push(`resume ${p}`),
      mayClose: () => true,
      mayLeave: () => true,
      ...over,
    }),
  )!;
  return { active, loaded, log, ...g };
}

describe("a folder checked twice at launch", () => {
  it.each([
    ["the first answer first", [0, 1]],
    ["the second answer first", [1, 0]],
  ])("refused by the later check, it never loads: %s", async (_n, order) => {
    const g = gate("/a");
    await settle();
    void api.refresh(["/a"]);
    await settle();
    expect(asked).toHaveLength(2);
    for (const i of order) {
      // The first check still says what was true before.
      asked[i].answer(i === 0 ? "admitted" : "not-opened");
      await settle();
    }
    expect(g.log).toEqual([]);
    expect(g.blocked.value).toBe("not-opened");
    expect(g.opening.value).toBe(false);
  });

  it("the later check says admitted: it loads once", async () => {
    const g = gate("/a");
    await settle();
    void api.refresh(["/a"]);
    await settle();
    asked[0].answer("not-opened");
    asked[1].answer("admitted");
    await settle();
    expect(g.log).toEqual(["prepare /a", "load /a", "shown /a"]);
  });

  it("folders entered together: one check each", async () => {
    gate("/a");
    void api.enter("/a");
    void api.enter("/b");
    await settle();
    expect(asked.map((c) => c.path)).toEqual(["/a", "/b"]);
  });
});

describe("a folder that does not answer", () => {
  it("holds up no other one, at launch and after a refusal", async () => {
    void api.enter("/dead");
    const g = gate("/a");
    await settle();
    checksOf("/a")[0].answer("admitted");
    await settle();
    expect(g.log).toEqual(["prepare /a", "load /a", "shown /a"]);
    word("repo-not-opened: /a");
    await settle();
    checksOf("/a")[1].answer("not-opened");
    await settle();
    expect(g.blocked.value).toBe("not-opened");
    // A second refusal, not of the same burst, is heard although the first round never ended.
    await new Promise((r) => setTimeout(r, 1_000));
    word("repo-not-opened: /a");
    await settle();
    checksOf("/a")[2].answer("admitted");
    await settle();
    // Opened again: checked once more before it loads.
    checksOf("/a")[3].answer("admitted");
    await settle();
    expect(g.loaded.value).toBe("/a");
  });

  it("a newer answer lets it in while its first check still hangs", async () => {
    const g = gate("/a");
    await settle();
    void api.refresh(["/a"]);
    await settle();
    asked[1].answer("admitted");
    await settle();
    expect(g.log).toEqual(["prepare /a", "load /a", "shown /a"]);
    // The hung one ends at last: it says nothing any more.
    asked[0].fail();
    await settle();
    expect(asked).toHaveLength(2);
    expect(api.blockOf("/a")).toBeNull();
  });

  it("asked twice in vain, it does not load; Try again loads it", async () => {
    const g = gate("/a");
    await settle();
    asked[0].fail();
    await settle();
    expect(g.opening.value).toBe(true);
    asked[1].fail();
    await settle();
    expect(asked).toHaveLength(2);
    expect(g.log).toEqual([]);
    expect([g.opening.value, g.blocked.value]).toEqual([false, "no-answer"]);
    const again = api.recheck(["/a"]);
    expect(api.isLooking("/a")).toBe(true);
    asked[2].answer("admitted");
    await again;
    await settle();
    checksOf("/a")[3].answer("admitted");
    await settle();
    expect(api.isLooking("/a")).toBe(false);
    expect(g.log).toEqual(["prepare /a", "load /a", "shown /a"]);
  });

  it("just declined, a check that fails does not load it", async () => {
    disk = { "/a": "not-opened" };
    const g = gate("/a");
    await settle();
    disk["/a"] = "away";
    await api.refresh(["/a"]);
    await settle();
    expect(g.log).toEqual([]);
    expect(g.blocked.value).toBe("no-answer");
  });

  it("on screen already: it stays, says so, and nobody is asked to close it", async () => {
    disk = {};
    const mayClose = vi.fn(() => true);
    const g = gate("/a", { mayClose });
    await settle();
    disk["/a"] = "away";
    await api.refresh(["/a"]);
    await settle();
    expect([g.loaded.value, g.notice.value]).toEqual(["/a", "no-answer"]);
    expect(mayClose).not.toHaveBeenCalled();
    disk["/a"] = "admitted";
    await api.recheck(["/a"]);
    await settle();
    expect(g.log.slice(-1)).toEqual(["resume /a"]);
  });
});

describe("refused after it was let in", () => {
  it("while it is prepared: it does not load", async () => {
    disk = { "/a": "admitted" };
    let go!: () => void;
    const g = gate("/a", { prepare: () => new Promise((r) => (go = r)) });
    await settle();
    disk["/a"] = "not-opened";
    await api.refresh(["/a"]);
    go();
    await settle();
    expect(g.log).toEqual([]);
    expect(g.blocked.value).toBe("not-opened");
  });

  it.each(["not-opened", "missing"] as const)("by a command of its load (%s): it closes, and opened again it loads in full", async (state) => {
    disk = { "/a": "admitted" };
    let end!: () => void;
    let g!: ReturnType<typeof gate>;
    const load = vi.fn((p: string) => {
      g.loaded.value = p;
      return new Promise<void>((r) => (end = r));
    });
    g = gate("/a", { load });
    await settle();
    expect(g.loaded.value).toBe("/a");
    disk["/a"] = state;
    word("repo-not-opened: /a");
    await settle();
    expect(g.loaded.value).toBeNull();
    expect(g.blocked.value).toBe(state);
    end();
    await settle();
    expect(g.log).toEqual(["prepare /a", "close"]);
    // Opened: from an empty screen, so that everything that follows the folder reads again.
    disk["/a"] = "admitted";
    await api.refresh(["/a"]);
    await settle();
    end();
    await settle();
    expect(load).toHaveBeenCalledTimes(2);
    expect(g.log.slice(-2)).toEqual(["prepare /a", "shown /a"]);
  });
});

describe("a repository already on screen", () => {
  it("missing for a moment: it stays, says so, and is read again when its folder is back", async () => {
    disk = {};
    const g = gate("/a");
    await settle();
    disk["/a"] = "missing";
    await api.refresh(["/a"]);
    await settle();
    expect(g.loaded.value).toBe("/a");
    expect([g.notice.value, g.blocked.value]).toEqual(["missing", null]);
    disk["/a"] = "admitted";
    await api.refresh(["/a"]);
    await settle();
    expect(g.log).toEqual(["prepare /a", "load /a", "shown /a", "resume /a"]);
    expect(g.notice.value).toBeNull();
  });

  it("no longer opened, edits unsaved: asks once; kept on no, and opened again it is only read again", async () => {
    disk = {};
    let answer!: (ok: boolean) => void;
    const mayClose = vi.fn(() => new Promise<boolean>((r) => (answer = r)));
    const g = gate("/a", { mayClose });
    await settle();
    disk["/a"] = "not-opened";
    await api.refresh(["/a"]);
    await settle();
    await api.refresh(["/a"]);
    await settle();
    expect(mayClose).toHaveBeenCalledTimes(1);
    expect(g.loaded.value).toBe("/a");
    answer(false);
    await settle();
    expect(g.loaded.value).toBe("/a");
    expect(g.notice.value).toBe("not-opened");
    disk["/a"] = "admitted";
    await api.refresh(["/a"]);
    await settle();
    expect(g.log.slice(-1)).toEqual(["resume /a"]);
  });

  it("after a no, asks nothing more until its folder was opened again", async () => {
    disk = {};
    const mayClose = vi.fn(() => false);
    const g = gate("/a", { mayClose });
    await settle();
    for (const state of ["not-opened", "missing", "not-opened", "away", "not-opened"] as const) {
      disk["/a"] = state;
      await api.refresh(["/a"]);
      await settle();
    }
    expect(mayClose).toHaveBeenCalledTimes(1);
    expect(g.loaded.value).toBe("/a");
    for (const state of ["admitted", "not-opened"] as const) {
      disk["/a"] = state;
      await api.refresh(["/a"]);
      await settle();
    }
    expect(mayClose).toHaveBeenCalledTimes(2);
  });

  it("a no that comes once it was opened again is not remembered", async () => {
    disk = {};
    let answer!: (ok: boolean) => void;
    const mayClose = vi.fn(() => new Promise<boolean>((r) => (answer = r)));
    gate("/a", { mayClose });
    await settle();
    disk["/a"] = "not-opened";
    await api.refresh(["/a"]);
    await settle();
    disk["/a"] = "admitted";
    await api.refresh(["/a"]);
    await settle();
    answer(false);
    await settle();
    disk["/a"] = "not-opened";
    await api.refresh(["/a"]);
    await settle();
    expect(mayClose).toHaveBeenCalledTimes(2);
  });

  it("a question left open about one tab does not keep a second refused one on screen", async () => {
    disk = {};
    const mayClose = vi.fn((path: string) => (path === "/a" ? new Promise<boolean>(() => {}) : true));
    const g = gate("/a", { mayClose });
    await settle();
    disk["/a"] = "not-opened";
    await api.refresh(["/a"]);
    await settle();
    g.active.value = "/b";
    await settle();
    expect(g.loaded.value).toBe("/b");
    disk["/b"] = "not-opened";
    await api.refresh(["/b"]);
    await settle();
    expect(mayClose.mock.calls).toEqual([["/a"], ["/b"]]);
    expect(g.loaded.value).toBeNull();
  });

  it("closed on yes, unless it was opened again meanwhile", async () => {
    disk = {};
    let answer!: (ok: boolean) => void;
    const g = gate("/a", { mayClose: () => new Promise<boolean>((r) => (answer = r)) });
    await settle();
    disk["/a"] = "not-opened";
    await api.refresh(["/a"]);
    await settle();
    disk["/a"] = "admitted";
    await api.refresh(["/a"]);
    answer(true);
    await settle();
    expect(g.loaded.value).toBe("/a");
    disk["/a"] = "not-opened";
    await api.refresh(["/a"]);
    await settle();
    answer(true);
    await settle();
    expect(g.loaded.value).toBeNull();
    expect(g.blocked.value).toBe("not-opened");
  });
});
