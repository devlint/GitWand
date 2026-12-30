import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain JavaScript, no types
import { createRepoRegistry } from "../../../devRepoRegistry.mjs";

vi.mock("../../utils/backend", () => ({
  repoAdmitListed: vi.fn(),
  repoAdmissionCheck: vi.fn(),
  repoOpenDialog: vi.fn(),
  repoRegistryForget: vi.fn(),
  gitCheckEmbeddedRepo: vi.fn(),
}));

type Backend = typeof import("../../utils/backend");
let backend: { [K in "repoAdmitListed" | "repoAdmissionCheck" | "repoOpenDialog" | "repoRegistryForget"]: ReturnType<typeof vi.mocked<Backend[K]>> };
let useRepoAdmission: typeof import("../useRepoAdmission").useRepoAdmission;
let sessionOnlyReason: typeof import("../../utils/sessionOnly").sessionOnlyReason;

const answer = { admitted: [], leftOut: [], noAnswer: [], sessionOnly: null };

// The state and the "once" live at module level: a new module per test.
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  const b = await import("../../utils/backend");
  backend = {
    repoAdmitListed: vi.mocked(b.repoAdmitListed).mockReset().mockResolvedValue(answer),
    repoAdmissionCheck: vi.mocked(b.repoAdmissionCheck).mockReset().mockResolvedValue([]),
    repoOpenDialog: vi.mocked(b.repoOpenDialog).mockReset().mockResolvedValue(null),
    repoRegistryForget: vi.mocked(b.repoRegistryForget).mockReset().mockResolvedValue(true),
  };
  ({ useRepoAdmission } = await import("../useRepoAdmission"));
  ({ sessionOnlyReason } = await import("../../utils/sessionOnly"));
  vi.spyOn(console, "info").mockImplementation(() => {});
});

/** What the backend says of each folder; one left out does not answer in time. */
const says = (states: Record<string, string>) =>
  backend.repoAdmissionCheck.mockImplementation(async (paths) => {
    const known = paths.filter((p) => states[p]);
    if (known.length < paths.length) throw new Error("away");
    return known.map((path) => ({ path, state: states[path] })) as never;
  });
const sentPaths = () => (backend.repoAdmitListed.mock.calls[0][0] as { paths: string[] }).paths;

describe("migrateOnce", () => {
  it("sends the folders once, each one time, in the order given, with the app's language", async () => {
    const a = useRepoAdmission();
    await Promise.all([a.migrateOnce(["/t1", "/t2", "/t1", "/h1", "/t2"]), a.migrateOnce(["/other"])]);
    await useRepoAdmission().migrateOnce(["/again"]);
    expect(backend.repoAdmitListed).toHaveBeenCalledTimes(1);
    expect(backend.repoAdmitListed).toHaveBeenCalledWith({ reason: "migration", paths: ["/t1", "/t2", "/h1"] }, "en");
  });

  it("sends at most 25, counted once duplicates are gone, the first ones (tabs) kept", async () => {
    const tabs = Array.from({ length: 10 }, (_, i) => `/tab${i}`);
    const history = Array.from({ length: 20 }, (_, i) => `/h${i}`);
    await useRepoAdmission().migrateOnce([...tabs, tabs[0], ...history]);
    expect(sentPaths()).toEqual([...tabs, ...history.slice(0, 15)]);
  });

  it("sends an empty list too: a new installation has nothing to ask about", async () => {
    await useRepoAdmission().migrateOnce([]);
    expect(sentPaths()).toEqual([]);
  });

  it("ignores what is not a path in an old storage", async () => {
    await useRepoAdmission().migrateOnce(["/a", undefined, 3, ""] as string[]);
    expect(sentPaths()).toEqual(["/a"]);
  });

  it("resolves when the backend refuses (already asked) or is away: the app must start", async () => {
    backend.repoAdmitListed.mockRejectedValue("the folders opened before were already asked about");
    await expect(useRepoAdmission().migrateOnce(["/a"])).resolves.toBeUndefined();
    expect(sessionOnlyReason.value).toBeNull();
  });

  it("reports an access that could not be saved", async () => {
    backend.repoAdmitListed.mockResolvedValue({ ...answer, admitted: ["/a"], sessionOnly: "disk full" });
    await useRepoAdmission().migrateOnce(["/a"]);
    expect(sessionOnlyReason.value).toBe("disk full");
  });
});

