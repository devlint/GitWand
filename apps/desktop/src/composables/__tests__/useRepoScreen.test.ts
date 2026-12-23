// @vitest-environment jsdom
/** What App.vue hangs on the gate: unsaved work, the look after an error, the focus. */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { effectScope, nextTick, reactive, ref, type EffectScope } from "vue";

vi.mock("../../utils/backend", () => ({
  repoAdmitListed: vi.fn(),
  repoAdmissionCheck: vi.fn(),
  repoOpenDialog: vi.fn(),
  repoRegistryForget: vi.fn(),
}));

let scope: EffectScope;
let backend: typeof import("../../utils/backend");
let useRepoScreen: typeof import("../useRepoScreen").useRepoScreen;
let t: typeof import("../useI18n").t;
let tooManyLine: typeof import("../../utils/repoBlock").tooManyLine;
let disk: Record<string, string>;

beforeEach(async () => {
  vi.resetModules();
  disk = {};
  backend = await import("../../utils/backend");
  vi.mocked(backend.repoAdmissionCheck).mockReset().mockImplementation(async ([path]) => {
    if (disk[path] === "away") throw new Error("IPC timeout");
    return [{ path, state: disk[path] ?? "admitted" }] as never;
  });
  vi.mocked(backend.repoOpenDialog).mockReset().mockResolvedValue(null);
  ({ useRepoScreen } = await import("../useRepoScreen"));
  ({ t } = await import("../useI18n"));
  ({ tooManyLine } = await import("../../utils/repoBlock"));
  scope = effectScope();
});
afterEach(() => {
  scope.stop();
  document.body.innerHTML = "";
});

const settle = async () => {
  for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r));
  await nextTick();
};

async function screen(first: string | null = "/a") {
  const main = document.body.appendChild(document.createElement("main"));
  main.tabIndex = -1;
  const loaded = ref<string | null>(null);
  const work = reactive({ canUndo: false, conflicted: 0, lost: false, editors: [null, null] as ({ editing: boolean } | null)[] });
  /** The files edited in the File Explorer and not saved, by folder. */
  const edits: Record<string, string[]> = {};
  const active = ref(first);
  const deps = {
    active,
    loaded,
    load: async (p: string) => void (loaded.value = p),
    close: () => void (loaded.value = null),
    mayLoad: async () => true,
    prepare: async () => {},
    shown: async () => {},
    resume: vi.fn(async () => {}),
    work: () => work,
    files: { unsavedRepos: () => Object.keys(edits), unsavedPaths: (p: string) => edits[p] ?? [] },
    ask: vi.fn(async (_o: { message: string }, _still?: () => boolean) => false),
    error: ref<string | null>(null),
    main: ref<HTMLElement | null>(main),
    openPath: vi.fn(async (_p: string) => {}),
    wayBack: vi.fn((path: string): (() => void) | null => () => void (active.value = path)),
  };
  const s = scope.run(() => useRepoScreen(deps))!;
  await settle();
  const becomes = async (state: string) => {
    disk["/a"] = state;
    const { useRepoAdmission } = await import("../useRepoAdmission");
    await useRepoAdmission().refresh(["/a"]);
    await settle();
  };
  return { ...deps, ...s, work, edits, becomes };
}

