// @vitest-environment jsdom
/** The list of opened folders in Settings: reading it, its marks, Forget. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, type EffectScope } from "vue";
import type { RegistryRow } from "../../utils/backend";

const backend = vi.hoisted(() => ({
  repoAdmitListed: vi.fn(),
  repoAdmissionCheck: vi.fn(),
  repoOpenDialog: vi.fn(),
  repoRegistryForget: vi.fn(),
  repoRegistryList: vi.fn(),
}));
vi.mock("../../utils/backend", () => backend);

const row = (path: string, more: Partial<RegistryRow> = {}): RegistryRow => ({
  path, kind: "repo", broad: false, via: "dialog", addedAt: 1, ...more,
});

let stored: RegistryRow[];
let setAside: string | null;
/** What a check says of a folder; "hangs" never answers. */
let disk: Record<string, string>;
let scope: EffectScope;
let mods: {
  useOpenedRepos: typeof import("../useOpenedRepos").useOpenedRepos;
  offerUnsavedWork: typeof import("../../utils/unsavedWork").offerUnsavedWork;
  useRepoAdmission: typeof import("../useRepoAdmission").useRepoAdmission;
};

beforeEach(async () => {
  vi.resetModules();
  stored = [row("/code/a"), row("/code/b"), row("/code/c")];
  disk = {};
  setAside = null;
  backend.repoRegistryList.mockReset().mockImplementation(async () => ({ repos: [...stored], setAside }));
  backend.repoRegistryForget.mockReset().mockImplementation(async (path: string) => {
    const had = stored.some((r) => r.path === path);
    stored = stored.filter((r) => r.path !== path);
    return had;
  });
  backend.repoAdmissionCheck.mockReset().mockImplementation(([path]: string[], without?: string) => {
    if (disk[path] === "hangs") return new Promise(() => {});
    const covers = (p: string) => p !== without && (path === p || path.startsWith(`${p}/`));
    const by = stored.find((r) => covers(r.path))?.path ?? null;
    const state = disk[path] ?? (by ? "admitted" : "not-opened");
    return Promise.resolve([{ path, state, coveredBy: without && state === "admitted" ? by : null }]);
  });
  mods = {
    ...(await import("../useOpenedRepos")),
    ...(await import("../../utils/unsavedWork")),
    ...(await import("../useRepoAdmission")),
  };
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  vi.useRealTimers();
});

const list = () => scope.run(() => mods.useOpenedRepos())!;
const paths = (l: ReturnType<typeof list>) => l.rows.value.map((r) => r.path);