describe("the end of the migration", () => {
  it("reports a migration that could not be saved, with no folder opened", async () => {
    backend.repoAdmitListed.mockResolvedValue({ ...answer, leftOut: ["/a"], sessionOnly: "disk full" });
    await useRepoAdmission().migrateOnce(["/a"]);
    expect(sessionOnlyReason.value).toBe("disk full");
  });

  it("a folder whose disk did not answer has that state at once, and is looked at again when it is entered", async () => {
    backend.repoAdmitListed.mockResolvedValue({ ...answer, noAnswer: ["/net"] });
    const a = useRepoAdmission();
    await a.migrateOnce(["/net"]);
    expect(a.blockOf("/net")).toBe("no-answer");
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/net", state: "not-opened" }]);
    expect(await a.enter("/net")).toBe("not-opened");
  });

  it("removes the workspace folder an earlier version remembered", async () => {
    localStorage.setItem("gitwand-workspace-dir", "/old");
    await useRepoAdmission().migrateOnce([]);
    expect(localStorage.getItem("gitwand-workspace-dir")).toBeNull();
  });
});

describe("a clone or a fork that just ended", () => {
  it("reads its state, and reports an access that could not be saved", async () => {
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/c", state: "admitted", sessionOnly: "disk full" }]);
    const a = useRepoAdmission();
    await a.confirmClone("/c");
    expect(a.stateOf("/c")).toBe("admitted");
    expect(sessionOnlyReason.value).toBe("disk full");
  });

  it("one the backend did not open is blocked, as any folder", async () => {
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/c", state: "not-opened" }]);
    const a = useRepoAdmission();
    await a.confirmClone("/c");
    expect(a.blockOf("/c")).toBe("not-opened");
  });
});

// The rules of the backend's twin, on real folders.
describe("a folder that is not a repository is not one never opened", () => {
  let base: string;
  let registry: { check(p: string[]): never; open(purpose: string, p: string): unknown };
  const repo = (name: string) => {
    const dir = join(base, name);
    execFileSync("git", ["init", "-q", dir]);
    return dir;
  };

  beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "gw-admission-")));
    registry = createRepoRegistry();
    backend.repoAdmissionCheck.mockImplementation(async (paths) => registry.check(paths));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  const pickItself = () =>
    backend.repoOpenDialog.mockImplementation(async (purpose, _locale, dir) => registry.open(purpose, dir!) as never);

  it("picking a plain folder ends as not-a-repository", async () => {
    const plain = join(base, "plain");
    mkdirSync(plain);
    pickItself();
    const a = useRepoAdmission();
    expect(await a.pickRepo(plain)).toBe(plain);
    expect(a.stateOf(plain)).toBe("not-a-repository");
  });

  it("a broken .git is not-opened until it was picked in vain, then not-a-repository, until it is repaired", async () => {
    // A worktree whose main repository is gone.
    const broken = join(base, "broken");
    mkdirSync(broken);
    writeFileSync(join(broken, ".git"), `gitdir: ${join(base, "gone/.git/worktrees/x")}\n`);
    pickItself();
    const a = useRepoAdmission();
    await a.refresh([broken]);
    expect(a.stateOf(broken)).toBe("not-opened");
    await a.pickRepo(broken);
    expect(a.stateOf(broken)).toBe("not-a-repository");
    await a.refresh([broken]);
    expect(a.stateOf(broken)).toBe("not-a-repository");
    rmSync(join(broken, ".git"));
    execFileSync("git", ["init", "-q", broken]);
    await a.pickRepo(broken);
    expect(a.stateOf(broken)).toBe("admitted");
  });

  it("repaired by hand: Open is back when the window is, not at the picker's own return", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const broken = join(base, "broken");
      mkdirSync(broken);
      writeFileSync(join(broken, ".git"), `gitdir: ${join(base, "gone/.git/worktrees/x")}\n`);
      pickItself();
      const a = useRepoAdmission();
      await a.pickRepo(broken);
      // Closing a native picker gives the window its focus back.
      await a.recheck([broken]);
      expect(a.stateOf(broken)).toBe("not-a-repository");
      rmSync(join(broken, ".git"));
      execFileSync("git", ["init", "-q", broken]);
      vi.setSystemTime(Date.now() + 5_000);
      await a.recheck([broken]);
      expect(a.stateOf(broken)).toBe("not-opened");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a tab whose .git was deleted goes from not-opened to not-a-repository", async () => {
    const tab = repo("tab");
    const a = useRepoAdmission();
    await a.refresh([tab]);
    expect(a.stateOf(tab)).toBe("not-opened");
    rmSync(join(tab, ".git"), { recursive: true });
    await a.refresh([tab]);
    expect(a.stateOf(tab)).toBe("not-a-repository");
  });
});