describe("a repository refused while it is on screen", () => {
  it.each([
    ["nothing", {}, 0],
    ["conflicts not resolved by anyone yet", { conflicted: 2 }, 0],
    ["a merge that was finished", { canUndo: true }, 0],
    ["conflicts partly resolved", { canUndo: true, conflicted: 2 }, 1],
    ["a hunk open in the diff", { editors: [{ editing: true }, null] }, 1],
    ["a block open in the merge editor", { editors: [null, { editing: true }] }, 1],
    ["editors with nothing open", { editors: [{ editing: false }, { editing: false }] }, 0],
  ])("%s in progress: asked %#", async (_n, work, asked) => {
    const s = await screen();
    Object.assign(s.work, work);
    await s.becomes("not-opened");
    expect(s.ask).toHaveBeenCalledTimes(asked);
    // Kept on the "no"; nothing to keep otherwise.
    expect(s.loaded.value).toBe(asked ? "/a" : null);
    if (asked) expect(s.ask.mock.calls[0][0].message).toBe(t("repoAccess.loseEdits", "/a"));
  });

  it("a question that waited has no object once the folder is opened again", async () => {
    const s = await screen();
    s.work.editors = [{ editing: true }, null];
    let answer!: (ok: boolean) => void;
    s.ask.mockImplementation(() => new Promise((r) => (answer = r)));
    await s.becomes("not-opened");
    const still = s.ask.mock.calls[0][1]!;
    expect(still()).toBe(true);
    await s.becomes("admitted");
    expect(still()).toBe(false);
    answer(false);
  });
});

describe("forgetting the repository on screen from Settings", () => {
  const offered = async () => (await import("../../utils/unsavedWork")).unsavedWork()!;

  it("only unsaved work is named, and only of a repository on screen", async () => {
    const s = await screen();
    const work = await offered();
    expect(work.folders()).toEqual([]);
    s.work.editors = [null, { editing: true }];
    expect(work.folders()).toEqual(["/a"]);
    s.loaded.value = null;
    expect(work.folders()).toEqual([]);
  });

  it("files edited in the explorer are named too, in every project and worktree, on screen or not", async () => {
    const s = await screen();
    s.edits["/a"] = ["x.ts"];
    s.edits["/b-wt"] = ["y.ts"];
    expect((await offered()).folders()).toEqual(["/a", "/b-wt"]);
    s.work.editors = [null, { editing: true }];
    expect((await offered()).folders()).toEqual(["/a", "/b-wt"]);
  });

  it("those files are kept: said so, each by its name, and nothing is called discarded", async () => {
    const s = await screen();
    s.edits["/a"] = ["x.ts"];
    s.edits["/b"] = ["y.ts", "sub/z.ts"];
    s.ask.mockResolvedValueOnce(true);
    expect(await (await offered()).mayForget(["/a", "/b"], "/code")).not.toBeNull();
    expect(s.ask.mock.calls[0][0]).toMatchObject({
      message: t("openedRepos.keepFiles", "/code", "x.ts, y.ts, sub/z.ts"),
      confirmLabel: t("openedRepos.forget"),
    });
    // Saved, or its tab closed, while the question waited: nothing to ask about.
    const still = s.ask.mock.calls[0][1]!;
    expect(still()).toBe(true);
    for (const p of ["/a", "/b"]) delete s.edits[p];
    expect(still()).toBe(false);
  });

  it("both kinds of work: one question that tells them apart; many files are cut short", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.edits["/a"] = ["1", "2", "3", "4", "5", "6", "7"];
    await (await offered()).mayForget(["/a"], "/a");
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect(s.ask.mock.calls[0][0]).toMatchObject({
      message: `${t("openedRepos.loseEdits", "/a")} ${t("openedRepos.keepFiles", "/a", "1, 2, 3, 4, 5, … (+2)")}`,
      confirmLabel: t("files.discardChanges"),
    });
  });

  it("the work on screen is not named when another repository is the one forgotten", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.edits["/b"] = ["y.ts"];
    await (await offered()).mayForget(["/b"], "/b");
    expect(s.ask.mock.calls[0][0].message).toBe(t("openedRepos.keepFiles", "/b", "y.ts"));
  });

  it("no: nothing changes; the question waits behind the one being read", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    expect(await (await offered()).mayForget(["/a"], "/code")).toBeNull();
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect(s.ask.mock.calls[0][0]).toMatchObject({ message: t("openedRepos.loseEdits", "/code"), danger: true });
    expect(s.ask.mock.calls[0][1]!()).toBe(true);
    expect(s.loaded.value).toBe("/a");
  });

  it("yes: the refusal that follows closes it without asking twice", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.ask.mockResolvedValueOnce(true);
    const release = await (await offered()).mayForget(["/a"], "/a");
    await s.becomes("not-opened");
    release!();
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect([s.loaded.value, s.blocked.value]).toEqual([null, "not-opened"]);
  });

  it("a yes whose removal did not happen answers no later question", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.ask.mockResolvedValueOnce(true);
    (await (await offered()).mayForget(["/a"], "/a"))!();
    await s.becomes("not-opened");
    expect(s.ask).toHaveBeenCalledTimes(2);
    expect(s.loaded.value).toBe("/a");
  });
});

