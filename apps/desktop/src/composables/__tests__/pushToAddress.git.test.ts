// @vitest-environment jsdom
/**
 * A branch linked to an address instead of a remote, as `gh pr checkout` of a
 * fork leaves it (`branch.<b>.remote` and `.pushRemote`). Git then reports no
 * upstream, which reads as a branch to publish: neither a push nor a force push
 * may send it to origin, nor contact the address. Real git, no stand-in for the
 * reads that decide.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ref } from "vue";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", LC_ALL: "C",
};
function run(cwd: string, args: string[]) {
  const r = spawnSync("git", args, { cwd, env: ENV, encoding: "utf-8" });
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "", exitCode: r.status ?? 1 };
}
const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

let unreadable = false;
vi.mock("../../utils/backend");
vi.mock("../../utils/networkGuard", () => ({ requireOnline: async () => true }));

import { getGitBranches, getGitLog, getGitStatus, gitExec, gitFetch, gitPush, gitRemoteIsAddress } from "../../utils/backend";
// @ts-expect-error — plain ESM module without types, shared with dev-server.mjs
import { remoteIsAddress } from "../../../dev-remote-address.mjs";
import { fetchPushRemote } from "../useBranchUpdatePrompt";
import { useForcePush } from "../useForcePush";
import { useGitRepo } from "../useGitRepo";
import { t } from "../useI18n";

let root = "";
let me = "";
let origin = "";
let fork = "";
beforeEach(() => {
  unreadable = false;
  vi.mocked(gitExec).mockImplementation(async (cwd, args) =>
    unreadable && args[0] === "remote" ? { stdout: "", stderr: "fatal", exitCode: 128 } : run(cwd, args));
  vi.mocked(gitRemoteIsAddress).mockImplementation(async (cwd, remote) => {
    if (unreadable) throw new Error("fatal");
    return remoteIsAddress(cwd, remote);
  });
  vi.mocked(gitFetch).mockReset().mockImplementation(async (cwd, _p, remote) => {
    const r = run(cwd, ["fetch", "--prune", ...(remote ? [remote] : [])]);
    return { success: r.exitCode === 0, message: r.stderr };
  });
  vi.mocked(gitPush).mockReset().mockImplementation(async (cwd, setUpstream, force) => {
    const r = run(cwd, ["push", ...(force ? ["--force"] : []), ...(setUpstream ? ["--set-upstream", "origin", "HEAD"] : [])]);
    return { success: r.exitCode === 0, message: r.stderr };
  });
  vi.mocked(getGitLog).mockResolvedValue([]);
  vi.mocked(getGitBranches).mockResolvedValue([]);

  root = mkdtempSync(join(tmpdir(), "gitwand-address-"));
  [origin, fork, me] = ["origin.git", "fork.git", "me"].map((name) => join(root, name));
  for (const bare of [origin, fork]) git(root, "init", "-q", "--bare", "-b", "main", bare);
  git(root, "clone", "-q", origin, me);
  git(me, "switch", "-q", "-c", "main");
  writeFileSync(join(me, "f"), "1\n");
  git(me, "add", "f");
  git(me, "commit", "-q", "-m", "base");
  git(me, "push", "-q", "-u", "origin", "main");
  git(me, "switch", "-q", "-c", "patch");
  git(me, "commit", "-q", "--allow-empty", "-m", "work");
  git(me, "config", "branch.patch.merge", "refs/heads/patch");
  // The status of such a branch: no upstream.
  vi.mocked(getGitStatus).mockResolvedValue({
    branch: "patch", remote: null, remoteBranchExists: false, ahead: 0, behind: 0, mainCommitCount: 0,
    pushRemote: null, aheadPush: 0, staged: [], unstaged: [], untracked: [], conflicted: [],
  });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const link = (...keys: string[]) => keys.forEach((key) => git(me, "config", key, fork));
const state = () => [origin, fork, me].map((dir) => git(dir, "for-each-ref")).concat(git(me, "config", "--local", "--list"));

async function forcePush() {
  const couldNotCheck = vi.fn();
  const push = vi.fn(async () => {});
  const fp = useForcePush({
    folderPath: ref(me),
    currentBranch: () => "patch",
    isPushing: ref(false),
    publishing: () => run(me, ["rev-parse", "@{upstream}"]).exitCode !== 0,
    fetch: () => gitFetch(me),
    refresh: async () => {},
    requireOnline: async () => true,
    couldNotCheck,
    push,
  });
  await fp.requestForcePush();
  return { couldNotCheck, push, confirm: fp.forcePushConfirm.value };
}

const LINKS = [
  ["branch.patch.remote", "branch.patch.pushRemote"],
  ["branch.patch.remote"],
  ["branch.patch.pushRemote"],
  ["remote.pushDefault"],
];

describe("a branch linked to an address", () => {
  it.each(LINKS)("%s: a force push stops before any fetch", async (...keys) => {
    link(...keys);
    expect(run(me, ["rev-parse", "@{upstream}"]).exitCode).not.toBe(0);
    const before = state();
    const { couldNotCheck, push, confirm } = await forcePush();
    expect(couldNotCheck).toHaveBeenCalledTimes(1);
    expect([push.mock.calls, vi.mocked(gitFetch).mock.calls, confirm]).toEqual([[], [], null]);
    expect(state()).toEqual(before);
  });

  it.each(LINKS)("%s: a push does not publish it to origin", async (...keys) => {
    link(...keys);
    const before = state();
    const repo = useGitRepo();
    repo.folderPath.value = me;
    repo.status.value = await getGitStatus(me);
    await repo.push();
    expect(repo.error.value).toBe(t("header.pushToAddress"));
    expect(vi.mocked(gitPush)).not.toHaveBeenCalled();
    expect(vi.mocked(gitFetch)).not.toHaveBeenCalled();
    expect(state()).toEqual(before);
    expect(repo.isPushing.value).toBe(false);

    // Linked to origin again, it is published and the message goes.
    for (const key of keys) git(me, "config", "--unset", key);
    await repo.push();
    expect(repo.error.value).toBeNull();
    expect(git(origin, "rev-parse", "patch")).toBe(git(me, "rev-parse", "HEAD"));
  });

  // A global `remote.pushDefault=mine`, for the repositories that have it.
  it.each([["remote.pushDefault"], ["branch.patch.pushRemote"], ["branch.patch.remote"]])(
    "%s: a remote's name this repository does not have is no address: it is published",
    async (key) => {
      git(me, "config", key, "mine");
      const { couldNotCheck, push } = await forcePush();
      expect(couldNotCheck).not.toHaveBeenCalled();
      expect(push).toHaveBeenCalledTimes(1);

      const repo = useGitRepo();
      repo.folderPath.value = me;
      repo.status.value = await getGitStatus(me);
      await repo.push();
      expect(repo.error.value).toBeNull();
      expect(git(origin, "rev-parse", "patch")).toBe(git(me, "rev-parse", "HEAD"));
    },
  );

  it.each([
    ["url.<address>.insteadOf", () => git(me, "config", `url.${fork}.insteadOf`, "mine")],
    ["url.<address>.pushInsteadOf", () => git(me, "config", `url.${fork}.pushInsteadOf`, "mi")],
    ["a folder of that name", () => git(me, "init", "-q", "mine")],
    ["a bare one", () => git(me, "init", "-q", "--bare", "mine.git")],
  ])("the plain name of no remote is an address through %s", async (_, make) => {
    git(me, "config", "remote.pushDefault", "mine");
    make();
    const { couldNotCheck, push } = await forcePush();
    expect(couldNotCheck).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
    const repo = useGitRepo();
    repo.folderPath.value = me;
    repo.status.value = await getGitStatus(me);
    await repo.push();
    expect(repo.error.value).toBe(t("header.pushToAddress"));
    expect(vi.mocked(gitPush)).not.toHaveBeenCalled();
  });

  it.each(["../fork.git", "..", "C:fork", "host:fork.git", "https://example.invalid/fork.git"])(
    "%s is an address",
    async (address) => {
      git(me, "config", "remote.pushDefault", address);
      const { couldNotCheck, push } = await forcePush();
      expect(couldNotCheck).toHaveBeenCalledTimes(1);
      expect(push).not.toHaveBeenCalled();
    },
  );

  it("a force push to a remote this repository does not have is not checked", async () => {
    git(me, "config", "branch.patch.pushRemote", "mine");
    expect(await fetchPushRemote(me)).toBe(false);
    expect(vi.mocked(gitFetch)).not.toHaveBeenCalled();
  });

  it("remotes that cannot be read: not checked, nothing fetched", async () => {
    git(me, "config", "branch.patch.pushRemote", "origin");
    unreadable = true;
    expect(await fetchPushRemote(me)).toBe(false);
    const { couldNotCheck, push } = await forcePush();
    expect(couldNotCheck).toHaveBeenCalledTimes(1);
    expect([push.mock.calls, vi.mocked(gitFetch).mock.calls]).toEqual([[], []]);
  });

  it("a branch never pushed, or stacked on a local one, is not taken for one", async () => {
    for (const remote of [null, "."]) {
      if (remote) git(me, "config", "branch.patch.remote", remote);
      const { couldNotCheck, push } = await forcePush();
      expect(couldNotCheck).not.toHaveBeenCalled();
      expect(push).toHaveBeenCalledTimes(1);
    }
  });
});