describe("refresh and stateOf", () => {
  it("is unknown before a check, then what the backend says, for every caller", async () => {
    const a = useRepoAdmission();
    expect(a.stateOf("/a")).toBe("unknown");
    says({ "/a": "admitted", "/b": "not-opened", "/c": "missing" });
    await a.refresh(["/a", "/b", "/c"]);
    expect(["/a", "/b", "/c", "/d"].map(useRepoAdmission().stateOf)).toEqual([
      "admitted", "not-opened", "missing", "unknown",
    ]);
  });

  it("a check that fails is made once more; failing twice, or answering nothing, the folder may not be used", async () => {
    const a = useRepoAdmission();
    backend.repoAdmissionCheck.mockRejectedValueOnce(new Error("away")).mockResolvedValueOnce([{ path: "/a", state: "admitted" }]);
    await a.refresh(["/a"]);
    expect(a.isUsable("/a")).toBe(true);
    backend.repoAdmissionCheck.mockClear().mockRejectedValue(new Error("away"));
    await a.refresh(["/a"]);
    expect(backend.repoAdmissionCheck.mock.calls).toEqual([[["/a"]], [["/a"]]]);
    expect([a.blockOf("/a"), a.isUsable("/a")]).toEqual(["no-answer", false]);
    backend.repoAdmissionCheck.mockResolvedValue([]);
    await a.refresh(["/b"]);
    expect(a.blockOf("/b")).toBe("no-answer");
  });

  describe("a disk slower than the time a check has", () => {
    /** The calls sent, each answered by hand. */
    let calls: Array<{ answer(state: string): void; fail(): void }>;
    beforeEach(() => {
      vi.useFakeTimers();
      calls = [];
      backend.repoAdmissionCheck.mockImplementation((paths) => new Promise((resolve, reject) => {
        calls.push({
          answer: (state) => resolve(paths.map((path) => ({ path, state })) as never),
          fail: () => reject(new Error("away")),
        });
      }));
    });
    afterEach(() => vi.useRealTimers());
    const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

    it("a check has 10 s, and 10 s once more; then the folder is asked nothing while it stays silent", async () => {
      const a = useRepoAdmission();
      void a.refresh(["/a"]);
      await pass(9_999);
      expect([calls.length, a.stateOf("/a")]).toEqual([1, "unknown"]);
      await pass(10_001);
      expect([calls.length, a.stateOf("/a")]).toEqual([2, "no-answer"]);
      await pass(3_600_000);
      expect(calls).toHaveLength(2);
    });

    it("it answers at last: the folder is checked again, once for both calls", async () => {
      const a = useRepoAdmission();
      void a.refresh(["/a"]);
      await pass(20_000);
      calls[0].answer("admitted");
      calls[1].answer("admitted");
      await pass(0);
      expect([calls.length, a.isLooking("/a")]).toEqual([3, true]);
      calls[2].answer("admitted");
      await pass(0);
      expect([calls.length, a.stateOf("/a")]).toEqual([3, "admitted"]);
    });

    it("that check gets no answer in time either: it is the last one, whatever answers later", async () => {
      const a = useRepoAdmission();
      void a.refresh(["/a"]);
      await pass(20_000);
      calls[0].answer("admitted");
      await pass(20_000);
      const sent = calls.length;
      expect(a.stateOf("/a")).toBe("no-answer");
      for (const c of calls) c.answer("admitted");
      await pass(60_000);
      expect([calls.length, a.stateOf("/a")]).toEqual([sent, "no-answer"]);
      // "Try again" starts afresh.
      void a.refresh(["/a"]);
      calls[calls.length - 1].answer("admitted");
      await pass(0);
      expect(a.stateOf("/a")).toBe("admitted");
    });

    it("nothing is checked again when the folder answered meanwhile, is being looked at, or was forgotten", async () => {
      const a = useRepoAdmission();
      void a.refresh(["/a", "/b"]);
      await pass(20_000);
      void a.refresh(["/a", "/b"]);
      expect(calls).toHaveLength(6);
      calls[0].answer("admitted");
      await pass(0);
      expect(calls).toHaveLength(6);
      calls[4].answer("not-opened");
      calls[5].answer("admitted");
      await pass(0);
      for (const c of calls) c.fail();
      await pass(0);
      expect([calls.length, a.stateOf("/a"), a.stateOf("/b")]).toEqual([6, "not-opened", "admitted"]);
    });
  });

  it("a late answer does not replace a newer one", async () => {
    const a = useRepoAdmission();
    let late!: (v: { path: string; state: "not-opened" }[]) => void;
    backend.repoAdmissionCheck.mockImplementationOnce(() => new Promise((r) => (late = r)));
    const first = a.refresh(["/a"]);
    backend.repoAdmissionCheck.mockResolvedValueOnce([{ path: "/a", state: "admitted" }]);
    await a.refresh(["/a"]);
    // Whoever waited for the first check goes on with the newer answer.
    await first;
    late([{ path: "/a", state: "not-opened" }]);
    await new Promise((r) => setTimeout(r));
    expect(a.stateOf("/a")).toBe("admitted");
  });

  it("asks nothing for no path", async () => {
    await useRepoAdmission().refresh([]);
    expect(backend.repoAdmissionCheck).not.toHaveBeenCalled();
  });
});