describe("an error", () => {
  it("has the folder on screen looked at: gone, the notice replaces the error, and background reads stop", async () => {
    const s = await screen();
    expect(s.liveFolder.value).toBe("/a");
    vi.mocked(backend.repoAdmissionCheck).mockClear();
    disk["/a"] = "missing";
    s.error.value = "fatal: cannot change to '/a'";
    await settle();
    expect(vi.mocked(backend.repoAdmissionCheck).mock.calls).toEqual([[["/a"]]]);
    expect([s.notice.value, s.error.value, s.liveFolder.value]).toEqual(["missing", null, null]);
    expect(s.blockedText.value).toBe(t("repoAccess.missing"));
  });

  it("with the folder still there: the error stays; without a repository, nothing is asked", async () => {
    const s = await screen();
    s.error.value = "boom";
    await settle();
    expect([s.notice.value, s.error.value]).toEqual([null, "boom"]);
    const none = await screen(null);
    vi.mocked(backend.repoAdmissionCheck).mockClear();
    none.error.value = "boom";
    await settle();
    expect(backend.repoAdmissionCheck).not.toHaveBeenCalled();
  });
});

describe("errors that follow each other", () => {
  it("do not start again the look under way, which would never end", async () => {
    const s = await screen();
    vi.mocked(backend.repoAdmissionCheck).mockClear().mockImplementation(() => new Promise(() => {}));
    for (const e of ["one", "two", "three"]) {
      s.error.value = e;
      await settle();
    }
    expect(backend.repoAdmissionCheck).toHaveBeenCalledTimes(1);
  });
});

describe("the button of a blocked tab", () => {
  function pressed() {
    const button = document.body.appendChild(document.createElement("button"));
    button.focus();
    return button;
  }

  it("Open: the folder loads in place, and the focus the button had goes to <main>", async () => {
    disk["/a"] = "not-opened";
    const s = await screen();
    const button = pressed();
    vi.mocked(backend.repoOpenDialog).mockImplementation(async () => {
      disk["/a"] = "admitted";
      button.remove();
      return { path: "/a", registered: true, sessionOnly: null };
    });
    await s.openBlocked("/a");
    await settle();
    expect(s.loaded.value).toBe("/a");
    expect(s.openPath).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(s.main.value);
  });

  it("Open, another folder picked: it gets its own tab; a focus still somewhere is left there", async () => {
    disk["/a"] = "not-opened";
    const s = await screen();
    const button = pressed();
    vi.mocked(backend.repoOpenDialog).mockResolvedValue({ path: "/b", registered: true, sessionOnly: null });
    await s.openBlocked("/a");
    expect(s.openPath).toHaveBeenCalledWith("/b");
    expect(document.activeElement).toBe(button);
  });

  it("Open that fails says why", async () => {
    disk["/a"] = "not-opened";
    const s = await screen();
    vi.mocked(backend.repoOpenDialog).mockRejectedValue(new Error("no window"));
    await s.openBlocked("/a");
    expect(s.error.value).toBe("no window");
  });

  it("Try again: loads the folder that answers now, and moves the focus the same way", async () => {
    disk["/a"] = "away";
    const s = await screen();
    expect(s.blocked.value).toBe("no-answer");
    const button = pressed();
    disk["/a"] = "admitted";
    const done = s.retryBlocked("/a");
    button.remove();
    await done;
    await settle();
    expect(s.loaded.value).toBe("/a");
    expect(document.activeElement).toBe(s.main.value);
  });
});

