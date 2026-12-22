import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../utils/backend", () => ({
  repoAdmitListed: vi.fn(),
  repoAdmissionCheck: vi.fn(),
  pickFolder: vi.fn(),
}));

type Backend = typeof import("../../utils/backend");
let backend: { [K in "repoAdmitListed" | "repoAdmissionCheck" | "pickFolder"]: ReturnType<typeof vi.mocked<Backend[K]>> };
let useRepoAdmission: typeof import("../useRepoAdmission").useRepoAdmission;
let sessionOnlyReason: typeof import("../../utils/sessionOnly").sessionOnlyReason;

const answer = { admitted: [], leftOut: [], remaining: 0, sessionOnly: null };

// The state and the "once" live at module level: a new module per test.
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  const b = await import("../../utils/backend");
  backend = {
    repoAdmitListed: vi.mocked(b.repoAdmitListed).mockReset().mockResolvedValue(answer),
    repoAdmissionCheck: vi.mocked(b.repoAdmissionCheck).mockReset().mockResolvedValue([]),
    pickFolder: vi.mocked(b.pickFolder).mockReset().mockResolvedValue(null),
  };
  ({ useRepoAdmission } = await import("../useRepoAdmission"));
  ({ sessionOnlyReason } = await import("../../utils/sessionOnly"));
  vi.spyOn(console, "info").mockImplementation(() => {});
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

describe("refresh and stateOf", () => {
  it("is unknown before a check, then what the backend says, for every caller", async () => {
    const a = useRepoAdmission();
    expect(a.stateOf("/a")).toBe("unknown");
    backend.repoAdmissionCheck.mockResolvedValue([
      { path: "/a", state: "admitted" },
      { path: "/b", state: "not-opened" },
      { path: "/c", state: "missing" },
    ]);
    await a.refresh(["/a", "/b", "/c"]);
    expect(["/a", "/b", "/c", "/d"].map(useRepoAdmission().stateOf)).toEqual([
      "admitted", "not-opened", "missing", "unknown",
    ]);
  });

  it("a failed check leaves unknown, never not-opened, even after a refusal", async () => {
    const a = useRepoAdmission();
    backend.repoAdmissionCheck.mockRejectedValueOnce(new Error("away"));
    await a.refresh(["/a"]);
    expect(a.stateOf("/a")).toBe("unknown");
    backend.repoAdmissionCheck.mockResolvedValueOnce([{ path: "/a", state: "not-opened" }]);
    await a.refresh(["/a"]);
    backend.repoAdmissionCheck.mockRejectedValueOnce(new Error("away"));
    await a.refresh(["/a"]);
    expect(a.stateOf("/a")).toBe("unknown");
  });

  it("a late answer does not replace a newer one", async () => {
    const a = useRepoAdmission();
    let late!: (v: { path: string; state: "not-opened" }[]) => void;
    backend.repoAdmissionCheck.mockImplementationOnce(() => new Promise((r) => (late = r)));
    const first = a.refresh(["/a", "/b"]);
    backend.repoAdmissionCheck.mockResolvedValueOnce([{ path: "/a", state: "admitted" }]);
    await a.refresh(["/a"]);
    late([{ path: "/a", state: "not-opened" }, { path: "/b", state: "not-opened" }]);
    await first;
    expect(a.stateOf("/a")).toBe("admitted");
    expect(a.stateOf("/b")).toBe("not-opened");
  });

  it("asks nothing for no path", async () => {
    await useRepoAdmission().refresh([]);
    expect(backend.repoAdmissionCheck).not.toHaveBeenCalled();
  });
});

describe("reopen", () => {
  it("opens the picker at the folder, then reads the state again", async () => {
    const a = useRepoAdmission();
    backend.pickFolder.mockResolvedValue("/a");
    backend.repoAdmissionCheck.mockResolvedValue([{ path: "/a", state: "admitted" }]);
    expect(await a.reopen("/a")).toBe("/a");
    expect(backend.pickFolder).toHaveBeenCalledWith("repo", "/a");
    expect(a.stateOf("/a")).toBe("admitted");
  });

  it("another folder picked: both are read, the first stays not opened", async () => {
    const a = useRepoAdmission();
    backend.pickFolder.mockResolvedValue("/b");
    backend.repoAdmissionCheck.mockResolvedValue([
      { path: "/a", state: "not-opened" },
      { path: "/b", state: "admitted" },
    ]);
    expect(await a.reopen("/a")).toBe("/b");
    expect(backend.repoAdmissionCheck).toHaveBeenCalledWith(["/a", "/b"]);
    expect(a.stateOf("/a")).toBe("not-opened");
  });

  it("cancelled: null, and nothing is asked", async () => {
    expect(await useRepoAdmission().reopen("/a")).toBeNull();
    expect(backend.repoAdmissionCheck).not.toHaveBeenCalled();
  });
});
