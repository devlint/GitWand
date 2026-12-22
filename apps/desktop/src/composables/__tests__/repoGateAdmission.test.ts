/**
 * The gate and the folders' states together, only the backend's answers being
 * played: a refused folder must never load, whatever the order they come in.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, ref, type EffectScope } from "vue";

vi.mock("../../utils/backend", () => ({
  repoAdmitListed: vi.fn(async () => ({ admitted: [], leftOut: [], remaining: 0, sessionOnly: null })),
  repoAdmissionCheck: vi.fn(),
  repoOpenDialog: vi.fn(),
  repoRegistryForget: vi.fn(async () => true),
}));

type State = "admitted" | "not-opened" | "missing";
let scope: EffectScope;
let api: ReturnType<typeof import("../useRepoAdmission").useRepoAdmission>;
let useRepoGate: typeof import("../useRepoGate").useRepoGate;
let word: typeof import("../../utils/repoRefusal").wordRefusal;
/** The checks sent and not answered yet. */
let asked: { paths: string[]; answer(state: State): void }[];
/** When set, checks answer by themselves. */
let disk: Record<string, State> | null;

beforeEach(async () => {
  vi.resetModules();
  asked = [];
  disk = null;
  const backend = await import("../../utils/backend");
  vi.mocked(backend.repoAdmissionCheck).mockReset().mockImplementation(
    (paths) =>
      new Promise((resolve) => {
        const as = (f: (p: string) => State) => resolve(paths.map((path) => ({ path, state: f(path) })) as never);
        if (disk) as((p) => disk![p] ?? "admitted");
        else asked.push({ paths, answer: (state) => as(() => state) });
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
      prepare: async (p) => void log.push(`prepare ${p}`),
      shown: async (p) => void log.push(`shown ${p}`),
      resume: async (p) => void log.push(`resume ${p}`),
      mayClose: () => true,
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

  it("the folders entered together are asked about in one check", async () => {
    gate("/a");
    void api.enter("/a");
    void api.enter("/b");
    await settle();
    expect(asked.map((c) => c.paths)).toEqual([["/a", "/b"]]);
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