describe("going to another tab or worktree", () => {
  it("text open in an editor: asked first, by name; no stays on the tab, with the repository untouched", async () => {
    const s = await screen("/code/a");
    s.work.editors = [null, { editing: true }];
    let answer!: (ok: boolean) => void;
    s.ask.mockImplementation(() => new Promise((r) => (answer = r)));
    s.active.value = "/b";
    await settle();
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect(s.ask.mock.calls[0][0]).toMatchObject({ message: t("project.loseMerge", "a"), danger: true });
    expect([s.loaded.value, s.opening.value]).toEqual(["/code/a", false]);
    answer(false);
    await settle();
    expect([s.active.value, s.loaded.value]).toEqual(["/code/a", "/code/a"]);
    expect(s.ask).toHaveBeenCalledTimes(1);
  });

  it("yes goes there; with nothing to lose nothing is asked", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.ask.mockResolvedValue(true);
    s.active.value = "/b";
    await settle();
    expect(s.loaded.value).toBe("/b");
    s.work.editors = [null, null];
    s.active.value = "/a";
    await settle();
    expect(s.loaded.value).toBe("/a");
    expect(s.ask).toHaveBeenCalledTimes(1);
  });

  it("the work ended while the question waited: it goes there", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.ask.mockImplementation(async (_o, still) => {
      s.work.editors = [null, null];
      return still!();
    });
    s.active.value = "/b";
    await settle();
    expect(s.loaded.value).toBe("/b");
  });

  it("sent elsewhere before the tab moves (merge-back): the question has its object, no stays, yes goes", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.ask.mockImplementation(async (_o, still) => { expect(still!()).toBe(true); return false; });
    await s.openRepo("/b");
    expect(s.ask).toHaveBeenCalledTimes(1);
    expect([s.active.value, s.loaded.value]).toEqual(["/a", "/a"]);
    s.ask.mockImplementation(async (_o, still) => still!());
    await s.openRepo("/b");
    expect(s.loaded.value).toBe("/b");
  });

  it("its tab went away while the question was up: nowhere to stay, it goes there", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.ask.mockImplementation(async () => { s.wayBack.mockReturnValue(null); return false; });
    s.active.value = "/b";
    await settle();
    expect([s.active.value, s.loaded.value]).toEqual(["/b", "/b"]);
  });

  it("its tab is closed, or its worktree removed: already agreed to, and nowhere to stay", async () => {
    const s = await screen();
    s.work.editors = [null, { editing: true }];
    s.wayBack.mockReturnValue(null);
    s.active.value = "/b";
    await settle();
    expect(s.ask).not.toHaveBeenCalled();
    expect(s.loaded.value).toBe("/b");
  });
});

describe("what would be lost, told to whoever asks", () => {
  it("files by name and the merge on screen, everywhere or in some folders", async () => {
    const s = await screen();
    const { unsavedNow } = await import("../../utils/unsavedWork");
    expect(unsavedNow()).toEqual({ files: [], merge: false, prText: false });
    s.work.editors = [null, { editing: true }];
    s.edits["/b"] = ["y.ts"];
    expect(unsavedNow()).toEqual({ files: ["y.ts"], merge: true, prText: false });
    expect(unsavedNow(["/b"])).toEqual({ files: ["y.ts"], merge: false, prText: false });
    expect(unsavedNow(["/a"])).toEqual({ files: [], merge: true, prText: false });
  });

  it("quitting has its own merge: only what is really on screen alone", async () => {
    const s = await screen();
    const { lostOnQuit, unsavedNow } = await import("../../utils/unsavedWork");
    // An editor just opened, one conflict of two written and staged, an old undo stack.
    Object.assign(s.work, { canUndo: true, conflicted: 1, editors: [{ editing: true }, { editing: true }] });
    s.edits["/b"] = ["y.ts"];
    expect(unsavedNow().merge).toBe(true);
    expect(lostOnQuit()).toEqual({ files: ["y.ts"], merge: false, prText: false, drafts: 0 });
    s.work.lost = true;
    expect(lostOnQuit().merge).toBe(true);
    // No repository on screen: nothing of it is lost.
    s.loaded.value = null;
    expect(lostOnQuit().merge).toBe(false);
  });
});

