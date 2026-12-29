/**
 * One identity per project: a repository and its worktrees share the choice
 * made in any of them, and the choices kept by path before are taken over.
 * The key itself is checked on real repositories (Rust and parity tests).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { nextTick, ref } from "vue";

const MAIN = "/private/repos/app";
const TASK = "/private/repos/app.worktrees/fix";
/** The repository as it was opened, through a link. */
const LINKED = "/repos/app";
const BARE = "/repos/bare.git";

vi.mock("../../utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../utils/backend")>()),
  repoIdentityKey: vi.fn(async (cwd: string) => {
    if (cwd === BARE) throw new Error("This repository is bare: it has no main worktree.");
    return { key: MAIN, mainRoot: MAIN };
  }),
}));

import { repoIdentityKey } from "../../utils/backend";
import { addIdentity, commitIdentityFor, repoIdentityId, setActiveIdentity, setRepoIdentity, useIdentity } from "../useIdentity";
import { loadSettings, saveSettings } from "../useSettings";

const kept = () => loadSettings().identityOverrideByRepo;
function keep(map: Record<string, string>) {
  saveSettings({ ...loadSettings(), identityOverrideByRepo: map });
}

let work: string;
let home: string;
beforeEach(() => {
  localStorage.clear();
  work = addIdentity({ label: "Work", gitName: "Jo", gitEmail: "jo@work" });
  home = addIdentity({ label: "Home", gitName: "Jo", gitEmail: "jo@home" });
  setActiveIdentity(home);
});

describe("one identity per project", () => {
  it("a task's worktree commits with the identity chosen for its repository", async () => {
    keep({ [MAIN]: work });
    expect((await commitIdentityFor(TASK))?.email).toBe("jo@work");
  });

  it("a choice made in a worktree is the repository's", async () => {
    await setRepoIdentity(TASK, work);
    expect(kept()).toEqual({ [MAIN]: work });
    await setRepoIdentity(LINKED, null);
    expect(kept()).toEqual({});
    expect((await commitIdentityFor(TASK))?.email).toBe("jo@home");
  });

  it("takes over a choice kept under another spelling, once", async () => {
    keep({ [LINKED]: work, "/repos/other": home });
    expect(await repoIdentityId(LINKED)).toBe(work);
    expect(kept()).toEqual({ [MAIN]: work, "/repos/other": home });
    expect(await repoIdentityId(TASK)).toBe(work);
  });

  it("the repository's choice wins over the one of a worktree, which does not come back", async () => {
    keep({ [MAIN]: work, [TASK]: home });
    expect(await repoIdentityId(TASK)).toBe(work);
    await setRepoIdentity(MAIN, null);
    expect(await repoIdentityId(TASK)).toBeNull();
  });

  it("a folder without a main worktree keeps its own path", async () => {
    await setRepoIdentity(`${BARE}`, work);
    expect(kept()).toEqual({ [BARE]: work });
    expect((await commitIdentityFor(BARE))?.email).toBe("jo@work");
  });

  it("the menu follows the project, and a late answer never lands on another one", async () => {
    keep({ [MAIN]: work, "/repos/other": home });
    let answer!: (v: { key: string; mainRoot: string }) => void;
    vi.mocked(repoIdentityKey).mockImplementationOnce(() => new Promise((r) => (answer = r)));
    const cwd = ref(TASK);
    const { repoOverrideId } = useIdentity(() => cwd.value);
    vi.mocked(repoIdentityKey).mockResolvedValueOnce({ key: "/repos/other", mainRoot: "/repos/other" });
    cwd.value = "/repos/other";
    await nextTick();
    await vi.waitFor(() => expect(repoOverrideId.value).toBe(home));
    answer({ key: MAIN, mainRoot: MAIN });
    await new Promise((r) => setTimeout(r));
    expect(repoOverrideId.value).toBe(home);
    cwd.value = TASK;
    await vi.waitFor(() => expect(repoOverrideId.value).toBe(work));
  });
});