describe("pickRepo", () => {
  const picks = (path: string, over = {}) =>
    backend.repoOpenDialog.mockResolvedValue({ path, registered: true, sessionOnly: null, ...over });

  it("opens the picker at the folder, then reads the state again", async () => {
    const a = useRepoAdmission();
    picks("/a", { sessionOnly: "disk full" });
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/a", state: "admitted" }]);
    expect(await a.pickRepo("/a")).toBe("/a");
    expect(backend.repoOpenDialog.mock.calls).toEqual([["repo", "en", "/a"]]);
    expect(a.stateOf("/a")).toBe("admitted");
    expect(sessionOnlyReason.value).toBe("disk full");
  });

  it("another folder picked: every known folder is read again, the first stays not opened", async () => {
    const a = useRepoAdmission();
    says({ "/a": "not-opened", "/b": "admitted" });
    await a.refresh(["/a"]);
    backend.repoAdmissionCheck.mockClear();
    picks("/b");
    expect(await a.pickRepo("/a")).toBe("/b");
    expect(backend.repoAdmissionCheck.mock.calls.flat(2).sort()).toEqual(["/a", "/b"]);
    expect(a.stateOf("/a")).toBe("not-opened");
  });

  it("does not wait for a known folder that does not answer", async () => {
    const a = useRepoAdmission();
    backend.repoAdmissionCheck.mockImplementation(([path]) =>
      path === "/dead" ? new Promise(() => {}) : Promise.resolve([{ path, state: "admitted" }]),
    );
    void a.refresh(["/dead"]);
    picks("/b");
    expect(await a.pickRepo()).toBe("/b");
    expect(a.isUsable("/b")).toBe(true);
    await a.forget("/b");
  });

  it("cancelled: null, and nothing is asked", async () => {
    expect(await useRepoAdmission().pickRepo("/a")).toBeNull();
    expect(backend.repoAdmissionCheck).not.toHaveBeenCalled();
  });

  it("one picker at a time: a second request is as a cancel; a failed one does not hold the next", async () => {
    let fail!: (e: Error) => void;
    backend.repoOpenDialog.mockImplementationOnce(() => new Promise((_, r) => (fail = r)));
    const a = useRepoAdmission();
    const first = a.pickRepo();
    expect(await a.pickRepo()).toBeNull();
    expect(backend.repoOpenDialog).toHaveBeenCalledTimes(1);
    fail(new Error("no window"));
    await expect(first).rejects.toThrow("no window");
    picks("/b");
    expect(await a.pickRepo()).toBe("/b");
  });
});