describe("reading the list", () => {
  it("shows what is stored before any folder answers, then its marks, each by its own check", async () => {
    disk = { "/code/a": "hangs", "/code/b": "missing" };
    const l = list();
    expect(l.read.value).toBe(false);
    await l.load();
    expect(paths(l)).toEqual(["/code/a", "/code/b", "/code/c"]);
    await vi.waitFor(() => expect(l.markOf("/code/b")).toBe("missing"));
    expect([l.read.value, l.markOf("/code/a"), l.markOf("/code/c")]).toEqual([true, null, null]);
    expect(backend.repoAdmissionCheck.mock.calls).toEqual(["/code/a", "/code/b", "/code/c"].map((p) => [[p], p]));
  });

  it("a folder that does not answer says so in time, and is not asked again while it still hangs", async () => {
    vi.useFakeTimers();
    let answer!: (r: unknown) => void;
    backend.repoAdmissionCheck.mockImplementation(([path]: string[]) =>
      path === "/code/a" ? new Promise((r) => (answer = r)) : Promise.resolve([{ path, state: "admitted" }]));
    const l = list();
    await l.load();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(l.markOf("/code/a")).toBe("no-answer");
    // Settings opened again: that call may hold a thread of the backend for ever.
    const again = list();
    await again.load();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(backend.repoAdmissionCheck.mock.calls.filter(([[p]]) => p === "/code/a")).toHaveLength(1);
    expect(again.markOf("/code/a")).toBe("no-answer");
    // Its disk is back.
    answer([{ path: "/code/a", state: "admitted" }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(again.markOf("/code/a")).toBeNull();
  });

  it("many folders: a few checks at a time", async () => {
    stored = Array.from({ length: 100 }, (_, i) => row(`/r/${i}`));
    const open: (() => void)[] = [];
    backend.repoAdmissionCheck.mockImplementation(([path]: string[]) =>
      new Promise((r) => open.push(() => r([{ path, state: "admitted" }]))));
    const l = list();
    await l.load();
    expect(l.rows.value).toHaveLength(100);
    expect(open.length).toBeLessThanOrEqual(6);
    for (let i = 0; i < 100; i++) {
      await vi.waitFor(() => expect(open.length).toBeGreaterThan(i));
      open[i]();
    }
    expect(backend.repoAdmissionCheck).toHaveBeenCalledTimes(100);
  });

  it("a folder the interface already follows is not asked again, and its mark follows it", async () => {
    disk = { "/code/a": "missing" };
    const { refresh } = mods.useRepoAdmission();
    await refresh(["/code/a"]);
    backend.repoAdmissionCheck.mockClear();
    const l = list();
    await l.load();
    await vi.waitFor(() => expect(backend.repoAdmissionCheck).toHaveBeenCalledTimes(2));
    expect(l.markOf("/code/a")).toBe("missing");
    expect(backend.repoAdmissionCheck.mock.calls.flat(2)).not.toContain("/code/a");
    disk = {};
    await refresh(["/code/a"]);
    expect(l.markOf("/code/a")).toBeNull();
  });

  it("the folders of the list are not followed for it: a refusal reads the open ones only", async () => {
    const l = list();
    await l.load();
    await vi.waitFor(() => expect(backend.repoAdmissionCheck).toHaveBeenCalledTimes(3));
    backend.repoAdmissionCheck.mockClear();
    const { wordRefusal } = await import("../../utils/repoRefusal");
    wordRefusal("repo-not-opened: /x");
    expect(backend.repoAdmissionCheck).not.toHaveBeenCalled();
  });

  it("a failed read is an error, not an empty list; trying again reads it", async () => {
    backend.repoRegistryList.mockRejectedValueOnce("cannot read opened-repos.json");
    const l = list();
    await l.load();
    expect([l.read.value, l.readError.value]).toEqual([false, "cannot read opened-repos.json"]);
    await l.load();
    expect([l.read.value, l.readError.value, paths(l).length]).toEqual([true, null, 3]);
    // Failed later on: what was read stays.
    backend.repoRegistryList.mockRejectedValueOnce(new Error("away"));
    await l.load();
    expect([l.read.value, l.readError.value, paths(l).length]).toEqual([true, "away", 3]);
  });

  it("an older answer never replaces a newer one", async () => {
    let late!: (r: unknown) => void;
    backend.repoRegistryList.mockImplementationOnce(() => new Promise((r) => (late = r)));
    const l = list();
    const first = l.load();
    await l.load();
    late({ repos: [], setAside: null });
    await first;
    expect(paths(l)).toHaveLength(3);
    expect(l.loading.value).toBe(false);
  });
});

describe("one row per folder", () => {
  it("the kinds of a folder are one row, and Forget takes them all off", async () => {
    stored = [
      row("/code/a", { via: "clone" }),
      row("/code/b"),
      row("/code/a", { kind: "workspace-dir", broad: true }),
      row("/code/ws", { kind: "workspace-dir", via: "workspace-file" }),
    ];
    const l = list();
    await l.load();
    expect(l.rows.value).toEqual([
      { path: "/code/a", workspace: true, broad: true, vias: ["clone", "dialog"] },
      { path: "/code/b", workspace: false, broad: false, vias: ["dialog"] },
      { path: "/code/ws", workspace: true, broad: false, vias: ["workspace-file"] },
    ]);
    expect(await l.forget("/code/a")).toBe(true);
    expect(backend.repoRegistryForget.mock.calls).toEqual([["/code/a"]]);
    expect(paths(l)).toEqual(["/code/b", "/code/ws"]);
  });

  it("a list that was set aside is told with the one that replaced it", async () => {
    stored = [];
    setAside = "/data/opened-repos.json.corrupt";
    const l = list();
    await l.load();
    expect(l.setAside.value).toBe(setAside);
  });
});

describe("a folder that another one covers", () => {
  beforeEach(() => {
    stored = [row("/mono"), row("/mono/sub"), row("/code/b")];
  });

  it("is told on its row before anything is forgotten, for a folder on screen too", async () => {
    await mods.useRepoAdmission().refresh(["/mono/sub"]);
    const l = list();
    await l.load();
    await vi.waitFor(() => expect(l.coverOf("/mono/sub")).toBe("/mono"));
    expect([l.coverOf("/mono"), l.coverOf("/code/b")]).toEqual([null, null]);
    // The folder that covers it is gone: nothing covers it any more.
    expect(await l.forget("/mono")).toBe(true);
    await vi.waitFor(() => expect(l.coverOf("/mono/sub")).toBeNull());
    expect(l.stillOpen.value).toBeNull();
  });

  it("after Forget: the access that remains is checked, and what gives it is named", async () => {
    const l = list();
    await l.load();
    expect(await l.forget("/mono/sub")).toBe(true);
    expect(l.stillOpen.value).toEqual({ path: "/mono/sub", by: "/mono" });
    // The next one replaces it.
    expect(await l.forget("/code/b")).toBe(true);
    expect(l.stillOpen.value).toBeNull();
  });

  it("after Forget, a folder whose disk hangs: the end does not wait for ever, and nothing is claimed", async () => {
    vi.useFakeTimers();
    const l = list();
    await l.load();
    await vi.advanceTimersByTimeAsync(0);
    disk = { "/mono/sub": "hangs" };
    const done = l.forget("/mono/sub");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await done).toBe(true);
    expect(l.stillOpen.value).toBeNull();
  });
});

describe("Forget", () => {
  it("removes the access, shows what is stored after, and has the open folders looked at again", async () => {
    const admission = mods.useRepoAdmission();
    await admission.refresh(["/code/a/src", "/code/b"]);
    const l = list();
    await l.load();
    expect(await l.forget("/code/a")).toBe(true);
    expect(backend.repoRegistryForget.mock.calls).toEqual([["/code/a"]]);
    expect(paths(l)).toEqual(["/code/b", "/code/c"]);
    await vi.waitFor(() => expect(admission.stateOf("/code/a/src")).toBe("not-opened"));
    expect(admission.stateOf("/code/b")).toBe("admitted");
    expect(l.forgetting.value).toBeNull();
  });

  it("does not wait for the folder's disk", async () => {
    disk = { "/code/a": "hangs" };
    void mods.useRepoAdmission().refresh(["/code/a"]);
    const l = list();
    await l.load();
    expect(await l.forget("/code/a")).toBe(true);
    expect(paths(l)).toEqual(["/code/b", "/code/c"]);
  });

  it("a removal that failed says why, and shows what is stored", async () => {
    backend.repoRegistryForget.mockRejectedValueOnce("disk full");
    const l = list();
    await l.load();
    expect(await l.forget("/code/a")).toBe(false);
    expect(l.forgetError.value).toEqual({ path: "/code/a", why: "disk full" });
    expect(paths(l)).toHaveLength(3);
    expect(await l.forget("/code/a")).toBe(true);
    expect(l.forgetError.value).toBeNull();
  });

  it("one at a time", async () => {
    let done!: (v: boolean) => void;
    backend.repoRegistryForget.mockImplementationOnce(() => new Promise((r) => (done = r)));
    const l = list();
    await l.load();
    const first = l.forget("/code/a");
    await vi.waitFor(() => expect(l.forgetting.value).toBe("/code/a"));
    expect(await l.forget("/code/b")).toBe(false);
    done(true);
    await first;
    expect(backend.repoRegistryForget).toHaveBeenCalledTimes(1);
  });
});

describe("Forget with unsaved work on screen", () => {
  function work(folders: string[], answer: boolean) {
    const release = vi.fn();
    const mayForget = vi.fn(async (_f: string[], _entry: string) => (answer ? release : null));
    scope.run(() => mods.offerUnsavedWork({ folders: () => folders, what: () => ({ files: [], merge: false, prText: false }), mayForget }));
    return { mayForget, release };
  }

  it("asks for the folders that would lose their access; no keeps the row and the access", async () => {
    const { mayForget } = work(["/code/a/src", "/code/b"], false);
    const l = list();
    await l.load();
    expect(await l.forget("/code/a")).toBe(false);
    expect(mayForget.mock.calls).toEqual([[["/code/a/src"], "/code/a"]]);
    expect(backend.repoRegistryForget).not.toHaveBeenCalled();
    expect(paths(l)).toHaveLength(3);
    expect([l.forgetError.value, l.forgetting.value]).toEqual([null, null]);
  });

  it("yes: the agreement holds until the folders were looked at again", async () => {
    const { refresh, stateOf } = mods.useRepoAdmission();
    await refresh(["/code/a/src"]);
    const { release } = work(["/code/a/src"], true);
    let at = "";
    release.mockImplementation(() => void (at = stateOf("/code/a/src")));
    const l = list();
    await l.load();
    expect(await l.forget("/code/a")).toBe(true);
    expect(release).toHaveBeenCalledTimes(1);
    expect(at).toBe("not-opened");
  });

  it.each([
    ["another repository", "/code/b"],
    ["one that another entry still opens", "/code/a/nested/src"],
  ])("%s: no question", async (_n, folder) => {
    stored.push(row("/code/a/nested"));
    const { mayForget } = work([folder], false);
    const l = list();
    await l.load();
    expect(await l.forget("/code/a")).toBe(true);
    expect(mayForget).not.toHaveBeenCalled();
  });

  it("a folder that cannot tell: asked about when it is below the one forgotten", async () => {
    disk = { "/code/a/src": "missing", "/code/b/src": "missing" };
    const { mayForget } = work(["/code/a/src", "/code/b/src"], true);
    const l = list();
    await l.load();
    await l.forget("/code/a");
    expect(mayForget.mock.calls[0][0]).toEqual(["/code/a/src"]);
  });

  it("one that was refused before has nothing more to lose", async () => {
    disk = { "/x": "not-opened" };
    await mods.useRepoAdmission().refresh(["/x"]);
    const { mayForget } = work(["/x"], false);
    const l = list();
    await l.load();
    expect(await l.forget("/code/a")).toBe(true);
    expect(mayForget).not.toHaveBeenCalled();
  });

  it("an interface that went away is not asked", async () => {
    const { mayForget } = work(["/code/a"], false);
    scope.stop();
    scope = effectScope();
    const l = list();
    await l.load();
    expect(await l.forget("/code/a")).toBe(true);
    expect(mayForget).not.toHaveBeenCalled();
  });
});

it("clearing the folder history leaves the list alone", async () => {
  const { useFolderHistory } = await import("../useFolderHistory");
  useFolderHistory().clearHistory();
  const l = list();
  await l.load();
  expect(backend.repoRegistryForget).not.toHaveBeenCalled();
  expect(paths(l)).toHaveLength(3);
});