/** App.vue is too large to mount here: that it hands over the real things is read in its text. */
describe("App.vue", () => {
  const app = readFileSync(resolve(__dirname, "../../App.vue"), "utf-8");
  const call = app.match(/useRepoScreen\(\{[\s\S]*?\n\}\);/)?.[0] ?? "";

  it("gives the unsaved work, its error line, its queueing dialog and <main>", () => {
    expect(call).toMatch(/canUndo: canUndo\.value, conflicted: repoStats\.value\.conflicted, editors: \[diffViewerRef\.value, mergeEditorRef\.value\]/);
    expect(call).toMatch(/lost: mergeLost\.value/);
    expect(app).toMatch(/const mergeUnsaved = useMergeUnsaved\(\{[^}]*scope: activeScope, status: repoStatus, unsaved: mergeUnsavedPaths/);
    expect(app).toMatch(/const mergeLost = computed\(\(\) => !!mergeEditorRef\.value\?\.typed \|\| mergeUnsaved\.value\)/);
    expect(call).toMatch(/ask: askConfirmLater,/);
    expect(call).toMatch(/error: repoError,/);
    expect(call).toMatch(/main: mainEl,/);
    expect(call).toMatch(/\bwayBack,/);
    expect(app).toMatch(/<main ref="mainEl" class="main" tabindex="-1">/);
    expect(app).toMatch(/<DiffViewer\b[^>]*\bref="diffViewerRef"/);
    expect(app).toMatch(/<MergeEditor\b[^>]*\bref="mergeEditorRef"/);
  });

  it("shows a repository for the scratch worktree, and says whether it is there", () => {
    expect(app).toMatch(/provide\(SHOW_REPO_KEY, async \(path\) => \{\s*await handleOpenPath\(path\);\s*return repoFolderPath\.value === path;\s*\}\);/);
  });

  it("no tab left after a clone or a fork: says where it is on disk, then why", () => {
    expect(tooManyLine(10, null)).toBe(t("project.tooMany", 10));
    expect(tooManyLine(10, "/code/new")).toBe(`${t("project.clonedNotOpen", "/code/new")} ${t("project.tooMany", 10)}`);
    expect(app).toMatch(/full: \(open\) => \{ repoError\.value = tooManyLine\(open, cloning\); \}/);
  });

  it("reads the stashes of a folder that may be used only", () => {
    expect(app.match(/if \(\w+\.value\) loadStashes\(\);/g)).toEqual(Array(2).fill("if (liveFolder.value) loadStashes();"));
  });

  it("Open on the forge: a remote that cannot be read is said in the error line", () => {
    const open = app.match(/openOnForge: async \(\) => \{[\s\S]*?\n    \},/)![0];
    expect(open).toMatch(/try \{\s*const info = await gitRemoteInfo\([\s\S]*\} catch \(err: any\) \{\s*repoError\.value = err\?\.message \?\? String\(err\);\s*\}/);
  });

  it("both the empty tab and the notice open and try again", () => {
    const uses = app.match(/<RepoNotOpened\b[\s\S]*?\/>/g)!;
    expect(uses).toHaveLength(2);
    for (const use of uses) {
      expect(use).toMatch(/@open="openBlocked\(activeRepoPath\)"/);
      expect(use).toMatch(/@retry="retryBlocked\(activeRepoPath\)"/);
    }
  });
});