describe("entering a folder", () => {
  it("waits for the answer to the start's question, then says why the folder is blocked", async () => {
    let settle!: (v: typeof answer) => void;
    backend.repoAdmitListed.mockImplementation(() => new Promise((r) => (settle = r)));
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/a", state: "missing" }]);
    const a = useRepoAdmission();
    void a.migrateOnce(["/a"]);
    const entered = a.enter("/a");
    await new Promise((r) => setTimeout(r, 5));
    expect(backend.repoAdmissionCheck).not.toHaveBeenCalled();
    expect(a.isUsable("/a")).toBe(false);
    settle(answer);
    expect(await entered).toBe("missing");
    expect(a.isUsable("/a")).toBe(false);
  });

  it("does not wait when nobody asked (a component mounted alone); only an answer lets a folder in", async () => {
    const a = useRepoAdmission();
    backend.repoAdmissionCheck.mockResolvedValueOnce([{ path: "/a", state: "admitted" }]);
    expect(await a.enter("/a")).toBeNull();
    backend.repoAdmissionCheck.mockRejectedValue(new Error("away"));
    expect(await a.enter("/b")).toBe("no-answer");
    expect([a.isUsable("/a"), a.isUsable("/b"), a.isUsable("/never-asked")]).toEqual([true, false, false]);
  });
});

describe("a reload while the start's question is on screen", () => {
  it("waits for that question instead of going on without its answer", async () => {
    vi.useFakeTimers();
    try {
      backend.repoAdmitListed
        .mockRejectedValueOnce("another GitWand window is already on screen")
        .mockRejectedValueOnce("another GitWand window is already on screen")
        .mockRejectedValueOnce("the folders opened before were already asked about");
      const a = useRepoAdmission();
      let ended = false;
      void a.migrateOnce(["/a"]).then(() => (ended = true));
      await vi.advanceTimersByTimeAsync(600);
      expect(ended).toBe(false);
      await vi.advanceTimersByTimeAsync(600);
      expect(ended).toBe(true);
      expect(backend.repoAdmitListed).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("what makes the states be read again", () => {
  it("by itself, only once the check under way has ended", async () => {
    const a = useRepoAdmission();
    backend.repoAdmissionCheck.mockImplementation(() => new Promise(() => {}));
    void a.refresh(["/a"]);
    for (let i = 0; i < 5; i++) await a.recheck(["/a"]);
    expect(backend.repoAdmissionCheck).toHaveBeenCalledTimes(1);
  });

  it("forgetting a folder, a removal that could not be saved included", async () => {
    const a = useRepoAdmission();
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/a", state: "admitted" }]);
    await a.refresh(["/a"]);
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/a", state: "not-opened" }]);
    await a.forget("/a", ["/a"]);
    expect(backend.repoRegistryForget).toHaveBeenCalledWith("/a");
    expect(a.stateOf("/a")).toBe("not-opened");
    backend.repoRegistryForget.mockRejectedValueOnce(new Error("disk full"));
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/a", state: "missing" }]);
    await expect(a.forget("/a", ["/a"])).rejects.toThrow("disk full");
    expect(a.stateOf("/a")).toBe("missing");
  });

  it("forgetting waits for the folders it is asked to, and follows no other for it", async () => {
    const a = useRepoAdmission();
    says({ "/code/a/src": "admitted" });
    await a.refresh(["/code/a/src"]);
    backend.repoAdmissionCheck.mockClear();
    says({ "/code/a/src": "not-opened" });
    await a.forget("/code/a", ["/code/a/src"]);
    expect(a.stateOf("/code/a/src")).toBe("not-opened");
    expect(backend.repoAdmissionCheck.mock.calls).toEqual([[["/code/a/src"]]]);
    expect(a.stateOf("/code/a")).toBe("unknown");
  });

  it("a command's refusal: every known folder, once for a burst", async () => {
    const { wordRefusal } = await import("../../utils/repoRefusal");
    const a = useRepoAdmission();
    says({ "/tmp/a": "admitted", "/b": "admitted" });
    await a.refresh(["/tmp/a", "/b"]);
    backend.repoAdmissionCheck.mockClear();
    says({ "/tmp/a": "not-opened", "/b": "admitted" });
    // Refused under its canonical spelling, which no tab has.
    for (let i = 0; i < 5; i++) wordRefusal("repo-not-opened: /private/tmp/a");
    await vi.waitFor(() => expect(a.stateOf("/tmp/a")).toBe("not-opened"));
    expect(backend.repoAdmissionCheck.mock.calls).toEqual([[["/tmp/a"]], [["/b"]]]);
  });

  describe("refusals that go on", () => {
    let word: (err: unknown) => unknown;
    const looks = (path: string) => backend.repoAdmissionCheck.mock.calls.filter(([[p]]) => p === path).length;
    beforeEach(async () => {
      vi.useFakeTimers();
      word = (await import("../../utils/repoRefusal")).wordRefusal;
    });
    afterEach(() => vi.useRealTimers());

    async function known(states: Record<string, string>) {
      const a = useRepoAdmission();
      says(states);
      await a.refresh(Object.keys(states));
      backend.repoAdmissionCheck.mockClear();
      return a;
    }

    it("ten in one second: one look at each known folder; one after that look: another", async () => {
      const a = await known({ "/a": "admitted", "/b": "admitted" });
      says({ "/a": "not-opened", "/b": "admitted" });
      for (let i = 0; i < 10; i++) {
        word("repo-not-opened: /a");
        await vi.advanceTimersByTimeAsync(100);
      }
      expect([looks("/a"), looks("/b")]).toEqual([1, 1]);
      expect(a.stateOf("/a")).toBe("not-opened");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(looks("/a")).toBe(1);
      word("repo-not-opened: /a");
      await vi.advanceTimersByTimeAsync(0);
      expect([looks("/a"), looks("/b")]).toEqual([2, 2]);
    });

    it("ten folders refused in one second: still one look", async () => {
      const paths = Array.from({ length: 10 }, (_, i) => `/r${i}`);
      const all = (state: string) => Object.fromEntries(paths.map((p) => [p, state]));
      await known(all("admitted"));
      says(all("not-opened"));
      for (const p of paths) {
        word(`repo-not-opened: ${p}`);
        await vi.advanceTimersByTimeAsync(90);
      }
      await vi.advanceTimersByTimeAsync(60_000);
      expect(paths.map(looks)).toEqual(paths.map(() => 1));
    });

    it("folders no tab shows, refused again and again, cause no other look", async () => {
      await known({ "/a": "admitted" });
      word("repo-not-opened: /p1");
      word("repo-not-opened: /p2");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(looks("/a")).toBe(1);
    });

    it("one refused just after, under the path its link leads to, is not lost", async () => {
      const a = await known({ "/a": "admitted" });
      const answer = (state: string) =>
        backend.repoAdmissionCheck.mockImplementation(async (paths) => paths.map((path) => ({ path, state, folder: `/private${path}` })) as never);
      answer("admitted");
      await a.refresh(["/a"]);
      word("repo-not-opened: /other");
      await vi.advanceTimersByTimeAsync(300);
      answer("not-opened");
      word("repo-not-opened: /private/a");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(a.stateOf("/a")).toBe("not-opened");
    });

    it("a folder refused just after a look that found it open is not lost", async () => {
      const a = await known({ "/a": "admitted", "/b": "admitted" });
      says({ "/a": "not-opened", "/b": "admitted" });
      word("repo-not-opened: /a");
      await vi.advanceTimersByTimeAsync(300);
      says({ "/a": "not-opened", "/b": "not-opened" });
      word("repo-not-opened: /b");
      await vi.advanceTimersByTimeAsync(60_000);
      expect(a.stateOf("/b")).toBe("not-opened");
      expect(looks("/b")).toBe(2);
    });
  });
});

describe("a submodule opened from the repository around it", () => {
  let look: ReturnType<typeof vi.mocked<Backend["gitCheckEmbeddedRepo"]>>;
  beforeEach(async () => {
    const stored: Record<string, string> = { "gitwand-submodule-tabs": JSON.stringify([["/r/x", { repo: "/r", path: "x" }]]) };
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => stored[k] ?? null,
      setItem: (k: string, v: string) => void (stored[k] = v),
      removeItem: (k: string) => void delete stored[k],
    });
    look = vi.mocked((await import("../../utils/backend")).gitCheckEmbeddedRepo).mockReset().mockResolvedValue("ok");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is looked at with each check, and no other folder is", async () => {
    says({ "/r": "admitted", "/r/x": "admitted", "/plain": "admitted" });
    const a = useRepoAdmission();
    await a.refresh(["/r", "/r/x", "/plain"]);
    expect(look.mock.calls).toEqual([["/r", "x", true]]);
    expect(backend.repoAdmissionCheck).toHaveBeenCalledTimes(3);
    expect(["/r", "/r/x", "/plain"].map(a.isUsable)).toEqual([true, true, true]);
  });

  it.each([
    ["admitted", "refused", "refused"],
    ["not-opened", "refused", "refused"],
    ["admitted", "not-initialized", "not-initialized"],
    ["not-opened", "ok", "not-opened"],
  ] as const)("%s and %s: %s, whoever asks", async (state, there, shown) => {
    says({ "/r/x": state });
    look.mockResolvedValue(there);
    expect(await useRepoAdmission().enter("/r/x")).toBe(shown);
    expect(useRepoAdmission().isUsable("/r/x")).toBe(false);
  });

  it("is not used when it cannot be looked at, and a refusal keeps its reason", async () => {
    look.mockRejectedValue(new Error("away"));
    says({ "/r/x": "admitted" });
    expect(await useRepoAdmission().enter("/r/x")).toBe("no-answer");
    says({ "/r/x": "not-opened" });
    expect(await useRepoAdmission().enter("/r/x")).toBe("not-opened");
    look.mockClear();
    says({ "/r/x": "missing" });
    expect(await useRepoAdmission().enter("/r/x")).toBe("missing");
    expect(look).not.toHaveBeenCalled();
  });

  it("picked by the user, it opens", async () => {
    says({ "/r/x": "admitted" });
    look.mockResolvedValue("refused");
    const a = useRepoAdmission();
    expect(await a.enter("/r/x")).toBe("refused");
    backend.repoOpenDialog.mockResolvedValue({ path: "/r/x", registered: true, sessionOnly: null });
    await a.pickRepo("/r/x");
    expect(a.blockOf("/r/x")).toBeNull();
  });

  /** The backend's whole answer for each folder. */
  const reports = (all: Record<string, object>) =>
    backend.repoAdmissionCheck.mockImplementation(async (paths) => paths.map((path) => ({ path, ...all[path] })) as never);
  const stored = (tab: string, repo: string, path: string) =>
    localStorage.setItem("gitwand-submodule-tabs", JSON.stringify([[tab, { repo, path }]]));

  it("on Windows, picked with the other separators, its tab opens", async () => {
    stored("C:\\r/sub", "C:\\r", "sub");
    says({ "C:\\r/sub": "admitted", "C:\\r\\sub": "admitted" });
    look.mockResolvedValue("refused");
    const a = useRepoAdmission();
    expect(await a.enter("C:\\r/sub")).toBe("refused");
    backend.repoOpenDialog.mockResolvedValue({ path: "C:\\r\\sub", registered: true, sessionOnly: null });
    await a.pickRepo("C:\\r/sub");
    expect(a.blockOf("C:\\r/sub")).toBeNull();
    expect(a.blockOf("C:\\r\\sub")).toBeNull();
  });

  it("on Windows, it is looked at whichever way its tab is written", async () => {
    stored("C:\\r/sub", "C:\\r", "sub");
    says({ "c:\\R\\sub": "admitted" });
    look.mockResolvedValue("refused");
    expect(await useRepoAdmission().enter("c:\\R\\sub")).toBe("refused");
  });

  it("picked by another path to the same folder, its tab opens; another folder leaves it blocked", async () => {
    const inside = { state: "admitted", isRoot: false };
    reports({ "/r/x": { ...inside, folder: "/private/r/x" }, "/private/r/x": { ...inside, folder: "/private/r/x" }, "/other": { ...inside, folder: "/other" } });
    look.mockResolvedValue("refused");
    const a = useRepoAdmission();
    await a.enter("/r/x");
    backend.repoOpenDialog.mockResolvedValue({ path: "/other", registered: true, sessionOnly: null });
    await a.pickRepo("/r/x");
    expect(a.blockOf("/r/x")).toBe("refused");
    backend.repoOpenDialog.mockResolvedValue({ path: "/private/r/x", registered: true, sessionOnly: null });
    await a.pickRepo("/r/x");
    expect(a.blockOf("/r/x")).toBeNull();
  });

  it("opened for itself, then replaced: refused, until it is opened again", async () => {
    reports({ "/r/x": { state: "admitted", isRoot: true } });
    const a = useRepoAdmission();
    expect(await a.enter("/r/x")).toBeNull();
    look.mockResolvedValue("refused");
    await a.refresh(["/r/x"]);
    expect(a.blockOf("/r/x")).toBe("refused");
    backend.repoOpenDialog.mockResolvedValue({ path: "/r/x", registered: true, sessionOnly: null });
    await a.pickRepo("/r/x");
    expect(a.blockOf("/r/x")).toBeNull();
  });

  it.each(["repo-not-opened: /r", "away"])("opened for itself, it does without a look that fails (%s)", async (why) => {
    reports({ "/r/x": { state: "admitted", isRoot: true } });
    look.mockRejectedValue(new Error(why));
    expect(await useRepoAdmission().enter("/r/x")).toBeNull();
  });

  it("the repository around it is no longer opened: said so, not that a disk is slow", async () => {
    look.mockRejectedValue(new Error("repo-not-opened: /r"));
    reports({ "/r/x": { state: "admitted", isRoot: false } });
    const a = useRepoAdmission();
    expect(await a.enter("/r/x")).toBe("unchecked");
    backend.repoOpenDialog.mockResolvedValue({ path: "/r/x", registered: true, sessionOnly: null });
    await a.pickRepo("/r/x");
    expect(a.blockOf("/r/x")).toBeNull();
  });

  describe("while the repository around it is busy", () => {
    let end!: (state: "ok" | "refused") => void;
    beforeEach(() => {
      vi.useFakeTimers();
      look.mockReset().mockImplementationOnce(() => new Promise((r) => (end = r))).mockResolvedValue("ok");
      reports({ "/r/x": { state: "admitted", isRoot: false } });
    });
    afterEach(() => vi.useRealTimers());

    it("says so, starts no other look, and opens by itself when it ends", async () => {
      const a = useRepoAdmission();
      const entered = a.enter("/r/x");
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await entered).toBe("busy");
      void a.refresh(["/r/x"]);
      await vi.advanceTimersByTimeAsync(11_000);
      expect(a.stateOf("/r/x")).toBe("busy");
      expect(look).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(200_000);
      end("ok");
      await vi.advanceTimersByTimeAsync(0);
      expect(a.stateOf("/r/x")).toBe("admitted");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("opened for itself, it does not wait for that", async () => {
      reports({ "/r/x": { state: "admitted", isRoot: true } });
      const entered = useRepoAdmission().enter("/r/x");
      await vi.advanceTimersByTimeAsync(11_000);
      expect(await entered).toBeNull();
    });

    it("tried again, it joins the look under way", async () => {
      const a = useRepoAdmission();
      void a.enter("/r/x");
      await vi.advanceTimersByTimeAsync(11_000);
      const again = a.recheck(["/r/x"]);
      expect(a.isLooking("/r/x")).toBe(true);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(look).toHaveBeenCalledTimes(1);
      end("ok");
      await again;
      expect(a.stateOf("/r/x")).toBe("admitted");
    });

    it("a tab already in use stays so", async () => {
      const a = useRepoAdmission();
      look.mockReset().mockResolvedValueOnce("ok").mockImplementationOnce(() => new Promise((r) => (end = r))).mockResolvedValue("refused");
      await a.refresh(["/r/x"]);
      void a.refresh(["/r/x"]);
      await vi.advanceTimersByTimeAsync(11_000);
      expect([a.stateOf("/r/x"), a.isLooking("/r/x")]).toEqual(["admitted", false]);
      end("refused");
      await vi.advanceTimersByTimeAsync(0);
      expect(a.stateOf("/r/x")).toBe("refused");
    });

    it("picked meanwhile, it opens at once", async () => {
      const a = useRepoAdmission();
      void a.enter("/r/x");
      await vi.advanceTimersByTimeAsync(11_000);
      backend.repoOpenDialog.mockResolvedValue({ path: "/r/x", registered: true, sessionOnly: null });
      await a.pickRepo("/r/x");
      expect(a.blockOf("/r/x")).toBeNull();
    });
  });
});
