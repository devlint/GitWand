/**
 * Parity: the registry of opened repositories (`repo_registry.rs`) and its
 * dev-server twin (`devRepoRegistry.mjs`).
 *
 * The admission rule is written twice, and a folder the dev-server admits but
 * the app refuses (or the reverse) makes manual QA test another product: each
 * shape of folder is asked to both. The native dialogs have no counterpart in
 * a browser, so the routes that open folders are tested on the Node side only
 * (their Rust rules have unit tests).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";
import { createRepoRegistry, isGitFolderName, linesOf } from "../../devRepoRegistry.mjs";

let box;
const at = (...p) => join(box, ...p);

function git(cwd, ...args) {
  return execFileSync(
    "git",
    ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "protocol.file.allow=always", ...args],
    { cwd, stdio: "pipe", encoding: "utf-8" },
  );
}

function initRepo(dir) {
  mkdirSync(join(dir, "src"), { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "src", "a.txt"), "a\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

/** A folder whose `.git` file names `gitdir`, without that repository's consent. */
function forge(dir, gitdir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, ".git"), `gitdir: ${gitdir}\n`);
  return dir;
}

beforeAll(() => {
  box = realpathSync.native(mkdtempSync(join(tmpdir(), "gitwand-registry-")));
});
afterAll(() => rmSync(box, { recursive: true, force: true }));

describe("a page of another site", () => {
  let dev;
  beforeAll(async () => { dev = await startDevServer(); });
  afterAll(() => dev.stop());

  const FOREIGN = [{ origin: "https://evil.example" }, { "sec-fetch-site": "cross-site" }];

  it("reaches no route, with an effect or not", async () => {
    const repo = initRepo(at("cors"));
    const q = `cwd=${encodeURIComponent(repo)}`;
    for (const headers of FOREIGN) {
      for (const route of [`/api/git-status?${q}`, `/api/conflicted-files?${q}`, `/api/git-log?${q}`, "/api/repo-registry", "/api/no-such-route"]) {
        expect((await dev.fetch(route, { headers })).status, route).toBe(403);
      }
      expect((await post(dev, "/api/repo-registry-forget", { path: repo }, headers)).status).toBe(403);
      expect((await post(dev, "/api/git-discard", { cwd: repo, paths: ["src/a.txt"] }, headers)).status).toBe(403);
    }
  });

  it("the app's own page does, and what is not a browser", async () => {
    for (const headers of [{}, { origin: "http://localhost:1420", "sec-fetch-site": "same-site" }]) {
      expect((await dev.fetch("/api/repo-registry", { headers })).status).toBe(200);
    }
  });
});

async function post(dev, route, body, headers = {}) {
  const res = await dev.fetch(route, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** Commands the probe runs by an arm of their own, not by `command-parity`. */
const OWN_ARM = new Set(["get_conflicted_files", "git_submodule_branches", "task_file_diff"]);

/** Runs `fn` against a dev-server and a probe that opened exactly `repos`. */
async function withOpened(repos, fn, extraEnv = {}) {
  const env = { ...extraEnv, GITWAND_DEV_OPEN_REPOS: repos.join(delimiter) };
  const dev = await startDevServer({ env });
  try {
    await fn(dev, (command, args = {}) => {
      const r = OWN_ARM.has(command)
        ? runProbe(command.replaceAll("_", "-"), args, env)
        : runProbe("command-parity", { command, args }, env);
      if (!r.ok) throw new Error(r.error);
      return r.value;
    });
  } finally {
    await dev.stop();
  }
}

/**
 * The probe's report as the twin gives it. The probe's registry has no file
 * and says so of every admitted folder; the twin never does, a browser session
 * having nothing to save.
 */
const savedOrNot = (reports) =>
  reports.map((r) => {
    expect(r.sessionOnly, r.path).toBe(r.state === "admitted" ? "the registry has no file" : null);
    return { ...r, sessionOnly: null };
  });

/** Both sides give `expected`, a list of `[path, state]`. */
async function expectStates(dev, probe, expected) {
  const want = expected.map(([path, state]) => ({ path, state, sessionOnly: null, coveredBy: null }));
  const paths = expected.map(([path]) => path);
  expect(savedOrNot(probe("repo_admission_check", { paths }))).toEqual(want);
  expect((await post(dev, "/api/repo-admission-check", { paths })).body).toEqual(want);
}

/** The rows of a list, which nothing was set aside for here. */
const rowsOf = ({ repos, setAside }) => {
  expect(setAside).toBe(null);
  return repos;
};
const listOf = async (dev) => rowsOf(await (await dev.fetch("/api/repo-registry")).json());

const withoutDate = (rows) =>
  rows.map(({ addedAt, ...row }) => {
    expect(Number.isInteger(addedAt) && addedAt > 1.7e9).toBe(true);
    return row;
  });

describe("parity: registry of opened repositories", () => {
  it("lists what is stored: a folder that is gone stays, and is not looked at", async () => {
    const a = initRepo(at("list-a"));
    const b = initRepo(at("list-b"));
    await withOpened([a, b], async (dev, probe) => {
      const read = async () => withoutDate(await listOf(dev));
      const stored = [a, b].map((path) => ({ path, kind: "repo", broad: false, via: "dialog" }));
      expect(await read()).toEqual(stored);
      expect(withoutDate(rowsOf(probe("repo_registry_list")))).toEqual(stored);
      // Whether it is there is asked folder by folder: a dead disk must not hold up the list.
      rmSync(b, { recursive: true });
      expect(await read()).toEqual(stored);
      const states = (await post(dev, "/api/repo-admission-check", { paths: [a, b] })).body;
      expect(states.map((r) => r.state)).toEqual(["admitted", "missing"]);
    });
  });

  it("says what would still be opened without one of the folders, and changes nothing", async () => {
    const one = initRepo(at("without/one"));
    const two = initRepo(at("without/two"));
    const wt = at("without/one-wt");
    git(one, "worktree", "add", "-q", wt);
    const nested = initRepo(join(one, "nested"));
    const paths = [one, join(one, "src"), wt, nested, two, at("without/absent")];
    await withOpened([one, nested, two], async (dev, probe) => {
      const ask = async (without) => {
        const node = (await post(dev, "/api/repo-admission-check", { paths, without })).body;
        expect(probe("repo_admission_check", { paths, without })).toEqual(node);
        return node.map((r) => r.state);
      };
      const covers = async (without) =>
        (await post(dev, "/api/repo-admission-check", { paths, without })).body.map((r) => r.coveredBy);
      expect(await covers(nested)).toEqual([one, one, one, one, two, null]);
      expect(await covers(one)).toEqual([null, null, null, nested, two, null]);
      expect(await covers(undefined)).toEqual(Array(6).fill(null));
      expect(await ask(one)).toEqual(["not-opened", "not-opened", "not-opened", "admitted", "admitted", "missing"]);
      expect(await ask(nested)).toEqual([...Array(5).fill("admitted"), "missing"]);
      expect(await ask(at("without/never"))).toEqual([...Array(5).fill("admitted"), "missing"]);
      expect(await listOf(dev)).toHaveLength(3);
    });
  });

  it("the views over several repositories read only the opened ones", async () => {
    const src = initRepo(at("views/src"));
    const [open, closed] = ["open", "closed"].map((name) => {
      const dir = at(`views/${name}`);
      git(box, "clone", "-q", src, dir);
      git(dir, "config", "pull.rebase", "false");
      writeFileSync(join(dir, "src/a.txt"), "changed\n");
      return dir;
    });
    git(src, "commit", "-q", "--allow-empty", "-m", "two");
    const rev = (dir, name) => git(dir, "rev-parse", name).trim();
    const old = rev(closed, "HEAD");
    const fetched = rev(src, "HEAD");
    const refused = `repo-not-opened: ${closed}`;
    const repos = [closed, open].map((path) => ({ path, name: path.slice(-4) }));
    const modified = (r) => r.modified ?? r.unstaged_count ?? r.unstagedCount;
    const views = [
      ["workspace_status_all", old, old],
      ["workspace_wip_all", old, old],
      ["workspace_fetch_all", fetched, old],
      ["workspace_pull_all", fetched, fetched],
    ];
    const run = {
      node: (dev, _probe, command) => post(dev, `/api/${command.replaceAll("_", "-")}`, { repos }).then((r) => r.body),
      rust: async (_dev, probe, command) => probe(command, { repos }),
    };
    await withOpened([open], async (dev, probe) => {
      for (const side of ["node", "rust"]) {
        git(open, "reset", "-q", "--soft", old);
        git(open, "update-ref", "refs/remotes/origin/main", old);
        for (const [command, remote, head] of views) {
          const rows = await run[side](dev, probe, command);
          const label = `${side} ${command}`;
          expect(rows.map((r) => [r.path, r.error, modified(r)]), label).toEqual([[closed, refused, 0], [open, null, 1]]);
          expect(rows[0].branch, label).toBe("");
          expect([rev(open, "origin/main"), rev(open, "HEAD")], label).toEqual([remote, head]);
          expect([rev(closed, "origin/main"), rev(closed, "HEAD")], label).toEqual([old, old]);
        }
      }
      // The forge's: refused ones only, so that no account is read.
      const only = { repos: [repos[0]] };
      for (const [command, body, list] of [
        ["workspace_prs_all", only, "prs"],
        ["workspace_issues_all", { ...only, filter: "assigned" }, "issues"],
        ["gh_my_prs", { repos: [closed], taskRepos: [closed] }, "authored"],
      ]) {
        const node = (await post(dev, `/api/${command.replaceAll("_", "-")}`, body)).body;
        for (const rows of [node, probe(command, body)]) {
          expect(rows.map((r) => [r.repo_path ?? r.repoPath, r.error, r[list]]), command).toEqual([[closed, refused, []]]);
        }
      }
    });
  });

  it("a view over several repositories says which one git could not read or reach", async () => {
    const src = initRepo(at("said/src"));
    const [ok, offline, broken] = ["ok", "offline", "broken"].map((name) => {
      git(box, "clone", "-q", src, at("said", name));
      git(at("said", name), "config", "pull.rebase", "false");
      return at("said", name);
    });
    const empty = at("said/empty");
    git(box, "init", "-q", "-b", "main", empty);
    git(offline, "remote", "set-url", "origin", at("said/nowhere"));
    rmSync(join(broken, ".git/HEAD"));
    // No upstream (a branch of one's own, a detached HEAD): nothing to pull, nothing wrong.
    const [own, detached, ownOffline, gone] = ["own", "detached", "own-offline", "gone"].map((name) => {
      git(box, "clone", "-q", src, at("said", name));
      git(at("said", name), "config", "pull.rebase", "false");
      return at("said", name);
    });
    for (const dir of [own, ownOffline, gone]) git(dir, "checkout", "-q", "--no-track", "-b", "own");
    git(detached, "checkout", "-q", "--detach");
    git(ownOffline, "remote", "set-url", "origin", at("said/nowhere"));
    // An upstream that is no longer there is a failure.
    git(gone, "config", "branch.own.remote", "origin");
    git(gone, "config", "branch.own.merge", "refs/heads/deleted-there");
    const all = [ok, offline, broken, empty, own, detached, ownOffline, gone];
    const repos = all.map((path) => ({ path, name: "r" }));
    const noError = [null, "main"];
    const others = [[null, "own"], [null, "HEAD"], [null, "own"], [null, "own"]];
    const reads = [noError, noError, [/repository/, ""], [null, ""], ...others];
    const unreachable = [/nowhere/, "main"];
    await withOpened(all, async (dev, probe) => {
      for (const [command, want] of [
        ["workspace_status_all", reads],
        ["workspace_wip_all", reads],
        ["workspace_fetch_all", [noError, unreachable, reads[2], reads[3], others[0], others[1], [/nowhere/, "own"], others[3]]],
        ["workspace_pull_all", [noError, unreachable, reads[2], reads[3], others[0], others[1], [/nowhere/, "own"], [/deleted-there/, "own"]]],
      ]) {
        const node = (await post(dev, `/api/${command.replaceAll("_", "-")}`, { repos })).body;
        for (const [side, rows] of [["node", node], ["rust", probe(command, { repos })]]) {
          rows.forEach((row, i) => {
            const label = `${side} ${command} ${all[i]}`;
            const [error, branch] = want[i];
            if (error) expect(row.error, label).toMatch(error);
            else expect(row.error, label).toBeNull();
            expect(row.error ?? "", label).not.toMatch(/Command failed/);
            expect(row.branch, label).toBe(branch);
          });
        }
      }
    });
  });

  it("a HEAD on a commit that is not there is an error of its row; a branch without a commit is not", async () => {
    const lost = initRepo(at("badhead/repo"));
    const unborn = at("badhead/unborn");
    git(box, "init", "-q", "-b", "main", unborn);
    writeFileSync(join(unborn, "new.txt"), "new\n");
    git(unborn, "add", "new.txt");
    writeFileSync(join(lost, ".git/refs/heads/main"), `${"12".repeat(20)}\n`);
    const repos = [lost, unborn].map((path) => ({ path, name: "r" }));
    await withOpened([lost, unborn], async (dev, probe) => {
      for (const command of ["workspace_status_all", "workspace_wip_all"]) {
        const node = (await post(dev, `/api/${command.replaceAll("_", "-")}`, { repos })).body;
        for (const [side, rows] of [["node", node], ["rust", probe(command, { repos })]]) {
          const label = `${side} ${command}`;
          expect(rows[0].error, label).toMatch(/bad object HEAD/);
          expect([rows[0].branch, rows[0].modified ?? rows[0].staged_count ?? rows[0].stagedCount], label).toEqual(["", 0]);
          expect(rows[1].error, label).toBeNull();
          expect(rows[1].modified ?? rows[1].staged_count ?? rows[1].stagedCount, label).toBe(1);
        }
      }
    });
  });

  it("pull without an upstream reads every remote when git would not know which one", async () => {
    const src = initRepo(at("remotes/src"));
    const dir = at("remotes/clone");
    git(box, "clone", "-q", "-o", "one", src, dir);
    git(dir, "remote", "add", "two", src);
    git(dir, "checkout", "-q", "--no-track", "-b", "own");
    const before = git(dir, "rev-parse", "one/main").trim();
    git(src, "commit", "-q", "--allow-empty", "-m", "two");
    const after = git(src, "rev-parse", "HEAD").trim();
    const repos = [{ path: dir, name: "r" }];
    await withOpened([dir], async (dev, probe) => {
      for (const side of ["node", "rust"]) {
        git(dir, "update-ref", "refs/remotes/one/main", before);
        const rows = side === "node" ? (await post(dev, "/api/workspace-pull-all", { repos })).body : probe("workspace_pull_all", { repos });
        expect(rows[0].error, side).toBeNull();
        expect(["one", "two"].map((r) => git(dir, "rev-parse", `${r}/main`).trim()), side).toEqual([after, after]);
      }
    });
  });

  it("a repository opened at a path that is now a link speaks for no worktree elsewhere", () => {
    // Its stored path decides before anything of it is read on disk.
    const repo = initRepo(at("moved/repo"));
    git(repo, "init", "-q", `--separate-git-dir=${at("moved/apart.git")}`);
    git(repo, "config", "core.worktree", repo);
    const wt = at("moved/wt");
    git(repo, "worktree", "add", "-q", "-b", "wt", wt);
    // The entry is opened, then replaced: one process, so the Rust side is a
    // unit test (`an_entry_ruled_out_by_its_path_is_not_read`).
    const registry = createRepoRegistry({ seed: [repo] });
    expect(registry.requireOpened(wt).path).toBe(wt);
    renameSync(repo, at("moved/new"));
    symlinkSync(at("moved/new"), repo);
    git(at("moved/apart.git"), "config", "core.worktree", at("moved/new"));
    expect(() => registry.requireOpened(wt)).toThrow(/^repo-not-opened: /);
  });

  it("forgets the same way", async () => {
    const a = initRepo(at("forget-a"));
    const b = initRepo(at("forget-b"));
    for (const [path, forgotten] of [[a, true], [join(a, "src"), false], ["/gitwand-nope", false]]) {
      await withOpened([a, b], async (dev, probe) => {
        const rust = probe("repo_registry_forget", { path });
        const node = {
          forgotten: (await post(dev, "/api/repo-registry-forget", { path })).body,
          left: await listOf(dev),
        };
        expect(node.forgotten).toBe(forgotten);
        expect(rust.forgotten).toBe(forgotten);
        expect(withoutDate(node.left)).toEqual(withoutDate(rowsOf(rust.left)));
        const { body } = await post(dev, "/api/repo-admission-check", { paths: [a] });
        expect(body[0].state).toBe(forgotten ? "not-opened" : "admitted");
      });
    }
  });

  it("admits a repository, what is in it and its worktrees, and nothing else", async () => {
    const repo = initRepo(at("main"));
    const lib = initRepo(at("lib"));
    git(repo, "submodule", "add", "-q", lib, "sub");
    git(repo, "commit", "-q", "-m", "sub");
    const wt = at("wt");
    git(repo, "worktree", "add", "-q", wt);
    git(wt, "submodule", "update", "-q", "--init");
    const nested = initRepo(join(wt, "nested"));
    const rel = at("rel");
    git(repo, "worktree", "add", "-q", rel);
    writeFileSync(join(rel, ".git"), "gitdir: ../main/.git/worktrees/rel\n");
    writeFileSync(join(repo, ".git/worktrees/rel/gitdir"), "../../../../rel/.git\n");

    const other = initRepo(at("other"));
    const otherWt = at("other-wt");
    git(other, "worktree", "add", "-q", otherWt);
    const sibling = initRepo(at("main-2"));

    const forgedMain = forge(at("forged-main"), join(repo, ".git"));
    const forgedWt = forge(at("forged-wt"), join(repo, ".git/worktrees/wt"));
    mkdirSync(join(forgedWt, "below"));
    // Links that agree with each other, but not with the repository.
    const forgedAdmin = forge(at("forged-admin"), "admin");
    mkdirSync(join(forgedAdmin, "admin"));
    writeFileSync(join(forgedAdmin, "admin/gitdir"), "../.git\n");
    writeFileSync(join(forgedAdmin, "admin/commondir"), join(repo, ".git"));
    const broken = at("broken");
    git(repo, "worktree", "add", "-q", broken);
    rmSync(join(repo, ".git/worktrees/broken/gitdir"));
    const noLink = at("no-link");
    mkdirSync(noLink);
    writeFileSync(join(noLink, ".git"), "not a link");
    const plain = at("plain");
    mkdirSync(plain);
    const lost = initRepo(at("lost"));
    rmSync(join(lost, ".git"), { recursive: true });

    const links = [];
    if (process.platform !== "win32") {
      symlinkSync(repo, at("alias"));
      symlinkSync(other, join(repo, "way-out"));
      links.push([at("alias", "src"), "admitted"], [join(repo, "way-out"), "not-opened"]);
    }

    await withOpened([repo], (dev, probe) =>
      expectStates(dev, probe, [
        [repo, "admitted"],
        [join(repo, "src"), "admitted"],
        [join(repo, "sub"), "admitted"],
        [wt, "admitted"],
        [join(wt, "src"), "admitted"],
        [join(wt, "sub"), "admitted"],
        [nested, "admitted"],
        [rel, "admitted"],
        [other, "not-opened"],
        [otherWt, "not-opened"],
        [sibling, "not-opened"],
        [forgedMain, "not-opened"],
        [forgedWt, "not-opened"],
        [join(forgedWt, "below"), "not-opened"],
        [forgedAdmin, "not-opened"],
        [broken, "not-opened"],
        [noLink, "not-opened"],
        [plain, "not-a-repository"],
        [lost, "not-a-repository"],
        [join(lost, "src"), "not-a-repository"],
        [box, "not-a-repository"],
        [at("absent"), "missing"],
        [join(repo, "absent"), "missing"],
        ["main", "missing"],
        ["", "missing"],
        ...links,
      ]));
  });

  it("a bare repository is its own root", async () => {
    const repo = initRepo(at("for-bare"));
    const bare = at("bare.git");
    git(box, "clone", "-q", "--bare", repo, bare);
    const wt = at("bare-wt");
    git(bare, "worktree", "add", "-q", wt, "main");
    await withOpened([bare], (dev, probe) =>
      expectStates(dev, probe, [[bare, "admitted"], [join(bare, "refs"), "admitted"], [wt, "admitted"]]));
  });

  // The home directory comes from $HOME on Unix only.
  it.skipIf(process.platform === "win32")("a home-level repository speaks only for its own checkout", async () => {
    const home = initRepo(at("home"));
    const project = initRepo(join(home, "projects/x"));
    const wt = at("home-wt");
    git(home, "worktree", "add", "-q", wt);
    const inWt = initRepo(join(wt, "nested"));
    const states = [
      [home, "admitted"],
      [join(home, "src"), "admitted"],
      [join(home, "projects"), "admitted"],
      [project, "not-opened"],
      [join(project, "src"), "not-opened"],
      [wt, "admitted"],
      [join(wt, "src"), "admitted"],
      [inWt, "not-opened"],
    ];
    await withOpened([home], async (dev, probe) => {
      await expectStates(dev, probe, states);
      expect(rowsOf(probe("repo_registry_list"))[0].broad).toBe(true);
      expect((await listOf(dev))[0].broad).toBe(true);
    }, { HOME: home });
    // Opened by name, the nested one answers for itself.
    await withOpened([home, project], (dev, probe) =>
      expectStates(dev, probe, [[join(project, "src"), "admitted"]]), { HOME: home });
  });

  it.skipIf(process.platform === "win32")("a linked worktree on the home directory is home-level", async () => {
    const dot = initRepo(at("dot"));
    const home = at("wt-home");
    git(dot, "worktree", "add", "-q", home);
    mkdirSync(join(home, "notes"));
    const unrelated = initRepo(join(home, "Projects/x"));
    await withOpened([dot], (dev, probe) =>
      expectStates(dev, probe, [
        [dot, "admitted"],
        [home, "admitted"],
        [join(home, "notes"), "admitted"],
        [unrelated, "not-opened"],
        [join(unrelated, "src"), "not-opened"],
      ]), { HOME: home });
    // Elsewhere, what is below a worktree is as open as the worktree.
    await withOpened([dot], (dev, probe) =>
      expectStates(dev, probe, [[unrelated, "admitted"]]));
  });

  // The volume that holds the user's files shows them a second time.
  it.skipIf(process.platform !== "darwin")("the home directory under another name is home-level", async () => {
    const home = initRepo(at("firm-home"));
    const alias = join("/System/Volumes/Data", home);
    await withOpened([alias], async (dev, probe) => {
      const node = await listOf(dev);
      expect(withoutDate(node)).toEqual(withoutDate(rowsOf(probe("repo_registry_list"))));
      expect(node[0].broad).toBe(true);
    }, { HOME: home });
  });

  it.skipIf(process.platform === "win32")("tracked files cannot stand for a git folder", async () => {
    const repo = initRepo(at("layout"));
    const victim = at("victim");
    mkdirSync(victim);
    const fake = join(repo, "fake");
    for (const dir of [repo, fake]) {
      for (const sub of ["objects", "refs"]) {
        mkdirSync(join(dir, sub), { recursive: true });
        writeFileSync(join(dir, sub, "keep"), "");
      }
      writeFileSync(join(dir, "HEAD"), "ref: refs/heads/main\n");
    }
    const admin = join(repo, "worktrees/evil");
    mkdirSync(admin, { recursive: true });
    writeFileSync(join(admin, "index"), "");
    writeFileSync(join(admin, "HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(admin, "commondir"), "../..\n");
    writeFileSync(join(admin, "gitdir"), `${join(victim, ".git")}\n`);
    symlinkSync("../worktrees", join(fake, "worktrees"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "layout");
    git(fake, "worktree", "repair");
    expect(existsSync(join(victim, ".git")), "the attack is not set up").toBe(true);

    // A bare root with a `.git` of its own is not one any more.
    const bare = at("stray.git");
    git(box, "clone", "-q", "--bare", repo, bare);
    const bareWt = at("stray-wt");
    git(bare, "worktree", "add", "-q", bareWt, "main");
    symlinkSync("nowhere", join(bare, ".git"));

    // Reading a FIFO in place of the link file would never return.
    const fifo = at("fifo");
    mkdirSync(fifo);
    execFileSync("mkfifo", [join(fifo, ".git")]);

    await withOpened([repo, bare], (dev, probe) =>
      expectStates(dev, probe, [
        [repo, "admitted"],
        [join(repo, "refs"), "admitted"],
        [fake, "admitted"],
        [victim, "not-opened"],
        [bareWt, "not-opened"],
        [fifo, "not-opened"],
      ]));
    expect(createRepoRegistry().open("repo", repo).registered).toBe(true);
    expect(createRepoRegistry().open("repo", victim).registered).toBe(false);
  });

  it("nothing is open without a seed, and the harness opens the temporary folder", async () => {
    const repo = initRepo(at("seedless"));
    await withOpened([], (dev, probe) => expectStates(dev, probe, [[repo, "not-opened"]]));
    const dev = await startDevServer();
    try {
      const paths = [repo];
      const { body } = await post(dev, "/api/repo-admission-check", { paths });
      expect(body[0].state).toBe("admitted");
      const rust = runProbe("command-parity", { command: "repo_admission_check", args: { paths } });
      expect(savedOrNot(rust.value)).toEqual(body);
    } finally {
      await dev.stop();
    }
  });
});

describe("dev-server: opening folders", () => {
  it("a page opens a repository through the picker's route", async () => {
    const repo = initRepo(at("open"));
    const wt = at("open-wt");
    git(repo, "worktree", "add", "-q", wt);
    const plain = at("open-plain");
    mkdirSync(plain);
    await withOpened([], async (dev) => {
      const open = (path, purpose = "repo") => post(dev, "/api/repo-open", { purpose, path });
      expect((await open(repo, "scope")).body).toEqual({ path: repo, registered: false, sessionOnly: null });
      expect((await open(plain)).body.registered).toBe(false);
      expect((await open(wt)).body).toEqual({ path: wt, registered: true, sessionOnly: null });
      const rows = await listOf(dev);
      expect(rows.map((r) => [r.path, r.via])).toEqual([[repo, "dialog"]]);
      expect((await open(at("absent"))).status).toBe(400);
      expect((await open(repo, "parent")).status).toBe(400);
    });
  });

  it("refuses a foreign page on every route, and changes nothing", async () => {
    const repo = initRepo(at("origin"));
    await withOpened([repo], async (dev) => {
      const evil = { Origin: "https://evil.example" };
      for (const [route, body] of [
        ["/api/repo-open", { purpose: "repo", path: repo }],
        ["/api/repo-pick-parent", { path: box }],
        ["/api/repo-admit-listed", { reason: "migration", paths: [] }],
        ["/api/repo-admission-check", { paths: [repo] }],
        ["/api/repo-registry-forget", { path: repo }],
      ]) {
        expect((await post(dev, route, body, evil)).status, route).toBe(403);
      }
      expect((await dev.fetch("/api/repo-registry", { headers: evil })).status).toBe(403);
      const rows = await listOf(dev);
      expect(rows).toHaveLength(1);

      // A clone or a fork is refused before anything about it is read.
      expect((await post(dev, "/api/repo-pick-parent", { path: box })).status).toBe(200);
      for (const [route, body] of [
        ["/api/git-clone", { url: repo, dest: at("evil-clone") }],
        ["/api/gh-fork", { url: "-x", parentDir: box }],
      ]) {
        expect((await post(dev, route, body, evil)).status, route).toBe(403);
      }
      expect(existsSync(at("evil-clone"))).toBe(false);
    });
  });

  it("clones only into a picked parent, and opens the clone", async () => {
    const source = initRepo(at("source"));
    const parent = at("parent");
    mkdirSync(parent);
    await withOpened([], async (dev) => {
      const clone = (url, dest) => post(dev, "/api/git-clone", { url, dest });
      const refused = await clone(source, join(parent, "new"));
      expect(refused.status).toBe(400);
      expect(refused.body.error).toBe(
        `choose the destination folder again: ${parent} was not picked in this session`,
      );
      const stream = await dev.fetch(
        `/api/git-clone-stream?${new URLSearchParams({ url: source, dest: join(parent, "new") })}`,
      );
      // The stream's client reads messages only: the refusal is one of them.
      expect(await stream.text()).toContain("was not picked in this session");
      const fork = await post(dev, "/api/gh-fork", { url: source, parentDir: parent });
      expect([fork.status, fork.body.error]).toEqual([400, refused.body.error]);

      expect((await post(dev, "/api/repo-pick-parent", { path: parent })).body).toBe(parent);
      // As `.git`, the clone would be the repository of every folder beside it.
      for (const name of [".git", ".GIT", ".git. .", "GIT~1", ".git:x"]) {
        const dest = join(parent, name);
        const error = `This folder name is reserved by Git: ${dest}`;
        expect(await clone(source, dest)).toEqual({ status: 400, body: { error } });
        const url = `https://example.invalid/o/${name}`;
        // `:` ends the host part of an address, `.git` its last segment.
        if (name !== ".git" && !name.includes(":")) {
          expect(await post(dev, "/api/gh-fork", { url, parentDir: parent })).toEqual({ status: 400, body: { error } });
        }
        const refusedStream = await dev.fetch(`/api/git-clone-stream?${new URLSearchParams({ url: source, dest })}`);
        expect(await refusedStream.text()).toContain("reserved by Git");
        expect(existsSync(dest)).toBe(false);
      }
      expect((await clone(at("absent"), join(parent, "failed"))).status).toBe(500);
      expect((await clone(source, join(parent, "new"))).body).toEqual({ dest: join(parent, "new") });
      const streamed = await dev.fetch(
        `/api/git-clone-stream?${new URLSearchParams({ url: source, dest: join(parent, "streamed") })}`,
      );
      expect(await streamed.text()).toContain('"done"');
      const rows = await listOf(dev);
      expect(rows.map((r) => [r.path, r.via])).toEqual([
        [join(parent, "new"), "clone"],
        [join(parent, "streamed"), "clone"],
      ]);
    });
  });
});

/** What the probe refuses with; fails when the command answers. */
function refusal(probe, command, args) {
  let value;
  try { value = probe(command, args); } catch (e) { return e.message; }
  throw new Error(`${command} answered ${JSON.stringify(value)}`);
}

/**
 * Each `[command, args, get?]` gives `error` on both sides: a 400 of the route
 * named after the command. `get` sends the arguments in the query.
 */
async function expectRefused(dev, probe, calls, error) {
  for (const [command, args, get, named] of calls) {
    const route = named ?? `/api/${command.replaceAll("_", "-")}`;
    const node = get
      ? await dev.fetch(`${route}?${new URLSearchParams(args)}`).then(async (r) => ({ status: r.status, body: await r.json() }))
      : await post(dev, route, args);
    expect(node, command).toEqual({ status: 400, body: { error } });
    expect(refusal(probe, command, args), command).toBe(error);
  }
}

/** The names under `dir`, the git folder's own files included. */
const tree = (dir) => readdirSync(dir, { recursive: true }).map(String).sort();

describe("parity: raw file commands", () => {
  it("refuse a repository that is not opened, and write nothing", async () => {
    const opened = initRepo(at("files-opened"));
    const repo = initRepo(at("files-closed"));
    const before = tree(repo);
    await withOpened([opened], (dev, probe) =>
      expectRefused(dev, probe, [
        ["read_file", { cwd: repo, path: "src/a.txt" }],
        ["write_file", { cwd: repo, path: "src/new.txt", content: "x" }],
        ["write_file", { cwd: repo, path: "src/a.txt", content: "x" }],
        ["read_file_at_revision", { cwd: repo, rev: "", path: "src/a.txt" }],
        ["read_file_at_revision", { cwd: repo, rev: "HEAD", path: "src/a.txt" }],
        ["list_repo_dir", { cwd: repo, dir: "", includeIgnored: false }],
        ["folder_diff", { cwd: repo, refA: "", refB: "" }],
        ["write_gitwandrc", { cwd: repo, content: "{}" }],
        // A file that is not there: a wrong answer must open no window.
        ["reveal_in_file_manager", { cwd: repo, path: "src/absent" }],
        ["workspace_read", { path: repo }, true],
        ["workspace_write", { path: repo, workspace: { name: "w", repos: [] } }],
      ], `repo-not-opened: ${repo}`));
    expect(tree(repo)).toEqual(before);
    expect(readFileSync(join(repo, "src/a.txt"), "utf-8")).toBe("a\n");
  });

  it("answer in a repository that is opened", async () => {
    const repo = initRepo(at("files-ok"));
    await withOpened([repo], async (dev, probe) => {
      const read = { cwd: repo, path: "src/a.txt" };
      expect((await post(dev, "/api/read-file", read)).body.content).toBe("a\n");
      expect(probe("read_file", read)).toBe("a\n");
      const at_ = { cwd: join(repo, "src"), rev: "HEAD", path: "src/a.txt" };
      const node = (await post(dev, "/api/read-file-at-revision", at_)).body;
      expect([node.absent, node.bytesBase64]).toEqual([false, "YQo="]);
      expect(probe("read_file_at_revision", at_)).toMatchObject({ absent: false, bytes_base64: "YQo=" });
      const workspace = { name: "w", repos: [{ path: repo, name: "r" }] };
      expect((await post(dev, "/api/workspace-write", { path: repo, workspace })).status).toBe(200);
      expect(probe("workspace_read", { path: repo })).toEqual(workspace);
      probe("workspace_write", { path: repo, workspace: { ...workspace, name: "v" } });
      const back = await dev.fetch(`/api/workspace-read?${new URLSearchParams({ path: repo })}`);
      expect((await back.json()).name).toBe("v");
    });
  });

  it("never reach git's own files", async () => {
    const repo = initRepo(at("files-git"));
    const config = readFileSync(join(repo, ".git/config"), "utf-8");
    await withOpened([repo], (dev, probe) =>
      expectRefused(dev, probe, [
        ["read_file", { cwd: repo, path: ".git/config" }],
        ["write_file", { cwd: repo, path: ".git/config", content: "x" }],
        ["read_file_at_revision", { cwd: repo, rev: "", path: ".git/config" }],
      ], "inside the git folder: .git/config").then(() =>
        expectRefused(dev, probe, [
          ["reveal_in_file_manager", { cwd: repo, path: ".git/absent" }],
        ], "inside the git folder: .git/absent")));
    expect(readFileSync(join(repo, ".git/config"), "utf-8")).toBe(config);
  });

  it("reach only the tracked files of a home-level repository", async () => {
    const home = initRepo(at("files-home"));
    writeFileSync(join(home, "secret"), "s");
    mkdirSync(join(home, "src/gone"));
    writeFileSync(join(home, "src/gone/b.txt"), "b");
    git(home, "add", "-A", "src");
    git(home, "commit", "-q", "-m", "b");
    rmSync(join(home, "src/gone"), { recursive: true });
    await withOpened([home], async (dev, probe) => {
      const read = (path) => ({ cwd: home, path });
      expect((await post(dev, "/api/read-file", read("src/a.txt"))).body.content).toBe("a\n");
      expect(probe("read_file", read("src/a.txt"))).toBe("a\n");
      for (const path of ["secret", "new", "src", "src/gone", "src/*.txt"]) {
        await expectRefused(dev, probe, [
          ["read_file", read(path)],
          ["write_file", { ...read(path), content: "x" }],
          ["read_file_at_revision", { ...read(path), rev: "" }],
        ], `not tracked by git in this home-level repository: ${path}`);
      }
      await expectRefused(dev, probe, [["write_gitwandrc", { cwd: home, content: "{}" }]],
        "not tracked by git in this home-level repository: .gitwandrc");
      // A deleted tracked file may be restored.
      mkdirSync(join(home, "src/gone"));
      expect((await post(dev, "/api/write-file", { ...read("src/gone/b.txt"), content: "b" })).status).toBe(200);
    }, { HOME: home, USERPROFILE: home });
    expect(existsSync(join(home, "new"))).toBe(false);
  });

  it("writes a .gitwandrc in the repository only", async () => {
    const repo = initRepo(at("files-rc"));
    await withOpened([repo], async (dev, probe) => {
      const rc = { cwd: repo, content: '{"a":1}' };
      expect((await post(dev, "/api/write-gitwandrc", rc)).status).toBe(200);
      expect(readFileSync(join(repo, ".gitwandrc"), "utf-8")).toBe(rc.content);
      probe("write_gitwandrc", { ...rc, content: '{"a":2}' });
      expect(readFileSync(join(repo, ".gitwandrc"), "utf-8")).toBe('{"a":2}');
      if (process.platform === "win32") return;
      rmSync(join(repo, ".gitwandrc"));
      symlinkSync(at("files-rc-elsewhere"), join(repo, ".gitwandrc"));
      await expectRefused(dev, probe, [["write_gitwandrc", rc]],
        "refusing to write through a symlink that does not resolve: .gitwandrc");
      expect(existsSync(at("files-rc-elsewhere"))).toBe(false);
    });
  });
});

describe("parity: the .gitwandrc of a repository", () => {
  /** What both sides answer: `{ text }`, or `{ error }` up to the system's own words. */
  async function readRc(dev, probe, cwd) {
    const res = await dev.fetch("/api/read-gitwandrc", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    const cut = (error) => ({ error: error.replace(/^(Failed to read \S+:).*/s, "$1") });
    const node = res.ok ? { text: await res.text() } : cut((await res.json()).error);
    let rust;
    try { rust = { text: probe("read_gitwandrc", { cwd }) }; } catch (e) { rust = cut(e.message); }
    expect(node).toEqual(rust);
    return rust;
  }

  it("is empty when there is none, and read where it is", async () => {
    const repo = initRepo(at("rc-places"));
    await withOpened([repo], async (dev, probe) => {
      expect(await readRc(dev, probe, repo)).toEqual({ text: "" });
      writeFileSync(join(repo, "package.json"), '{"name":"x"}');
      expect(await readRc(dev, probe, repo)).toEqual({ text: "" });
      writeFileSync(join(repo, "package.json"), '{"gitwand":{"a":1}}');
      expect(await readRc(dev, probe, repo)).toEqual({ text: '{"a":1}' });
      writeFileSync(join(repo, ".gitwandrc.json"), '{"b":1}');
      expect(await readRc(dev, probe, repo)).toEqual({ text: '{"b":1}' });
      writeFileSync(join(repo, ".gitwandrc"), '{"c":1}');
      expect(await readRc(dev, probe, repo)).toEqual({ text: '{"c":1}' });
    });
  });

  it.each([".gitwandrc", ".gitwandrc.json", "package.json"])("a %s that is there but cannot be read is an error", async (name) => {
    const repo = initRepo(at(`rc-unread-${name}`));
    // Read after it, so a failure taken for an absence shows.
    if (name === ".gitwandrc") writeFileSync(join(repo, ".gitwandrc.json"), '{"b":1}');
    const failed = { error: `Failed to read ${name}:` };
    await withOpened([repo], async (dev, probe) => {
      writeFileSync(join(repo, name), Buffer.from([0x7b, 0xff, 0x7d]));
      expect(await readRc(dev, probe, repo), "not UTF-8").toEqual(failed);
      rmSync(join(repo, name));
      mkdirSync(join(repo, name));
      expect(await readRc(dev, probe, repo), "a folder").toEqual(failed);
      if (process.platform === "win32") return;
      rmSync(join(repo, name), { recursive: true });
      symlinkSync("nowhere", join(repo, name));
      expect(await readRc(dev, probe, repo), "a link that leads nowhere").toEqual(failed);
    });
  });
});

describe("parity: the reads of an opened repository", () => {
  const getJson = async (dev, route, args) => {
    const res = await dev.fetch(`${route}?${new URLSearchParams(args)}`);
    const body = await res.json();
    expect(res.status, JSON.stringify(body)).toBe(200);
    return body;
  };
  const put = (repo, files) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(repo, name, ".."), { recursive: true });
      writeFileSync(join(repo, name), text);
    }
  };
  const asHome = (home) => ({ HOME: home, USERPROFILE: home });
  const untracked = (name) => `not tracked by git in this home-level repository: ${name}`;

  it("show the diff of tracked files only in a home-level repository", async () => {
    const home = initRepo(at("reads-home-diff"));
    put(home, { "gone.txt": "g\n" });
    git(home, "add", "gone.txt");
    git(home, "commit", "-q", "-m", "gone");
    const base = git(home, "rev-parse", "HEAD").trim();
    put(home, { "src/a.txt": "b\n" });
    git(home, "commit", "-q", "-am", "b");
    const tip = git(home, "rev-parse", "HEAD").trim();
    put(home, { secret: "s\n" });
    git(home, "rm", "-q", "gone.txt");
    await withOpened([home], async (dev, probe) => {
      // The two backends name the revisions differently.
      const diff = (path) => ({ cwd: home, path, from: base, to: tip, fromHash: base, toHash: tip });
      const task = (path) => ({ cwd: home, path, mergeBase: base });
      await expectRefused(dev, probe, [["task_file_diff", task("secret"), true]], untracked("secret"));
      // Reads commits only, and none has it.
      await expectRefused(dev, probe, [["git_file_diff", diff("secret"), true]], "secret not found at either commit");
      await expectRefused(dev, probe, [["git_file_diff", diff(".git/config"), true]], "inside the git folder: .git/config");
      for (const [command, args] of [
        ["git_file_diff", diff("src/a.txt")],
        ["task_file_diff", task("src/a.txt")],
        // Deleted by the task: its blob is git's.
        ["task_file_diff", task("gone.txt")],
      ]) {
        const node = await getJson(dev, `/api/${command.replaceAll("_", "-")}`, args);
        expect(node.hunks, `${command} ${args.path}`).toHaveLength(1);
        expect(probe(command, args).hunks.map((h) => h.header)).toEqual(node.hunks.map((h) => h.header));
      }
    }, asHome(home));
  });

  it("show the diff of a file gone from the index of a home-level repository, never what is there since", async () => {
    const home = initRepo(at("reads-home-gone"));
    put(home, { "gone.txt": "first\n", "again.txt": "first\n" });
    git(home, "add", "-A");
    git(home, "commit", "-q", "-m", "first");
    const base = git(home, "rev-parse", "HEAD").trim();
    put(home, { "gone.txt": "second\n", "again.txt": "second\n" });
    git(home, "commit", "-q", "-am", "second");
    const tip = git(home, "rev-parse", "HEAD").trim();
    git(home, "rm", "-q", "gone.txt", "again.txt");
    put(home, { "again.txt": "private\n" });
    await withOpened([home], async (dev, probe) => {
      const both = async (command, args) => {
        const node = await getJson(dev, `/api/${command.replaceAll("_", "-")}`, args);
        const rust = probe(command, args);
        const lines = ({ hunks }) => hunks.flatMap((h) => h.lines.map((l) => `${l.type} ${l.content}`));
        expect(lines(rust), `${command} ${args.path}`).toEqual(lines(node));
        return lines(node);
      };
      for (const path of ["gone.txt", "again.txt"]) {
        const args = { cwd: home, path, from: base, to: tip, fromHash: base, toHash: tip };
        expect(await both("git_file_diff", args)).toEqual(["delete first", "add second"]);
        expect(await both("git_diff", { cwd: home, path, staged: true })).toEqual(["delete second"]);
      }
      expect(await both("git_diff", { cwd: home, path: "gone.txt", staged: false })).toEqual([]);
      await expectRefused(dev, probe, [["git_diff", { cwd: home, path: "again.txt", staged: false }, true]], untracked("again.txt"));
      await expectRefused(dev, probe, [["task_file_diff", { cwd: home, path: "again.txt", mergeBase: base }, true]], untracked("again.txt"));
    }, asHome(home));
  });

  it.each([
    ["npm", { "package.json": '{"workspaces":["packages/*"]}', "packages/one/package.json": '{"name":"one"}' },
      { "packages/two/package.json": '{"name":"two"}', "yarn.lock": "", "nx.json": "{}", "go.work": "use ./src\n", "pnpm-workspace.yaml": "packages:\n  - 'src/*'\n" }],
    ["pnpm", { "pnpm-workspace.yaml": "packages:\n  - 'packages/*'\n", "packages/one/package.json": '{"name":"one"}' },
      { "packages/two/package.json": '{"name":"two"}' }],
    ["cargo", { "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n', "crates/one/Cargo.toml": '[package]\nname = "one"\n' },
      { "crates/two/Cargo.toml": '[package]\nname = "two"\n' }],
    ["nx", { "nx.json": "{}", "apps/one/project.json": '{"name":"one"}' },
      { "apps/two/project.json": '{"name":"two"}', "apps/one/package.json": '{"name":"one","version":"9.9.9"}' }],
    ["turbo", { "turbo.json": "{}", "package.json": '{"workspaces":["packages/*"]}', "packages/one/package.json": '{"name":"one"}' },
      { "packages/two/package.json": '{"name":"two"}' }],
  ])("find the %s packages git tracks in a home-level repository, all of them in another", async (manager, tracked, others) => {
    const detect = async (repo, env) => {
      let found;
      await withOpened([repo], async (dev, probe) => {
        found = await getJson(dev, "/api/detect-monorepo", { cwd: repo });
        expect(probe("detect_monorepo", { cwd: repo })).toEqual(found);
      }, env);
      return { manager: found.manager, packages: found.packages.map((p) => `${p.name}@${p.version}`) };
    };
    const home = initRepo(at(`reads-home-${manager}`));
    put(home, tracked);
    git(home, "add", "-A");
    git(home, "commit", "-q", "-m", manager);
    put(home, others);
    expect(await detect(home, asHome(home))).toEqual({ manager, packages: ["one@"] });
    // The same folder, not at the home level.
    if (manager !== "npm") {
      const all = await detect(home, {});
      expect(all.packages).toEqual([manager === "nx" ? "one@9.9.9" : "one@", "two@"]);
    }
  });

  it("read the .gitwandrc git tracks in a home-level repository", async () => {
    const home = initRepo(at("reads-home-rc"));
    put(home, { "package.json": '{"gitwand":{"a":1}}' });
    await withOpened([home], async (dev, probe) => {
      const read = async () => {
        const res = await dev.fetch("/api/read-gitwandrc", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cwd: home }),
        });
        const node = await res.text();
        expect(res.status, node).toBe(200);
        expect(probe("read_gitwandrc", { cwd: home })).toBe(node);
        return node;
      };
      // Many homes have one, which says nothing about GitWand.
      expect(await read()).toBe("");
      git(home, "add", "package.json");
      expect(await read()).toBe('{"a":1}');
      for (const name of [".gitwandrc.json", ".gitwandrc"]) {
        put(home, { [name]: '{"b":1}' });
        await expectRefused(dev, probe, [["read_gitwandrc", { cwd: home }]], untracked(name));
        git(home, "add", name);
        expect(await read()).toBe('{"b":1}');
      }
    }, asHome(home));
  });

  it("start git only for the package files that exist in a home-level repository", async () => {
    const home = initRepo(at("reads-home-cost"));
    put(home, { "package.json": '{"workspaces":["packages/*"]}', "packages/one/package.json": '{"name":"one"}' });
    git(home, "add", "-A");
    git(home, "commit", "-q", "-m", "one");
    for (let i = 0; i < 12; i++) put(home, { [`packages/empty${i}/notes.txt`]: "" });
    put(home, { "packages/private/package.json": '{"name":"private"}' });
    const trace = at("reads-home-cost.trace");
    await withOpened([home], async (dev, probe) => {
      for (const detect of [
        () => getJson(dev, "/api/detect-monorepo", { cwd: home }),
        () => probe("detect_monorepo", { cwd: home }),
      ]) {
        rmSync(trace, { force: true });
        expect((await detect()).packages.map((p) => p.name)).toEqual(["one"]);
        // The root's package.json (twice in the dev-server), that of `one` and
        // that of `private`; none for the twelve others.
        expect(readFileSync(trace, "utf-8").split("\n").filter((l) => l.includes("ls-files")).length).toBeLessThanOrEqual(4);
      }
    }, { ...asHome(home), GIT_TRACE: trace });
  });

  describe("the worktree part of the .gitwandrc", () => {
    const hooks = { setup: "echo setup", teardown: "echo teardown", url: "http://localhost:1" };
    const none = { hooks: { setup: null, teardown: null, url: null }, hash: null, trusted: true };
    const status = async (dev, probe, cwd) => {
      const { status, body } = await post(dev, "/api/worktree-hooks-trust", { cwd });
      expect(status, JSON.stringify(body)).toBe(200);
      expect(probe("worktree_hooks_trust", { cwd })).toEqual(body);
      return body;
    };
    /** A new worktree on each side, in `dir`. */
    const create = async (dev, probe, cwd, dir) => {
      const node = await post(dev, "/api/worktree-create", { cwd, name: "one", kind: "task" });
      expect([node.status, node.body.path]).toEqual([200, join(dir, "one")]);
      expect(probe("worktree_create", { cwd, name: "two", kind: "task" }).path).toBe(join(dir, "two"));
    };

    it.each([".gitwandrc", ".gitwandrc.json", "package.json"])("counts in a home-level repository only when git tracks %s", async (name) => {
      const home = initRepo(at(`hooks-home-${name}/me`));
      const worktree = { ...hooks, dir: "../elsewhere" };
      put(home, { [name]: JSON.stringify(name === "package.json" ? { gitwand: { worktree } } : { worktree }) });
      await withOpened([home], async (dev, probe) => {
        expect(await status(dev, probe, home)).toMatchObject(none);
        await create(dev, probe, home, `${home}.worktrees`);
        // Asked from a linked worktree, it is still the main one's.
        expect(await status(dev, probe, join(`${home}.worktrees`, "one"))).toMatchObject(none);
        git(home, "add", name);
        expect(await status(dev, probe, home)).toMatchObject({ hooks, trusted: false });
      }, asHome(home));
    });

    it.skipIf(process.platform === "win32")("does not count through a link out of the repository", async () => {
      const repo = initRepo(at("hooks-link"));
      put(at("hooks-link-out"), { rc: JSON.stringify({ worktree: { ...hooks, dir: "../elsewhere" } }) });
      symlinkSync(at("hooks-link-out/rc"), join(repo, ".gitwandrc"));
      await withOpened([repo], async (dev, probe) => {
        expect(await status(dev, probe, repo)).toMatchObject(none);
        await create(dev, probe, repo, `${repo}.worktrees`);
        // A link inside it does.
        rmSync(join(repo, ".gitwandrc"));
        put(repo, { "conf/rc": JSON.stringify({ worktree: hooks }) });
        symlinkSync("conf/rc", join(repo, ".gitwandrc"));
        expect(await status(dev, probe, repo)).toMatchObject({ hooks, trusted: false });
      });
    });
  });

  it.skipIf(process.platform === "win32")("answer the same through a symlinked spelling of the folder", async () => {
    const inner = initRepo(at("reads-spelling-inner"));
    const repo = initRepo(at("reads-spelling"));
    git(repo, "submodule", "add", "-q", inner, "libs/inner");
    git(repo, "commit", "-q", "-m", "submodule");
    const task = at("reads-spelling-task");
    git(repo, "worktree", "add", "-q", "-b", "task", task);
    mkdirSync(join(task, ".claude"));
    git(repo, "checkout", "-q", "-b", "side");
    put(repo, { "src/a.txt": "side\n" });
    git(repo, "commit", "-q", "-am", "side");
    git(repo, "checkout", "-q", "main");
    put(repo, { "src/a.txt": "main\n" });
    git(repo, "commit", "-q", "-am", "main");
    expect(() => git(repo, "merge", "-q", "side")).toThrow();
    const link = at("reads-spelling-link");
    symlinkSync(repo, link);
    await withOpened([link], async (dev, probe) => {
      for (const cwd of [link, repo]) {
        const sessions = await getJson(dev, "/api/agent-session-list", { cwd });
        // As `git worktree list` spells it, what the frontend matches.
        expect(sessions.map((s) => s.path), cwd).toEqual([task]);
        expect(probe("agent_session_list", { cwd }).map((s) => s.path), cwd).toEqual([task]);
        const modules = await getJson(dev, "/api/git-submodule-list", { cwd });
        expect(modules.map((m) => m.path), cwd).toEqual(["libs/inner"]);
        expect(probe("git_submodule_list", { cwd }), cwd).toEqual(modules);
        const { files } = await getJson(dev, "/api/conflicted-files", { cwd });
        expect(files, cwd).toEqual(["src/a.txt"]);
        expect(probe("get_conflicted_files", { cwd }), cwd).toEqual(files);
      }
    });
  });

  it("no conflict is guessed from the markers in a file", async () => {
    const bare = at("markers.git");
    git(box, "init", "-q", "--bare", bare);
    writeFileSync(join(bare, "notes"), "<<<<<<< ours\n");
    await withOpened([bare], async (dev, probe) => {
      expect((await getJson(dev, "/api/conflicted-files", { cwd: bare })).files).toEqual([]);
      expect(probe("get_conflicted_files", { cwd: bare })).toEqual([]);
    });
  });

  it("a path that is gone or leads out of the repository does not exist, and is no error", async () => {
    const repo = initRepo(at("exists"));
    if (process.platform !== "win32") symlinkSync(box, join(repo, "out"));
    await withOpened([repo], async (dev, probe) => {
      for (const [rel, there] of [["src", true], ["src/a.txt", true], ["gone", false], ["..", false], ["../exists/src", true], [box, false], ["out", false]]) {
        expect(await getJson(dev, "/api/path-exists", { cwd: repo, rel }), rel).toBe(there);
        expect(probe("path_exists", { cwd: repo, rel }), rel).toBe(there);
      }
      await expectFails(dev, probe, [["path_exists", { cwd: join(repo, "gone"), rel: "x" }, true]], /^cwd does not resolve: /);
    });
  });

  it("list the branches of a submodule, and of no other repository", async () => {
    const inner = initRepo(at("branches-inner"));
    const repo = initRepo(at("branches"));
    git(repo, "submodule", "add", "-q", inner, "libs/inner");
    const nested = initRepo(join(repo, "nested"));
    git(nested, "branch", "hidden");
    initRepo(at("branches-next"));
    await withOpened([repo], async (dev, probe) => {
      const args = (path) => ({ cwd: repo, path });
      const own = await getJson(dev, "/api/git-submodule-branches", args("libs/inner"));
      expect(own).toEqual([{ name: "main", isCurrent: true }]);
      expect(probe("git_submodule_branches", args("libs/inner"))).toEqual([{ name: "main", is_current: true }]);
      // Declared, and not checked out here.
      expect(await getJson(dev, "/api/git-submodule-branches", args("libs/gone"))).toEqual([]);
      expect(probe("git_submodule_branches", args("libs/gone"))).toEqual([]);
      const call = (path) => [["git_submodule_branches", args(path), true]];
      await expectFails(dev, probe, call("nested"), /^not a submodule of this repository: nested$/);
      await expectFails(dev, probe, call("src"), /^not a submodule of this repository: src$/);
      await expectFails(dev, probe, call("libs"), /^not a submodule of this repository: libs$/);
      await expectFails(dev, probe, call("../branches-next"), /escapes cwd|traversal|\.\./);
    });
  });
});

describe("parity: the pre-commit hook", () => {
  const command = "git_hook_read_pre_commit";
  const route = "/api/git-hook-read-pre-commit";

  it("is the one file of the git folder that can be read", async () => {
    const repo = initRepo(at("hook"));
    const wt = at("hook-wt");
    git(repo, "worktree", "add", "-q", wt);
    const closed = initRepo(at("hook-closed"));
    const hook = join(repo, ".git/hooks/pre-commit");
    rmSync(hook, { force: true });
    await withOpened([repo], async (dev, probe) => {
      const both = async (cwd) => {
        const node = await post(dev, route, { cwd });
        expect(node.status).toBe(200);
        expect(probe(command, { cwd })).toBe(node.body);
        return node.body;
      };
      expect(await both(repo)).toBe(null);
      // The `.git` of a linked worktree is a file.
      expect(await both(wt)).toBe(null);
      mkdirSync(join(repo, ".git/hooks"), { recursive: true });
      writeFileSync(hook, "#!/bin/sh\nécho\n");
      expect(await both(repo)).toBe("#!/bin/sh\nécho\n");
      await expectRefused(dev, probe, [[command, { cwd: closed }]], `repo-not-opened: ${closed}`);
      expect((await post(dev, route, { cwd: repo }, { Origin: "https://evil.example" })).status).toBe(403);
    });
  });
});

/** The first message of an SSE route. */
async function firstEvent(dev, route, params) {
  const ac = new AbortController();
  const res = await dev.fetch(`${route}?${new URLSearchParams(params)}`, { signal: ac.signal });
  let text = "";
  try {
    for await (const chunk of res.body) {
      text += Buffer.from(chunk).toString("utf-8");
      if (text.includes("\n\n")) break;
    }
  } finally {
    ac.abort();
  }
  return JSON.parse(text.slice(text.indexOf("data: ") + 6, text.indexOf("\n\n")));
}

describe("parity: processes, worktrees and snapshots", () => {
  const session = { key: "k", ptySession: null, agent: "claude", startedAtMs: 1, turn: 0 };

  it("refuse a repository that is not opened, and create nothing", async () => {
    const opened = initRepo(at("wt-opened"));
    const cwd = initRepo(at("wt-closed/repo"));
    const path = at("wt-closed/task");
    git(cwd, "worktree", "add", "-q", "-b", "task", path);
    writeFileSync(join(path, "work.txt"), "work");
    const before = tree(at("wt-closed"));
    const added = join(at("wt-closed"), "new/wt");
    await withOpened([opened], async (dev, probe) => {
      const error = `repo-not-opened: ${cwd}`;
      const wt = { cwd, path };
      await expectRefused(dev, probe, [
        ["git_worktree_list", { cwd }, true],
        ["git_worktree_status_all", { cwd }, true],
        ["git_worktree_add", { cwd, path: added, branch: "main", newBranch: "b", new_branch: "b" }],
        ["git_worktree_remove", wt],
        ["git_worktree_prune", { cwd }],
        ["git_worktree_repair", { cwd, paths: [] }],
        ["worktree_resolve_base", { cwd }],
        ["worktree_create", { cwd, name: "x", kind: "task" }],
        ["worktree_url", { ...wt, hash: "" }],
        ["worktree_guard", wt],
        ["worktree_remove_prepare", { ...wt, killForeign: false }],
        ["worktree_remove", { ...wt, opts: { removeAnyway: true, confirmNotOwned: true } }],
        ["worktree_unlock", wt],
        ["worktree_merge_back_check", wt],
        ["worktree_merge_back_prepare", { ...wt, target: "main" }],
        ["worktree_merge_back_squash", { ...wt, target: "main" }],
        ["worktree_merge_back_fast_forward", { ...wt, target: "main" }],
        ["snapshot_restore_as_worktree", { cwd, id: "x" }],
        ["scratch_worktree_create", { cwd }],
        ["snapshot_create", { cwd, kind: "manual", label: "x" }],
        ["snapshot_list", { cwd }, true],
        ["snapshot_restore", { cwd, id: "x" }],
        ["snapshot_prune", { cwd, maxAgeDays: 1, maxCount: 1 }],
        ["snapshot_capture_turn", { cwd, worktree: { path, branch: "task", name: "task" }, session, label: "x" }],
        ["snapshot_compare", { cwd, id: "x" }, true],
        ["snapshot_compare_many", { cwd, ids: [] }],
        ["run_actions_list", { taskPath: cwd }, true],
        ["run_bots_list", { taskPath: cwd }, true],
        ["run_start", { taskPath: cwd, agent: "vibe", prompt: "x", level: "read", maxTurns: 5 }],
      ], error);
      // Rust only: the dev-server has no such route.
      for (const command of ["scratch_worktree_merge_back", "scratch_worktree_discard"]) {
        expect(refusal(probe, command, { cwd, scratchPath: path })).toBe(error);
      }
      // The streams say it in their first message.
      for (const [command, args] of [
        ["terminal_open", { cwd, shell: "/bin/sh" }],
        ["worktree_run_hook", { ...wt, hook: "setup", hash: "" }],
      ]) {
        expect(await firstEvent(dev, `/api/${command.replaceAll("_", "-")}`, args), command).toEqual({ error });
        expect(refusal(probe, command, args), command).toBe(error);
      }
      expect(await firstEvent(dev, "/api/watch-repo", { cwd })).toEqual({ error });
      expect(await (await dev.fetch("/api/terminal-list")).json()).toEqual([]);
    });
    expect(tree(at("wt-closed"))).toEqual(before);
  });

  it("accept a worktree an agent just made beside the repository, with no question", async () => {
    const repo = initRepo(at("agent/repo"));
    await withOpened([repo], async (dev, probe) => {
      git(repo, "worktree", "add", "-q", "../x");
      const wt = at("agent/x");
      const read = { cwd: wt, path: "src/a.txt" };
      expect((await post(dev, "/api/read-file", read)).body.content).toBe("a\n");
      expect(probe("read_file", read)).toBe("a\n");
      const rows = await (await dev.fetch(`/api/git-worktree-list?${new URLSearchParams({ cwd: wt })}`)).json();
      expect(rows.map((r) => r.path)).toEqual([repo, wt]);
      expect(probe("git_worktree_list", { cwd: wt }).map((r) => r.path)).toEqual([repo, wt]);
      const rust = probe("snapshot_create", { cwd: wt, kind: "manual", label: "x" });
      expect(rust).toBeTruthy();
    });
  });

  it("never remove the worktree of another repository", async () => {
    const repo = initRepo(at("rm/repo"));
    const other = initRepo(at("rm/other"));
    const path = at("rm/other-task");
    git(other, "worktree", "add", "-q", path);
    await withOpened([repo], async (dev, probe) => {
      const args = { cwd: repo, path, opts: { removeAnyway: true, confirmNotOwned: true, teardownSkipped: true } };
      const { body } = await post(dev, "/api/worktree-remove", args);
      expect(body.error).toMatch(/^Not a linked worktree of this repository/);
      expect(refusal(probe, "worktree_remove", args)).toMatch(/^Not a linked worktree of this repository/);
      expect((await post(dev, "/api/git-worktree-remove", args)).status).toBe(500);
      expect(refusal(probe, "git_worktree_remove", args)).toMatch(/^git worktree remove failed/);
    });
    expect(existsSync(join(path, "src/a.txt"))).toBe(true);
  });

  it("repair the links of a repository from its own folder or a worktree's", async () => {
    const repo = initRepo(at("repair/repo"));
    const wt = at("repair/wt");
    git(repo, "worktree", "add", "-q", wt);
    const within = join(repo, ".worktrees/x");
    git(repo, "worktree", "add", "-q", within);
    // Files anyone can commit: a repository in the repository, and a folder
    // that names a worktree of the real one.
    const planted = join(repo, "planted.git");
    git(repo, "clone", "-q", "--bare", repo, planted);
    const plantedWt = join(repo, "planted-wt");
    git(planted, "worktree", "add", "-q", plantedWt, "main");
    const liar = forge(join(repo, "liar"), join(repo, ".git/worktrees/x"));
    await withOpened([repo], async (dev, probe) => {
      for (const cwd of [repo, wt, within]) {
        expect((await post(dev, "/api/git-worktree-repair", { cwd })).status).toBe(200);
        probe("git_worktree_repair", { cwd, paths: [] });
      }
      for (const inside of [join(repo, "src"), join(within, "src"), planted, plantedWt, liar]) {
        await expectRefused(dev, probe, [["git_worktree_repair", { cwd: inside, paths: [] }]],
          `worktrees are repaired from the repository or one of its worktrees, not from a folder in it: ${inside}`);
      }
    });
  });

  it("repair a worktree the user moved, never one of another repository", async () => {
    const repo = initRepo(at("repair-moved/repo"));
    // Same names on both sides: git looks a worktree up by its name too.
    const other = initRepo(at("repair-moved/deep/repo"));
    const otherWt = at("repair-moved/deep/x");
    git(other, "worktree", "add", "-q", otherWt);
    for (const name of ["x", "rel", "rust", "rust-rel"]) git(repo, "worktree", "add", "-q", at(`repair-moved/${name}`));
    const move = (name, link) => {
      const to = at(`repair-moved/${name}-moved`);
      renameSync(at(`repair-moved/${name}`), to);
      if (link) writeFileSync(join(to, ".git"), `gitdir: ${link}\n`);
      return to;
    };
    const node = [move("x"), move("rel", "../repo/.git/worktrees/rel")];
    const rust = [move("rust"), move("rust-rel", "../repo/.git/worktrees/rust-rel")];

    // Another repository's worktree, moved too, and the ways to name it.
    const lost = at("repair-moved/deep/lost");
    renameSync(otherWt, lost);
    const admin = join(other, ".git/worktrees/x");
    const named = forge(join(repo, "named"), admin);
    const relative = forge(join(repo, "relative"), "../../deep/repo/.git/worktrees/x");
    const broken = forge(join(repo, "broken"), at("repair-moved/gone/.git/worktrees/x"));
    const strangers = [lost, named, relative, broken, other, repo, join(repo, "src"), at("repair-moved/nowhere")];
    if (process.platform !== "win32") {
      symlinkSync(lost, at("repair-moved/link"));
      // Read from the folder of the link, this names our own worktree; git
      // reads it from the folder of the file.
      mkdirSync(at("repair-moved/deep/er"));
      writeFileSync(at("repair-moved/deep/er/file"), "gitdir: ../repo/.git/worktrees/x\n");
      mkdirSync(at("repair-moved/trap"));
      symlinkSync(at("repair-moved/deep/er/file"), at("repair-moved/trap/.git"));
      strangers.push(at("repair-moved/link"), at("repair-moved/trap"));
    }
    const links = () => [join(admin, "gitdir"), ...[lost, named, relative, broken].map((dir) => join(dir, ".git"))].map((f) => readFileSync(f, "utf-8"));
    const before = links();
    await withOpened([repo], async (dev, probe) => {
      for (const path of strangers) {
        const args = { cwd: repo, paths: [node[0], path] };
        const { status, body } = await post(dev, "/api/git-worktree-repair", args);
        const error = `not a worktree of this repository: ${path}`;
        expect({ status, error: body.error }, path).toEqual({ status: 400, error });
        expect(refusal(probe, "git_worktree_repair", args), path).toBe(error);
      }
      expect(links()).toEqual(before);

      expect((await post(dev, "/api/git-worktree-repair", { cwd: repo, paths: node })).status).toBe(200);
      probe("git_worktree_repair", { cwd: repo, paths: rust });
    });
    const listed = git(repo, "worktree", "list", "--porcelain");
    for (const path of [...node, ...rust]) expect(listed).toContain(`worktree ${path}\n`);
  });

  /** `stale` still lists `place`, where `owner` has made a worktree since. */
  function takenPlace(name, owner) {
    const stale = initRepo(at(`${name}/stale`));
    const place = at(`${name}/wt`);
    git(stale, "worktree", "add", "-q", "-b", "mine", place);
    // Moved by hand, as in a file manager: git still lists the old place.
    const moved = at(`${name}/wt-moved`);
    renameSync(place, moved);
    const by = owner === "itself" ? stale : initRepo(at(`${name}/owner`));
    // Refused for a place it lists itself, unless forced.
    git(by, "worktree", "add", "-q", "-f", "-b", "theirs", place);
    return { stale, place, moved, by };
  }

  it.each(["another repository", "itself"])("repair never takes over a worktree of %s", async (owner) => {
    const name = owner === "itself" ? "takeover-self" : "takeover";
    const { stale, place, moved } = takenPlace(name, owner);
    if (owner === "itself") {
      // git dropped the first entry for the second: write it again, as a copy would.
      const admin = join(stale, ".git/worktrees/wt");
      expect(readFileSync(join(place, ".git"), "utf-8")).toContain(admin);
      const old = join(stale, ".git/worktrees/old");
      mkdirSync(old);
      for (const file of ["HEAD", "commondir", "gitdir"]) writeFileSync(join(old, file), readFileSync(join(admin, file)));
      writeFileSync(join(moved, ".git"), `gitdir: ${old}\n`);
    }
    const link = readFileSync(join(place, ".git"), "utf-8");
    const error = `another worktree is now at a place this repository still lists, repairing would take it over: ${place}`;
    await withOpened([stale], async (dev, probe) => {
      await expectRefused(dev, probe, [["git_worktree_repair", { cwd: stale, paths: [] }]], error);
      expect(readFileSync(join(place, ".git"), "utf-8")).toBe(link);
      // Naming where the stale one went frees the place: git relinks it first.
      expect((await post(dev, "/api/git-worktree-repair", { cwd: stale, paths: [moved] })).status).toBe(200);
      expect(probe("git_worktree_repair", { cwd: stale, paths: [moved] })).toEqual({ ok: true });
      expect(readFileSync(join(place, ".git"), "utf-8")).toBe(link);
    });
    expect(git(stale, "worktree", "list", "--porcelain")).toContain(`worktree ${moved}\n`);
    expect(git(moved, "rev-parse", "--git-dir").trim()).toContain(join(stale, ".git/worktrees"));
  });

  it("repair follows the main repository where it moved", async () => {
    for (const side of ["node", "rust"]) {
      const old = initRepo(at(`main-moved/${side}`));
      const wt = at(`main-moved/${side}-wt`);
      git(old, "worktree", "add", "-q", wt);
      const repo = at(`main-moved/${side}-elsewhere`);
      renameSync(old, repo);
      await withOpened([repo], async (dev, probe) => {
        if (side === "node") expect((await post(dev, "/api/git-worktree-repair", { cwd: repo })).status).toBe(200);
        else expect(probe("git_worktree_repair", { cwd: repo, paths: [] })).toEqual({ ok: true });
      });
      expect(readFileSync(join(wt, ".git"), "utf-8"), side).toContain(join(repo, ".git/worktrees"));
    }
  });

  it.skipIf(process.platform === "win32")("a session keeps the folder as the page spelled it", async () => {
    const real = at("spelling-real");
    const repo = initRepo(join(real, "repo"));
    symlinkSync(real, at("spelling-link"));
    const cwd = at("spelling-link/repo");
    await withOpened([repo], async (dev) => {
      const { id } = await firstEvent(dev, "/api/terminal-open", { cwd, shell: "/bin/sh" });
      const rows = await (await dev.fetch("/api/terminal-list")).json();
      expect(rows.map((r) => [r.id, r.cwd])).toEqual([[id, cwd]]);
      await post(dev, "/api/terminal-close", { id });
      const rust = runProbe("terminal", { action: "reattach", cwd, line: "gw-line" }, { GITWAND_DEV_OPEN_REPOS: repo });
      expect(rust.error).toBeUndefined();
      expect(rust.value.listed.cwd).toBe(cwd);
    });
  });
});

/** Each `[command, args, get?]` fails on both sides with an error `why` matches. */
async function expectFails(dev, probe, calls, why) {
  for (const [command, args, get, named] of calls) {
    const route = named ?? `/api/${command.replaceAll("_", "-")}`;
    const what = `${command} ${JSON.stringify(args)}`;
    const node = get
      ? await dev.fetch(`${route}?${new URLSearchParams(args)}`).then(async (r) => ({ status: r.status, body: await r.json() }))
      : await post(dev, route, args);
    expect(node.status, what).toBeGreaterThanOrEqual(400);
    expect(node.body.error, what).toMatch(why);
    expect(refusal(probe, command, args), what).toMatch(why);
  }
}

describe("parity: worktrees of submodules and of separate git folders", () => {
  /** `<name>/sup` with the submodules `libs/in` and, in it, `deep`. */
  function withSubmodules(name) {
    const deep = initRepo(at(`${name}/deep-src`));
    const inner = initRepo(at(`${name}/in-src`));
    git(inner, "submodule", "add", "-q", deep, "deep");
    git(inner, "commit", "-q", "-m", "deep");
    const sup = initRepo(at(`${name}/sup`));
    git(sup, "submodule", "add", "-q", inner, "libs/in");
    git(sup, "submodule", "update", "-q", "--init", "--recursive");
    git(sup, "commit", "-q", "-m", "in");
    return { sup, sub: join(sup, "libs/in"), deep: join(sup, "libs/in/deep") };
  }

  const linked = (repo, path) => {
    git(repo, "worktree", "add", "-q", "--detach", path);
    return path;
  };

  /** Whether both backends admit each path, compared with `expected`. */
  async function expectAdmitted(dev, probe, expected) {
    const paths = Object.keys(expected);
    const states = (rows) => Object.fromEntries(rows.map((r) => [r.path, r.state === "admitted"]));
    expect(states((await post(dev, "/api/repo-admission-check", { paths })).body)).toEqual(expected);
    expect(states(probe("repo_admission_check", { paths }))).toEqual(expected);
  }

  it("are opened with the repository they belong to", async () => {
    const { sup, sub, deep } = withSubmodules("sub-adm");
    const subWt = linked(sub, at("sub-adm/sub-wt"));
    const deepWt = linked(deep, at("sub-adm/deep-wt"));
    const supWt = linked(sup, at("sub-adm/sup-wt"));
    git(supWt, "submodule", "update", "-q", "--init");
    const taskSubWt = linked(join(supWt, "libs/in"), at("sub-adm/task-sub-wt"));
    await withOpened([sup], (dev, probe) =>
      expectAdmitted(dev, probe, { [subWt]: true, [deepWt]: true, [supWt]: true, [taskSubWt]: true }));
    // The submodule alone does not open its superproject.
    await withOpened([sub], (dev, probe) =>
      expectAdmitted(dev, probe, { [subWt]: true, [deepWt]: true, [supWt]: false, [sup]: false, [taskSubWt]: false }));
    // git moves the back pointer there for `sparse-checkout`.
    const config = join(sup, ".git/modules/libs/in/config");
    git(sub, "config", "--unset", "core.worktree");
    writeFileSync(`${config}.worktree`, '[core]\n\tworktree = "../../../../libs/in" ; back\n');
    await withOpened([sub], (dev, probe) => expectAdmitted(dev, probe, { [subWt]: true }));
  });

  it("are opened when the git folder is inside the repository or points back at it", async () => {
    const proj = at("sep/proj");
    git(box, "clone", "-q", "--bare", initRepo(at("sep/src")), join(proj, ".bare"));
    writeFileSync(join(proj, ".git"), "gitdir: ./.bare\n");
    const out = linked(proj, at("sep/out"));
    const within = linked(proj, join(proj, "in"));
    const apart = initRepo(at("sep/apart"));
    git(apart, "init", "-q", `--separate-git-dir=${at("sep/apart.git")}`);
    const apartWt = linked(apart, at("sep/apart-wt"));
    await withOpened([proj, apart], async (dev, probe) => {
      await expectAdmitted(dev, probe, { [out]: true, [within]: true, [apartWt]: false });
      expect((await post(dev, "/api/git-worktree-repair", { cwd: within, paths: [] })).status).toBe(200);
      expect(probe("git_worktree_repair", { cwd: within, paths: [] })).toEqual({ ok: true });
      // git writes no back pointer there: with one, the folder is this repository's.
      git(apart, "config", "core.worktree", apart);
      await expectAdmitted(dev, probe, { [apartWt]: true });
    });
  });

  it("a worktree that would not be opened is not created", async () => {
    const apart = initRepo(at("lost-wt/repo"));
    const gitDir = at("lost-wt/kept.git");
    git(apart, "init", "-q", `--separate-git-dir=${gitDir}`);
    const before = tree(at("lost-wt"));
    const add = (name) => ({ cwd: apart, path: at(`lost-wt/new/${name}`), branch: "main", newBranch: name, new_branch: name });
    const calls = [
      ["git_worktree_add", add("a")],
      ["worktree_create", { cwd: apart, name: "b", kind: "task" }],
      ["worktree_create", { cwd: apart, name: "c", kind: "manual", path: at("lost-wt/new/c") }],
      ["scratch_worktree_create", { cwd: apart, name: "d" }],
    ];
    await withOpened([apart], async (dev, probe) => {
      await expectFails(dev, probe, calls, /its git folder .*kept\.git does not name/);
      expect(tree(at("lost-wt"))).toEqual(before);
      // Inside the opened folder it is opened with it.
      const inside = { ...add("in"), path: join(apart, "tasks/in") };
      expect((await post(dev, "/api/git-worktree-add", inside)).status).toBe(200);
      expect(probe("git_worktree_add", { ...add("in2"), path: join(apart, "tasks/in2") }).branch).toBe("in2");
      await expectAdmitted(dev, probe, { [inside.path]: true, [join(apart, "tasks/in2")]: true });
    });
    git(apart, "config", "core.worktree", apart);
    await withOpened([apart], async (dev, probe) => {
      expect((await post(dev, "/api/git-worktree-add", add("ok"))).status).toBe(200);
      expect(probe("git_worktree_add", add("ok2")).branch).toBe("ok2");
      await expectAdmitted(dev, probe, { [at("lost-wt/new/ok")]: true, [at("lost-wt/new/ok2")]: true });
    });
  });

  it("with only a linked worktree opened, a refused creation says to open the repository itself", async () => {
    const { sub } = withSubmodules("only-wt");
    const subWt = linked(sub, at("only-wt/sub-wt"));
    const add = (cwd) => [["git_worktree_add", { cwd, path: at("only-wt/new"), branch: "HEAD", newBranch: "n", new_branch: "n" }]];
    const literal = (path) => path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    await withOpened([subWt], async (dev, probe) => {
      const why = `only the linked worktree ${literal(subWt)} is opened.* Open the repository itself: ${literal(sub)}`;
      await expectFails(dev, probe, add(subWt), new RegExp(why));
      expect(existsSync(at("only-wt/new"))).toBe(false);
    });
    // What it says to do works.
    await withOpened([subWt, sub], async (dev) =>
      expect((await post(dev, "/api/git-worktree-add", add(subWt)[0][1])).status).toBe(200));
  });

  it("a forged .git file opens nobody else's", async () => {
    const other = initRepo(at("forge/other"));
    const otherWt = linked(other, at("forge/other-wt"));
    const { sub } = withSubmodules("forge/sm");
    const subWt = linked(sub, at("forge/sub-wt"));
    const forged = forge(at("forge/a"), join(other, ".git"));
    const forgedSub = forge(at("forge/b"), realpathSync(join(sub, "../../.git/modules/libs/in")));
    const plain = initRepo(at("forge/c"));
    // Its own files, in a folder that only looks like git's.
    mkdirSync(join(plain, "modules/x"), { recursive: true });
    await withOpened([forged, forgedSub, plain], (dev, probe) =>
      expectAdmitted(dev, probe, { [otherWt]: false, [subWt]: false, [other]: false }));
  });

  it("a task made from a submodule goes beside the superproject, and can be used", async () => {
    const { sup, sub, deep } = withSubmodules("sub-new");
    await withOpened([sup], async (dev, probe) => {
      for (const [cwd, dir] of [[sub, `${sup}-libs-in.worktrees`], [deep, `${sup}-libs-in-deep.worktrees`]]) {
        expect((await post(dev, "/api/worktree-resolve-base", { cwd })).body.dir).toBe(dir);
        expect(probe("worktree_resolve_base", { cwd }).dir).toBe(dir);
        const node = await post(dev, "/api/worktree-create", { cwd, name: "one", kind: "task" });
        expect([node.status, node.body.path]).toEqual([200, join(dir, "one")]);
        expect(probe("worktree_create", { cwd, name: "two", kind: "task" }).path).toBe(join(dir, "two"));
        // The form names its path itself.
        const form = (n) => ({ cwd, path: join(dir, n), branch: "main", newBranch: n, new_branch: n });
        expect((await post(dev, "/api/git-worktree-add", form("three"))).status).toBe(200);
        expect(probe("git_worktree_add", form("four")).branch).toBe("four");
        for (const n of ["one", "two", "three", "four"]) {
          const read = { cwd: join(dir, n), path: "src/a.txt" };
          expect((await post(dev, "/api/read-file", read)).body.content, n).toBe("a\n");
          expect(probe("read_file", read), n).toBe("a\n");
        }
      }
    });
  });

  it("the tasks 3.x made inside the superproject's git folder keep working", async () => {
    const { sup, sub } = withSubmodules("legacy");
    const store = join(sup, ".git/modules/libs");
    // The same, made from the submodule of a task of the superproject.
    const supWt = linked(sup, at("legacy/sup-wt"));
    git(supWt, "submodule", "update", "-q", "--init");
    const inTask = linked(join(supWt, "libs/in"), join(sup, ".git/worktrees/sup-wt/modules/libs/in.worktrees/x"));
    await withOpened([sup], async (dev, probe) => {
      const read = { cwd: inTask, path: "src/a.txt" };
      expect((await post(dev, "/api/read-file", read)).body.content).toBe("a\n");
      expect(probe("read_file", read)).toBe("a\n");
      await expectFails(dev, probe, [["read_file", { cwd: inTask, path: ".git" }]], /git folder/);
    });
    const task = linked(sub, join(store, "in.worktrees/x"));
    const elsewhere = linked(sub, join(store, "elsewhere/y"));
    const bare = join(task, "planted.git");
    git(box, "clone", "-q", "--bare", sub, bare);
    mkdirSync(join(store, "in.worktrees/plain"));
    writeFileSync(join(store, "in.worktrees/plain/f"), "x");
    for (const opened of [sup, sub]) {
      await withOpened([opened], async (dev, probe) => {
        const read = { cwd: task, path: "src/a.txt" };
        expect((await post(dev, "/api/read-file", read)).body.content).toBe("a\n");
        expect(probe("read_file", read)).toBe("a\n");
        const list = { cwd: task, dir: "", includeIgnored: false };
        expect((await post(dev, "/api/list-repo-dir", list)).status).toBe(200);
        expect(probe("list_repo_dir", list).entries.map((e) => e.name)).toContain("src");
        await expectFails(dev, probe, [
          ["read_file", { cwd: task, path: ".git" }],
          ["write_file", { cwd: task, path: "deep/.git/config", content: "x" }],
          ["read_file", { cwd: task, path: "planted.git/config" }],
          ["read_file", { cwd: elsewhere, path: "src/a.txt" }],
          ["git_worktree_add", { cwd: sub, path: join(store, "in.worktrees/z"), branch: "main" }],
          ["worktree_create", { cwd: sub, name: "z", kind: "manual", path: join(store, "in.worktrees/z") }],
        ], /git folder|reserved by Git/);
      });
    }
    await withOpened([sup], (dev, probe) =>
      expectFails(dev, probe, [
        ["read_file", { cwd: join(store, "in.worktrees/plain"), path: "f" }],
        ["read_file", { cwd: join(store, "in"), path: "config" }],
      ], /git folder/));
    // They can be written to and removed.
    const second = linked(sub, join(store, "in.worktrees/w"));
    rmSync(bare, { recursive: true });
    await withOpened([sup], async (dev, probe) => {
      const write = (cwd) => ({ cwd, path: "src/a.txt", content: "b\n" });
      expect((await post(dev, "/api/write-file", write(task))).status).toBe(200);
      probe("write_file", write(second));
      expect([task, second].map((d) => readFileSync(join(d, "src/a.txt"), "utf8"))).toEqual(["b\n", "b\n"]);
      for (const dir of [task, second]) git(dir, "checkout", "-q", "--", ".");
      const opts = { removeAnyway: true, confirmNotOwned: true };
      const { status, body } = await post(dev, "/api/worktree-remove", { cwd: sub, path: task, opts });
      expect([status, body.error]).toEqual([200, undefined]);
      probe("worktree_remove", { cwd: sub, path: second, opts });
      expect([task, second].map((d) => existsSync(d))).toEqual([false, false]);
    });
  }, 60_000);
});

describe("parity: rebase, tags, log and the refs of other commands", () => {
  /** A repository with two commits, a tag and a remote; `hash` is the last. */
  function withRemote(name) {
    const repo = initRepo(at(`${name}/repo`));
    git(box, "clone", "-q", "--bare", repo, at(`${name}/remote.git`));
    git(repo, "remote", "add", "origin", at(`${name}/remote.git`));
    writeFileSync(join(repo, "src/b.txt"), "b\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "second");
    git(repo, "tag", "v1");
    return { repo, hash: git(repo, "rev-parse", "--short", "HEAD").trim() };
  }

  it("refuse a repository that is not opened, and run nothing", async () => {
    const opened = initRepo(at("refs-opened"));
    const { repo: cwd } = withRemote("refs-closed");
    const ran = at("refs-ran");
    const script = at("refs-script");
    writeFileSync(script, `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });
    const before = tree(cwd);
    await withOpened([opened], (dev, probe) =>
      expectRefused(dev, probe, [
        ["git_interactive_rebase", { cwd, base: "HEAD~1", todoLines: [`exec ${script}`] }],
        ["git_push_tags", { cwd, remote: `--receive-pack=${script}`, mode: "all" }],
        ["git_unpushed_tags", { cwd, remote: `--upload-pack=${script}` }, true],
        ["git_delete_remote_tag", { cwd, remote: `--receive-pack=${script}`, name: "v1" }],
        ["git_delete_remote_branch", { cwd, remote: `--receive-pack=${script}`, name: "main" }],
        ["git_log", { cwd, branch: `--output=${ran}` }, true],
      ], `repo-not-opened: ${cwd}`));
    expect(existsSync(ran)).toBe(false);
    expect(tree(cwd)).toEqual(before);
  });

  it("take no option for a remote, a tag, a branch or a commit", async () => {
    const { repo: cwd } = withRemote("refs-options");
    const ran = at("refs-options/ran");
    const x = `--output=${ran}`;
    const before = tree(cwd);
    const refs = git(cwd, "for-each-ref");
    await withOpened([cwd], async (dev, probe) => {
      await expectFails(dev, probe, [
        ["git_push_tags", { cwd, remote: x, mode: "all" }],
        ["git_unpushed_tags", { cwd, remote: x }, true],
        ["git_delete_remote_tag", { cwd, remote: x, name: "v1" }],
        ["git_delete_remote_branch", { cwd, remote: x, name: "main" }],
      ], /^not a remote of this repository: it is an address, not a name$/);
      await expectFails(dev, probe, [
        ["git_push_tags", { cwd, remote: "origin", mode: "single", tagName: x }],
        ["git_delete_remote_branch", { cwd, remote: "origin", name: x }],
        ["git_interactive_rebase", { cwd, base: x, todoLines: [] }],
        ["git_log", { cwd, branch: x }, true],
        ["git_rev_count", { cwd, branch: x }, true],
        ["git_merge", { cwd, branch: x }],
        ["git_cherry_pick", { cwd, hash: x, hashes: [x] }],
        ["git_checkout_commit", { cwd, hash: x, sha: x }],
        ["git_reset_to_commit", { cwd, hash: x, sha: x, mode: "hard" }],
        ["git_revert_commit", { cwd, hash: x, sha: x }],
        ["git_create_branch", { cwd, name: x }],
        ["git_create_branch", { cwd, name: "new", startPoint: x }],
        ["git_create_branch", { cwd, name: "new", startPoint: x, checkout: true }],
        ["git_switch_branch", { cwd, branch: x, name: x }],
        ["git_delete_branch", { cwd, name: x }],
        ["git_rename_branch", { cwd, oldName: x, newName: "new" }],
        ["git_rename_branch", { cwd, oldName: "main", newName: x }],
        ["git_create_tag", { cwd, name: x, sha: "HEAD" }],
        ["git_create_tag", { cwd, name: "v2", sha: x }],
        ["git_delete_tag", { cwd, name: x }],
        ["git_merge_base", { cwd, ref1: x, ref2: "HEAD" }, true],
        ["git_merge_base", { cwd, ref1: "HEAD", ref2: x }, true],
        ["preview_merge", { cwd, sourceBranch: x }],
        ["preview_rebase", { cwd, onto: x }],
        ["preview_cherry_pick", { cwd, commit: x }],
      ], /(not a revision|invalid branch name): --output=/);
      // No route: nothing in the browser build asks for it.
      expect(refusal(probe, "git_conflict_check", { cwd, branch: x })).toBe(`not a revision: ${x}`);
      await expectFails(dev, probe, [
        ["git_submodule_add", { cwd, url: `--reference=${ran}`, path: "sub" }],
        ["git_submodule_add", { cwd, url: at("refs-options/remote.git"), path: "--force" }],
      ], /^invalid submodule (url|path): -/);
    });
    expect(existsSync(ran)).toBe(false);
    expect(tree(cwd)).toEqual(before);
    expect(git(cwd, "for-each-ref")).toBe(refs);
  });

  it("a rebase follows the verbs the interface writes, and no other", async () => {
    const { repo: cwd, hash } = withRemote("refs-todo");
    const ran = at("refs-todo/ran");
    git(cwd, "config", "user.name", "T");
    git(cwd, "config", "user.email", "t@example.com");
    git(cwd, "config", "commit.gpgsign", "false");
    const head = git(cwd, "rev-parse", "HEAD");
    const history = git(cwd, "log", "--format=%T %s");
    const todo = (...todoLines) => ["git_interactive_rebase", { cwd, base: "HEAD~1", todoLines }];
    await withOpened([cwd], async (dev, probe) => {
      await expectFails(dev, probe, [
        todo(`exec touch ${ran}`),
        todo(`x touch ${ran}`),
        todo(`pick ${hash} second`, `exec touch ${ran}`),
        todo(`pick ${hash} second\nexec touch ${ran}`),
        todo(` exec touch ${ran}`),
        todo(`pick -C ${hash}`),
        todo(`fixup -C ${hash} second`),
        todo("pick"),
        todo("pick main"),
        todo("break"),
        todo("merge -C HEAD x"),
        todo("update-ref refs/heads/main"),
        todo("label x"),
        todo("reset x"),
        todo(""),
      ], /^not a rebase step: /);
      expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
      for (const verb of ["pick", "reword", "edit"]) {
        const [, args] = todo(`${verb} ${hash} second; $(touch ${ran})\r`);
        expect((await post(dev, "/api/git-interactive-rebase", args)).body, verb).toEqual({ ok: true });
        if (verb === "edit") git(cwd, "rebase", "--abort");
        expect(probe("git_interactive_rebase", args), verb).toEqual({ conflict: false });
        if (verb === "edit") git(cwd, "rebase", "--abort");
        // A reword commits again: same files, same message, another date.
        expect(git(cwd, "log", "--format=%T %s")).toBe(history);
      }
      // A dropped commit, then a squash and a fixup of two more.
      for (const run of [
        (args) => post(dev, "/api/git-interactive-rebase", args).then((r) => ({ conflict: !r.body.ok })),
        async (args) => probe("git_interactive_rebase", args),
      ]) {
        const steps = ["one", "two", "three", "four"].map((name) => {
          writeFileSync(join(cwd, name), name);
          git(cwd, "add", name);
          git(cwd, "commit", "-q", "-m", name);
          return git(cwd, "rev-parse", "HEAD").trim();
        });
        const todoLines = ["pick", "squash", "fixup", "drop"].map((verb, i) => `${verb} ${steps[i]} `);
        expect(await run({ cwd, base: "HEAD~4", todoLines })).toEqual({ conflict: false });
        expect(git(cwd, "show", "--format=", "--name-only", "HEAD").trim().split("\n")).toEqual(["one", "three", "two"]);
        git(cwd, "reset", "-q", "--hard", head.trim());
      }
    });
    expect(existsSync(ran)).toBe(false);
  });

  it("still log, count and push tags in an opened repository", async () => {
    const { repo: cwd } = withRemote("refs-ok");
    const remoteTags = () => git(at("refs-ok/remote.git"), "tag", "-l");
    await withOpened([cwd], async (dev, probe) => {
      const log = await (await dev.fetch(`/api/git-log?${new URLSearchParams({ cwd, branch: "HEAD~1..HEAD" })}`)).json();
      expect(log.map((e) => e.message)).toEqual(["second"]);
      expect(probe("git_log", { cwd, branch: "HEAD~1..HEAD" }).map((e) => e.message)).toEqual(["second"]);
      const unpushed = async () => {
        const node = await (await dev.fetch(`/api/git-unpushed-tags?${new URLSearchParams({ cwd, remote: "origin" })}`)).json();
        expect(probe("git_unpushed_tags", { cwd, remote: "origin" })).toEqual(node);
        return node;
      };
      expect(await unpushed()).toEqual(["v1"]);
      const one = { cwd, remote: "origin", mode: "single", tagName: "v1", name: "v1" };
      expect((await post(dev, "/api/git-push-tags", one)).status).toBe(200);
      expect(remoteTags()).toBe("v1\n");
      probe("git_delete_remote_tag", one);
      expect(remoteTags()).toBe("");
      probe("git_push_tags", one);
      expect(await unpushed()).toEqual([]);
      expect((await post(dev, "/api/git-delete-remote-tag", one)).status).toBe(200);
      expect(remoteTags()).toBe("");
    });
  });

  it("a branch named by .gitmodules is no option of the fetch", async () => {
    const sup = initRepo(at("refs-sm/sup"));
    git(sup, "submodule", "add", "-q", initRepo(at("refs-sm/src")), "sub");
    git(sup, "commit", "-q", "-m", "sub");
    const ran = at("refs-sm/ran");
    const script = at("refs-sm/script");
    writeFileSync(script, `#!/bin/sh\ntouch ${ran}\n`, { mode: 0o755 });
    git(sup, "config", "--file", ".gitmodules", "submodule.sub.branch", `--upload-pack=${script}`);
    await withOpened([sup], async (dev, probe) => {
      expect(await (await dev.fetch(`/api/git-submodule-check-updates?${new URLSearchParams({ cwd: sup })}`)).json()).toEqual([]);
      expect(existsSync(ran)).toBe(false);
      expect(probe("git_submodule_check_updates", { cwd: sup })).toEqual([]);
    });
    expect(existsSync(ran)).toBe(false);
  });

  it("a branch named by .gitmodules writes no local branch, and counts the same", async () => {
    const src = initRepo(at("refs-count/src"));
    const sup = initRepo(at("refs-count/sup"));
    git(sup, "submodule", "add", "-q", src, "sub");
    git(sup, "commit", "-q", "-m", "sub");
    const sub = join(sup, "sub");
    git(sub, "branch", "work");
    const work = git(sub, "rev-parse", "work");
    git(src, "commit", "-q", "--allow-empty", "-m", "two");
    git(src, "branch", "x/y");
    const updates = async (dev, probe) => {
      const node = await (await dev.fetch(`/api/git-submodule-check-updates?${new URLSearchParams({ cwd: sup })}`)).json();
      expect(git(sub, "rev-parse", "work")).toBe(work);
      const rust = probe("git_submodule_check_updates", { cwd: sup });
      expect(git(sub, "rev-parse", "work")).toBe(work);
      expect(node).toEqual(rust);
      return rust;
    };
    const name = (branch) => git(sup, "config", "--file", ".gitmodules", "submodule.sub.branch", branch);
    await withOpened([sup], async (dev, probe) => {
      name("+main:refs/heads/work");
      expect(await updates(dev, probe)).toEqual([]);
      for (const branch of ["main", "x/y"]) {
        name(branch);
        expect(await updates(dev, probe), branch).toEqual([{ path: "sub", behind: 1, branch }]);
      }
    });
  });

  it("a path named by .gitmodules is no shell text", async () => {
    const cwd = initRepo(at("refs-path"));
    git(cwd, "config", "--file", ".gitmodules", "submodule.x.path", "$(touch ran)");
    await withOpened([cwd], async (dev) => {
      const res = await dev.fetch(`/api/git-commit-submodule-changes?${new URLSearchParams({ cwd })}`);
      expect(await res.json()).toEqual({});
    });
    expect(existsSync(join(cwd, "ran"))).toBe(false);
  });

  it("the current branch is no option when it stands for the default one", async () => {
    const cwd = initRepo(at("refs-default"));
    const out = at("refs-default-out");
    const risky = `--output=${out}`;
    git(cwd, "update-ref", `refs/heads/${risky}`, "HEAD");
    git(cwd, "symbolic-ref", "HEAD", `refs/heads/${risky}`);
    git(cwd, "update-ref", "-d", "refs/heads/main");
    await withOpened([cwd], async (dev, probe) => {
      const made = () => readdirSync(box).filter((n) => n.startsWith("refs-default-out"));
      const args = { cwd, branches: "HEAD" };
      const node = await (await dev.fetch(`/api/git-branch-top-authors?${new URLSearchParams(args)}`)).json();
      expect(node.map((a) => a.name)).toEqual(["T"]);
      await post(dev, "/api/git-branch-merged", { cwd });
      expect(made()).toEqual([]);
      expect(probe("git_branch_top_authors", args).map((a) => a.name)).toEqual(["T"]);
      try { probe("git_branch_merged", { cwd }); } catch { /* no default branch */ }
      expect(made()).toEqual([]);
    });
  });

  it("a diff through git_exec needs a repository", async () => {
    const lost = initRepo(at("refs-lost"));
    writeFileSync(join(lost, "src/b.txt"), "b\n");
    await withOpened([lost], async (dev, probe) => {
      rmSync(join(lost, ".git"), { recursive: true });
      await expectFails(dev, probe, [
        ["git_exec", { cwd: lost, args: ["diff", "src/a.txt", "src/b.txt"] }],
        ["git_exec", { cwd: lost, args: ["-c", "core.quotePath=false", "diff", "--", "src/a.txt", "src/b.txt"] }],
      ], /^not a git repository: /);
    });
  });

  it("an untracked link that leads nowhere shows its text", async () => {
    const cwd = initRepo(at("refs-link"));
    symlinkSync("nowhere", join(cwd, "dangling"));
    symlinkSync("src", join(cwd, "folder"));
    await withOpened([cwd], async (dev, probe) => {
      for (const path of ["dangling", "folder"]) {
        const args = { cwd, path, staged: false };
        const node = await (await dev.fetch(`/api/git-diff?${new URLSearchParams(args)}`)).json();
        const rust = probe("git_diff", args);
        const shown = (d) => [d.status, d.hunks.flatMap((h) => h.lines.map((l) => [l.type, l.content]))];
        if (path === "dangling") expect(shown(rust)).toEqual(["added", [["add", "nowhere"]]]);
        expect(shown(node), path).toEqual(shown(rust));
      }
    });
  });

  it("stage, unstage and discard hand file names to git, not to a shell", async () => {
    const cwd = initRepo(at("refs-names"));
    const name = "$(touch ran)";
    writeFileSync(join(cwd, name), "x");
    await withOpened([cwd], async (dev) => {
      const paths = [name];
      expect((await post(dev, "/api/git-stage", { cwd, paths })).status).toBe(200);
      expect(git(cwd, "diff", "--cached", "--name-only")).toContain("touch ran");
      expect((await post(dev, "/api/git-unstage", { cwd, paths })).status).toBe(200);
      expect((await post(dev, "/api/git-discard", { cwd, paths, untracked: true, snapshotsEnabled: false })).status).toBe(200);
    });
    expect(readdirSync(cwd).sort()).toEqual([".git", "src"]);
  });
});

describe("parity: a hostile argument on an opened repository", () => {
  it("a revision or a branch is never read as an option", async () => {
    const repo = initRepo(at("arg/repo"));
    const victim = at("arg/victim");
    writeFileSync(victim, "precious\n");
    writeFileSync(join(repo, "src/a.txt"), "changed\n");
    const before = tree(at("arg"));
    const out = `--output=${victim}`;
    const wt = at("arg/wt");
    await withOpened([repo], async (dev, probe) => {
      await expectFails(dev, probe, [
        ["folder_diff", { cwd: repo, refA: out, refB: "" }],
        ["folder_diff", { cwd: repo, refA: ` ${out}`, refB: "" }],
        ["folder_diff", { cwd: repo, refA: "HEAD", refB: out }],
        ["folder_diff", { cwd: repo, refA: "--no-index", refB: victim }],
        // Outside the repository, two paths make git compare any file.
        ["folder_diff", { cwd: repo, refA: "/dev/null", refB: victim }],
        ["read_file_at_revision", { cwd: repo, rev: `--output=${repo}/a`, path: "/../../victim" }],
        ["git_worktree_add", { cwd: repo, path: wt, branch: "--detach" }],
        ["git_worktree_add", { cwd: repo, path: wt, branch: "main", newBranch: "--detach", new_branch: "--detach" }],
      ], /^not a revision: |unknown revision|bad revision/);
      await expectFails(dev, probe, [
        ["scratch_worktree_create", { cwd: repo, sourceBranch: "--detach", name: "x" }],
        ["worktree_create", { cwd: repo, name: "x", kind: "task", base: "--detach" }],
        ["worktree_create", { cwd: repo, name: "x", kind: "task", branch: "--detach" }],
      ], /source ref does not resolve|Not a valid/);
      for (const [refA, refB] of [["", ""], ["HEAD", ""], ["HEAD", "HEAD"]]) {
        const args = { cwd: repo, refA, refB };
        expect((await post(dev, "/api/folder-diff", args)).body.filesChanged).toBe(refB ? 0 : 1);
        expect(probe("folder_diff", args).filesChanged).toBe(refB ? 0 : 1);
      }
    });
    expect(readFileSync(victim, "utf-8")).toBe("precious\n");
    expect(tree(at("arg"))).toEqual(before);
  });

  it.skipIf(process.platform === "win32")("a workspace file is not reached through a link out of the folder", async () => {
    const repo = initRepo(at("ws-link/repo"));
    const file = join(repo, ".gitwand-workspace.json");
    const outside = at("ws-link/outside.json");
    const workspace = { name: "w", repos: [] };
    await withOpened([repo], async (dev, probe) => {
      const write = ["workspace_write", { path: repo, workspace }];
      const read = ["workspace_read", { path: repo }, true];
      symlinkSync(outside, file);
      await expectFails(dev, probe, [write], /through a symlink that does not resolve/);
      expect(existsSync(outside)).toBe(false);
      const text = JSON.stringify({ name: "secret", repos: [] });
      writeFileSync(outside, text);
      await expectFails(dev, probe, [write, read], /outside/);
      expect(readFileSync(outside, "utf-8")).toBe(text);
    });
  });

  it("a worktree is not made in a git folder nor over git's settings", async () => {
    const home = at("dest/home");
    const repo = initRepo(join(home, "repo"));
    const gitDir = join(repo, ".git");
    const before = tree(home);
    await withOpened([repo], async (dev, probe) => {
      const at_ = (path) => [
        ["git_worktree_add", { cwd: repo, path, branch: "main", newBranch: "b", new_branch: "b" }],
        ["worktree_create", { cwd: repo, name: "x", kind: "manual", branch: "b", path }],
      ];
      for (const path of [join(gitDir, "hooks/x"), join(gitDir, "new/deep"), join(repo, ".GIT/x")]) {
        await expectFails(dev, probe, at_(path), /git folder|reserved by Git/);
      }
      for (const path of [".config", ".config/git", ".config/git/x", ".CONFIG/GIT"]) {
        await expectFails(dev, probe, at_(join(home, path)), /^git reads its own settings from \.config/);
      }
      await expectFails(dev, probe, at_("wt"), /must be absolute/);
      await expectFails(dev, probe, at_(`${repo}/../wt`), /`\.\.`/);
      if (process.platform !== "win32") {
        symlinkSync(gitDir, join(home, "way"));
        await expectFails(dev, probe, at_(join(home, "way/hooks/x")), /git folder/);
        unlinkSync(join(home, "way"));
        symlinkSync(join(home, "nowhere"), join(home, "way"));
        await expectFails(dev, probe, at_(join(home, "way/x")), /does not resolve/);
        unlinkSync(join(home, "way"));
      }
      // A scratch is made beside the folder it is asked from.
      await expectFails(dev, probe, [["scratch_worktree_create", { cwd: join(gitDir, "refs") }]], /git folder|reserved by Git/);
      await expectFails(dev, probe, [
        ["git_worktree_remove", { cwd: repo, path: "wt" }],
        ["git_worktree_remove", { cwd: repo, path: "--force" }],
        ["git_worktree_repair", { cwd: repo, paths: ["wt"] }],
      ], /must be absolute/);
      expect(tree(home)).toEqual(before);

      const good = { cwd: repo, path: join(home, "tasks/wt"), branch: "main", newBranch: "ok", new_branch: "ok" };
      expect((await post(dev, "/api/git-worktree-add", good)).status).toBe(200);
      expect(probe("git_worktree_add", { ...good, path: join(home, "tasks/wt2"), newBranch: "ok2" }).branch).toBe("ok2");
      expect((await post(dev, "/api/git-worktree-remove", { cwd: repo, path: good.path })).status).toBe(200);
    }, { HOME: home, USERPROFILE: home });
  });

  it("a folder the repository's settings choose is asked about, and a yes opens no git folder", async () => {
    const home = at("asked/home");
    const repo = initRepo(join(home, "repo"));
    const other = initRepo(at("asked/other"));
    const wt = at("asked/linked/wt");
    git(repo, "worktree", "add", "-q", "-b", "wt", wt);
    const remote = at("asked/remote.git");
    git(box, "clone", "-q", "--bare", other, remote);
    git(repo, "remote", "add", "origin", remote);
    const settings = (dir) => writeFileSync(join(repo, ".gitwandrc"), JSON.stringify({ worktree: { dir } }));
    const create = (args) => ["worktree_create", { cwd: repo, name: "x", kind: "task", ...args }];
    const folder = join(home, "a/b");
    settings("../a/b");
    const before = tree(home);
    await withOpened([repo], async (dev, probe) => {
      const work = { source: { kind: "branch", ref: "origin/main", mode: "work" } };
      const filled = { path: join(folder, "x"), pathFromSettings: true };
      // From a task too, and with another folder confirmed.
      for (const args of [{}, filled, work, { cwd: wt }, { confirmedDir: home }]) {
        await expectFails(dev, probe, [create(args)], new RegExp(`^worktree-dir-unconfirmed: ${folder}$`));
      }
      expect(tree(home)).toEqual(before);

      // A branch to start from is a name, never an option nor a refspec.
      settings("wt");
      git(repo, "branch", "work");
      const start = tree(home);
      const ran = at("asked/ran");
      for (const ref of ["origin/+main:refs/heads/work", `origin/--upload-pack=touch ${ran};`, "--upload-pack=x"]) {
        for (const mode of ["work", "new"]) {
          await expectFails(dev, probe, [create({ source: { kind: "branch", ref, mode } })], /^Not a valid (branch|base)|was not found/);
        }
      }
      expect(existsSync(ran)).toBe(false);
      expect(tree(home)).toEqual(start);

      // The answer is about the usual place only: these stay closed.
      const gitDir = join(repo, ".git");
      for (const [dir, why] of [
        [join(gitDir, "hooks"), /git folder|reserved by Git/],
        [join(other, ".git"), /git folder|reserved by Git/],
        [join(remote, "x"), /git folder/],
        [join(home, ".config"), /^git reads its own settings from \.config/],
        [join(home, ".config/git"), /^git reads its own settings from \.config/],
      ]) {
        settings(dir);
        const state = tree(home);
        await expectFails(dev, probe, [
          create({ confirmedDir: dir, name: "git" }),
          create({ confirmedDir: dir, path: join(dir, "git"), pathFromSettings: true }),
        ], why);
        expect(tree(home), dir).toEqual(state);
      }

      settings("../a/b");
      const yes = { confirmedDir: folder };
      const node = await post(dev, "/api/worktree-create", create({ ...yes, name: "one" })[1]);
      expect([node.status, node.body.path]).toEqual([200, join(folder, "one")]);
      expect(probe(...create({ ...yes, name: "two" })).path).toBe(join(folder, "two"));
      // `..` and links in the setting are resolved first, so they are usable.
      settings("missing/../../beside");
      expect((await post(dev, "/api/worktree-create", create({ name: "three" })[1])).body.path).toBe(join(home, "beside/three"));
      expect(probe(...create({ name: "four" })).path).toBe(join(home, "beside/four"));
    }, { HOME: home, USERPROFILE: home });
  });

  it("a bare repository still takes its worktrees inside its folder", async () => {
    const bare = at("bare-in.git");
    git(box, "clone", "-q", "--bare", initRepo(at("bare-in-src")), bare);
    await withOpened([bare], async (dev, probe) => {
      const add = (name) => ({ cwd: bare, path: join(bare, name), branch: "main", newBranch: name, new_branch: name });
      expect((await post(dev, "/api/git-worktree-add", add("one"))).status).toBe(200);
      expect(probe("git_worktree_add", add("two")).branch).toBe("two");
      await expectFails(dev, probe, [["git_worktree_add", add("hooks/x")]], /git folder/);
    });
  });

  it("the folder of a listing is not a git folder", async () => {
    const repo = initRepo(at("list-git"));
    await withOpened([repo], (dev, probe) =>
      expectFails(dev, probe, [
        ["list_repo_dir", { cwd: join(repo, ".git"), dir: "", includeIgnored: true }],
        ["list_repo_dir", { cwd: join(repo, ".git/hooks"), dir: "", includeIgnored: true }],
      ], /inside the git folder/));
  });
});

describe("parity: the other commands that run programs or write files", () => {
  it("refuse a repository that is not opened, and change nothing", async () => {
    const opened = initRepo(at("other-opened"));
    const cwd = initRepo(at("other-closed/repo"));
    const path = at("other-closed/task");
    git(cwd, "worktree", "add", "-q", "-b", "task", path);
    const hooks = join(cwd, ".git/hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-push"), "#!/bin/sh\n");
    const before = tree(at("other-closed"));
    const head = git(cwd, "rev-parse", "HEAD");
    const error = `repo-not-opened: ${cwd}`;
    await withOpened([opened], async (dev, probe) => {
      await expectRefused(dev, probe, [
        ["git_exec", { cwd, args: ["tag", "-f", "x", "HEAD"] }],
        ["git_diff", { cwd, path: "src/a.txt", staged: false }, true],
        ["git_diff", { cwd, path: "src/", staged: false }, true],
        ["git_hook_list", { cwd }, true],
        ["git_hook_create", { cwd, name: "pre-commit", content: "x" }],
        ["git_hook_toggle", { cwd, name: "pre-push", enabled: false }],
        ["git_hook_delete", { cwd, name: "pre-push" }],
        ["git_add_to_gitignore", { cwd, path: "x" }, false, "/api/git-gitignore"],
        // Not installed on a test machine: a wrong answer must start nothing.
        ["agent_session_launch", { cwd, tool: "windsurf" }],
        ["worktree_stop_processes", { cwd, path, killForeign: false }],
        ["worktree_hooks_trust_set", { cwd, hash: "x" }],
        ["tasks_sync", { cwd, listed: [cwd, path] }],
        ["worktree_agent_lock", { cwd, path, active: true }],
        ["task_rename", { cwd, id: "x", name: "y" }],
        ["task_archive", { cwd, id: "x" }],
        ["task_restore", { cwd, id: "x" }],
        ["task_forget", { cwd, id: "x" }],
        ["task_dismiss_pr", { cwd, id: "x", number: 1 }],
      ], error);
      // No route: a rule runs in the app only.
      expect(refusal(probe, "shell_exec", { cwd, command: "touch made" })).toBe(error);
      expect(probe("shell_exec", { cwd: opened, command: "echo ran" })).toBe("ran\n");
    });
    expect(tree(at("other-closed"))).toEqual(before);
    expect(git(cwd, "rev-parse", "HEAD")).toBe(head);
  });

  it("a diff shows no file the file commands would refuse", async () => {
    const home = initRepo(at("diff-home"));
    writeFileSync(join(home, "secret"), "s\n");
    await withOpened([home], async (dev, probe) => {
      const diff = (path) => ["git_diff", { cwd: home, path, staged: false }, true];
      await expectRefused(dev, probe, [diff("secret")], "not tracked by git in this home-level repository: secret");
      await expectRefused(dev, probe, [diff(".git/config")], "inside the git folder: .git/config");
      writeFileSync(join(home, "src/a.txt"), "changed\n");
      const args = { cwd: home, path: "src/a.txt", staged: "false" };
      const node = await (await dev.fetch(`/api/git-diff?${new URLSearchParams(args)}`)).json();
      expect(node.hunks).toHaveLength(1);
      expect(probe("git_diff", { ...args, staged: false }).hunks).toHaveLength(1);
      // Staged, it is one git tracks.
      git(home, "add", "secret");
      expect(probe("git_diff", { ...args, path: "secret", staged: true }).hunks).toHaveLength(1);
    }, { HOME: home, USERPROFILE: home });
  });

  it.skipIf(process.platform === "win32")("a hook or a .gitignore is not written through a link out of the repository", async () => {
    const repo = initRepo(at("links/repo"));
    const outside = at("links/outside");
    writeFileSync(outside, "precious\n");
    const hooks = join(repo, ".git/hooks");
    mkdirSync(hooks, { recursive: true });
    await withOpened([repo], async (dev, probe) => {
      const hook = ["git_hook_create", { cwd: repo, name: "pre-commit", content: "x" }];
      const ignore = ["git_add_to_gitignore", { cwd: repo, path: "x" }, false, "/api/git-gitignore"];
      symlinkSync(outside, join(hooks, "pre-commit"));
      symlinkSync(outside, join(repo, ".gitignore"));
      await expectFails(dev, probe, [hook, ignore], /escapes cwd/);
      // The first line of a hook is shown, not that of a file elsewhere.
      const list = await (await dev.fetch(`/api/git-hook-list?${new URLSearchParams({ cwd: repo })}`)).json();
      const own = (rows) => rows.find((r) => r.name === "pre-commit").preview;
      expect([own(list), own(probe("git_hook_list", { cwd: repo }))]).toEqual(["", ""]);
      expect(readFileSync(outside, "utf-8")).toBe("precious\n");
      // The link itself may go.
      const off = { cwd: repo, name: "pre-commit", enabled: false };
      expect((await post(dev, "/api/git-hook-toggle", off)).status).toBe(200);
      probe("git_hook_toggle", { ...off, enabled: true });
      expect((await post(dev, "/api/git-hook-delete", off)).status).toBe(200);
      expect(readFileSync(outside, "utf-8")).toBe("precious\n");
      unlinkSync(join(repo, ".gitignore"));

      symlinkSync(at("links/nowhere"), join(hooks, "pre-commit"));
      symlinkSync(at("links/nowhere"), join(repo, ".gitignore"));
      await expectFails(dev, probe, [hook, ignore], /through a symlink that does not resolve/);
      await expectFails(dev, probe, [["git_hook_create", { cwd: repo, name: "", content: "x" }]], /Invalid hook name/);
      expect(existsSync(at("links/nowhere"))).toBe(false);
    });
  });
});

describe("parity: git_exec", () => {
  const PINS = [
    "core.quotePath=false", "diff.noprefix=false", "diff.mnemonicPrefix=false",
    "diff.srcPrefix=a/", "diff.dstPrefix=b/", "diff.submodule=short",
  ].flatMap((pin) => ["-c", pin]);
  const PATCH = ["--no-color", "--no-ext-diff", "--no-textconv"];

  it("runs what the frontend asks for, with the same answer", async () => {
    const repo = initRepo(at("exec/ok"));
    const origin = at("exec/origin.git");
    git(box, "clone", "-q", "--bare", repo, origin);
    git(repo, "remote", "add", "origin", origin);
    git(repo, "fetch", "-q", "origin");
    git(repo, "branch", "-q", "--set-upstream-to=origin/main");
    git(repo, "tag", "v1");
    writeFileSync(join(repo, "src/a.txt"), "changed\n");
    // Every call of `src/` and of `packages/core/src/history`: a new one is
    // added here and to `src-tauri/src/git/exec_allowed.json`.
    const reads = [
      ["--no-optional-locks", "status", "--porcelain", "--branch"],
      ["--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=no"],
      ["status", "--short"],
      ["remote"],
      ["bisect", "log"],
      ["config", "--get", "branch.main.remote"],
      ["config", "--get-all", "remote.origin.fetch"],
      ["describe", "--tags", "--abbrev=0"],
      ["symbolic-ref", "-q", "HEAD"],
      ["merge-base", "HEAD", "HEAD~1"],
      ["merge-base", "--is-ancestor", "v1", "HEAD"],
      ["merge-base", "--fork-point", "@{upstream}", "HEAD"],
      ["reflog", "--format=%h\t%gd\t%gs\t%ct", "-n50"],
      ["reflog", "show", "--format=%H%x09%gs", "refs/heads/main"],
      ["rev-parse", "HEAD"],
      ["rev-parse", "--short", "HEAD"],
      ["rev-parse", "--verify", "-q", "refs/remotes/origin/main"],
      ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
      ["rev-parse", "--symbolic-full-name", "@{upstream}", "@{push}"],
      ["rev-list", "--count", "v1..HEAD"],
      ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
      ["rev-list", "--cherry-pick", "--right-only", "HEAD...@{upstream}"],
      ["for-each-ref", "--contains", "HEAD", "--count=1", "--format=%(refname)", "refs/remotes/origin/"],
      ["for-each-ref", "--format=%(refname)%09%(push:remotename)%09%(push)", "refs/heads/main"],
      ["log", "--reverse", "--format=%h\t%H\t%s", "v1..HEAD"],
      ["log", "--reverse", "--no-merges", "--format=%s", "v1..HEAD"],
      ["log", "HEAD", "--oneline", "--no-decorate", "--max-count=60"],
      ["log", "HEAD", "--max-count=5", "--no-decorate", "--no-color", "--pretty=format:--- %h%n%s%n%b"],
      ["log", "-1", "--format=%h%x09%s", "HEAD"],
      ["log", "--no-color", "HEAD", "--no-merges", "-n", "3", "--format=%H", "--", "src/a.txt"],
      ["log", "--no-color", "-L", "1,1:src/a.txt", "HEAD", "--no-merges", "-n", "5", "--format=%H"],
      ["show", "-s", "--format=%B", "HEAD"],
      ["show", ":2:src/a.txt"],
      [...PINS, "-c", "log.showRoot=true", "-c", "log.diffMerges=first-parent", "show", "--no-show-signature", ...PATCH, "HEAD", "--", "src/a.txt"],
      [...PINS, "diff", ...PATCH],
      [...PINS, "diff", ...PATCH, "--", "src/a.txt"],
      [...PINS, "diff", ...PATCH, "--cached"],
      ["diff", "--cached", "--name-status"],
      ["diff", "HEAD", "--stat", "--no-color"],
      ["diff", "--stat", "--no-color", "origin/main...HEAD"],
      ["blame", "-L", "1,1", "--porcelain", "HEAD", "--", "src/a.txt"],
      ["add", "--", "src/a.txt"],
      ["-c", "sequence.editor=true", "rebase", "--continue"],
      ["rebase", "--skip"],
      ["rebase", "--abort"],
      ["tag", "-f", "v2", "HEAD"],
      ["tag", "-f", "-a", "v2", "HEAD", "-m", "--a message"],
    ];
    const both = async (dev, probe, args) => {
      const node = await post(dev, "/api/git-exec", { cwd: repo, args });
      expect(node.status, args.join(" ")).toBe(200);
      const rust = probe("git_exec", { cwd: repo, args });
      // A moved tag names the one before, which the first call replaced.
      if (args[0] !== "tag") expect(rust.stdout, args.join(" ")).toBe(node.body.stdout);
      expect(rust.exit_code ?? rust.exitCode, args.join(" ")).toBe(node.body.exitCode);
    };
    await withOpened([repo], async (dev, probe) => {
      for (const args of reads) await both(dev, probe, args);
      const exec = async (args) => {
        const node = await post(dev, "/api/git-exec", { cwd: repo, args });
        expect([node.status, node.body.exitCode], `${args} ${node.body.stderr}`).toEqual([200, 0]);
      };
      await exec(["push", "--force", "origin", "refs/tags/v2"]);
      expect(git(origin, "tag")).toContain("v2");
      expect(probe("git_exec", { cwd: repo, args: ["push", "--force", "origin", "refs/tags/v2"] }).stderr).toContain("up-to-date");
      await exec(["commit", "--fixup=HEAD"]);
      await exec(["-c", "sequence.editor=true", "rebase", "--autosquash", "HEAD~1"]);
      await exec(["reset", "--soft", "HEAD~1"]);
      await exec(["reset", "--hard", "HEAD"]);
    });
  });

  it("runs nothing else", async () => {
    const repo = initRepo(at("exec/no"));
    git(repo, "branch", "other");
    const victim = at("exec/victim");
    writeFileSync(victim, "precious\n");
    const planted = at("exec/planted.git");
    git(box, "clone", "-q", "--bare", repo, planted);
    const before = tree(at("exec"));
    const config = readFileSync(join(repo, ".git/config"), "utf-8");
    const ran = at("exec/ran");
    const out = `--output=${victim}`;
    const refused = [
      [],
      ["version"],
      ["gc"],
      ["update-ref", "HEAD", "other"],
      ["clone", planted, at("exec/new")],
      ["difftool", "-x", `touch ${ran}`],
      ["--exec-path"],
      ["-C", at("exec"), "status"],
      ["--git-dir", planted, "log"],
      [`--git-dir=${planted}`, "log"],
      ["--work-tree=/", "status"],
      ["-p", "log"],
      ["-c", `core.fsmonitor=touch ${ran}`, "status"],
      ["-c", "status"],
      ["-c"],
      [`-calias.x=!touch ${ran}`, "x"],
      ["--config-env=core.pager=X", "log"],
      ["diff", out],
      ["diff", "--outp", victim],
      ["diff", "--no-index", "/dev/null", victim],
      ["diff", "/dev/null", victim],
      ["diff", "--", "/dev/null", victim],
      ["diff", "../victim", "src/a.txt"],
      ["diff", "--ext-diff"],
      ["log", out],
      ["log", "-n", "1", out],
      ["log", "-p", out],
      ["show", out, "HEAD"],
      ["show", "HEAD", "-O/x"],
      ["blame", "--contents", victim, "src/a.txt"],
      ["add", "src/a.txt"],
      ["add", "-A"],
      ["add", "--", victim],
      ["bisect", "run", "touch", ran],
      ["bisect", "log", "x"],
      ["commit", "-F", victim],
      ["commit"],
      ["commit", "--fixup=HEAD", "src/a.txt"],
      ["config", "core.fsmonitor", `touch ${ran}`],
      ["config", "--file", victim, "a.b", "c"],
      ["config", "--get", "user.name", "--file", victim],
      ["push", "--force", "origin", "refs/tags/x"],
      ["push", "--force", planted, "refs/tags/x"],
      ["push", "--force"],
      ["push", `--receive-pack=touch ${ran}`, "origin", "refs/tags/x"],
      ["push", "--force", "origin", "refs/tags/x:refs/heads/main"],
      ["push", "--force", "origin", "main"],
      ["rebase", "--exec", `touch ${ran}`, "HEAD"],
      ["rebase", "-x", `touch ${ran}`, "HEAD"],
      ["rebase", "other"],
      ["reflog", "expire", "--all"],
      ["reflog", "delete", "HEAD@{0}"],
      ["remote", "add", "x", planted],
      ["reset", "other"],
      ["reset", "--hard", "HEAD", "--", "src/a.txt"],
      ["symbolic-ref", "-q", "HEAD", "refs/heads/other"],
      ["tag", "-d", "x"],
      ["tag", "-f", "-F", victim, "x"],
    ];
    await withOpened([repo], async (dev, probe) => {
      for (const args of refused) {
        const node = await post(dev, "/api/git-exec", { cwd: repo, args });
        const what = JSON.stringify(args);
        expect(node.status, what).toBe(400);
        expect(node.body.error, what).toMatch(/^(not allowed through git_exec: |No arguments provided$)/);
        expect(refusal(probe, "git_exec", { cwd: repo, args }), what).toBe(node.body.error);
      }
    });
    expect(readFileSync(victim, "utf-8")).toBe("precious\n");
    expect(readFileSync(join(repo, ".git/config"), "utf-8")).toBe(config);
    expect(git(repo, "symbolic-ref", "HEAD").trim()).toBe("refs/heads/main");
    expect(tree(at("exec"))).toEqual(before);
  });
});

describe("parity: workspace files", () => {
  it("only in a folder opened for one, and no folder is created", async () => {
    const dir = at("ws-dir");
    mkdirSync(join(dir, "below"), { recursive: true });
    const workspace = { name: "w", repos: [] };
    await withOpened([], async (dev, probe) => {
      const write = (path) => ["workspace_write", { path, workspace }];
      await expectRefused(dev, probe, [write(dir), ["workspace_read", { path: dir }, true]], `repo-not-opened: ${dir}`);
      const absent = at("ws-absent");
      expect(refusal(probe, ...write(absent))).toMatch(/^cwd does not resolve: /);
      const res = await post(dev, "/api/workspace-write", write(absent)[1]);
      expect([res.status, res.body.error]).toEqual([400, expect.stringMatching(/^cwd does not resolve: /)]);
      expect(existsSync(absent)).toBe(false);

      await post(dev, "/api/repo-open", { purpose: "workspace-dir", path: dir });
      expect((await post(dev, "/api/workspace-write", write(dir)[1])).status).toBe(200);
      const below = await post(dev, "/api/workspace-write", write(join(dir, "below"))[1]);
      expect(below.body.error).toBe(`repo-not-opened: ${join(dir, "below")}`);
      expect((await post(dev, "/api/read-file", { cwd: dir, path: ".gitwand-workspace.json" })).status).toBe(400);
    });
    expect(tree(dir)).toEqual([".gitwand-workspace.json", "below"]);
  });
});

describe.skipIf(process.platform === "win32")("Rust: programs and files outside the repositories", () => {
  /** A command that writes `marker` with its argument. */
  function script(marker) {
    const file = `${marker}.sh`;
    writeFileSync(file, `#!/bin/sh\nprintf '%s' "$1" > '${marker}.tmp' && mv '${marker}.tmp' '${marker}'\n`, { mode: 0o755 });
    return file;
  }

  it("starts the editor on a file of an opened repository only", async () => {
    const repo = initRepo(at("editor"));
    const closed = initRepo(at("editor-closed"));
    writeFileSync(at("outside.txt"), "x");
    const marker = at("editor-ran");
    const editor = script(marker);
    await withOpened([repo], async (_dev, probe) => {
      expect(refusal(probe, "open_in_editor", { cwd: closed, path: "src/a.txt", editor })).toBe(`repo-not-opened: ${closed}`);
      for (const path of ["../outside.txt", at("outside.txt")]) {
        expect(refusal(probe, "open_in_editor", { cwd: repo, path, editor })).toMatch(/escapes/);
      }
      expect(refusal(probe, "open_in_editor", { cwd: repo, path: ".git/config", editor })).toBe("inside the git folder: .git/config");
      probe("open_in_editor", { cwd: repo, path: "src/a.txt", editor });
      await expect.poll(() => existsSync(marker), { timeout: 10_000 }).toBe(true);
    });
    // Its only argument, and no refused call ran it before.
    expect(readFileSync(marker, "utf-8")).toBe(join(repo, "src/a.txt"));
  });

  it("reads and writes only the MCP files it lists", async () => {
    const home = at("mcp-home");
    mkdirSync(home);
    const other = join(home, "other.json");
    writeFileSync(other, '{"mcpServers":{"a":{}}}');
    await withOpened([], async (_dev, probe) => {
      const known = probe("mcp_detect_configs").find((c) => c.path.endsWith(".cursor/mcp.json"));
      expect(known).toMatchObject({ path: join(home, ".cursor/mcp.json"), exists: false });
      const install = (configPaths) => ({ serverKey: "g", serverJson: '{"command":"g"}', configPaths });
      for (const [command, args] of [
        ["mcp_read_config", { path: other }],
        ["mcp_read_config", { path: join(home, ".cursor/../other.json") }],
        // One wrong path among good ones: nothing is written.
        ["mcp_install_server", install([known.path, other])],
        ["mcp_uninstall_server", { serverKey: "a", configPaths: [known.path, other] }],
      ]) {
        expect(refusal(probe, command, args), command).toMatch(/^not an MCP configuration file GitWand knows: /);
      }
      expect(readFileSync(other, "utf-8")).toBe('{"mcpServers":{"a":{}}}');
      expect(existsSync(known.path)).toBe(false);
      // Known, though it does not exist yet.
      expect(probe("mcp_read_config", { path: known.path })).toBe("{}");
      probe("mcp_install_server", install([known.path]));
      expect(probe("mcp_read_config", { path: known.path })).toBe('{"g":{"command":"g"}}');
      probe("mcp_uninstall_server", { serverKey: "g", configPaths: [known.path] });
      expect(probe("mcp_read_config", { path: known.path })).toBe("{}");
    }, { HOME: home });
  });
});

describe("devRepoRegistry", () => {
  const registry = (seed = [], home = at("no-home")) => createRepoRegistry({ seed, home });

  /** The exact message `fn` throws. */
  function message(fn) {
    try { fn(); } catch (e) { return e.message; }
    throw new Error("nothing was thrown");
  }

  it("requireOpened throws the backend's strings", () => {
    const repo = initRepo(at("strings"));
    const r = registry();
    expect(message(() => r.requireOpened(repo))).toBe(`repo-not-opened: ${repo}`);
    expect(() => r.requireOpened(at("absent"))).toThrow(/^cwd does not resolve: /);
    expect(message(() => r.requireOpened(" "))).toBe("cwd must not be empty");
    expect(message(() => r.requireOpened("a"))).toBe("cwd must be absolute (got: a)");
    r.register(repo, "repo", "dialog");
    expect(r.requireOpened(join(repo, "src"))).toMatchObject({ path: join(repo, "src"), how: "inside" });
    expect(message(() => r.requireOpened(join(repo, "src/a.txt")))).toBe("not a directory");
  });

  it("migration runs once, with at most 25 paths, and leaves out what it cannot open", () => {
    const home = initRepo(at("mig-home"));
    const repo = initRepo(at("mig"));
    const odd = initRepo(at("mig\u202ex"));
    const r = registry([], home);
    expect(() => r.admitListed("migration", { paths: Array(26).fill(repo) })).toThrow(/^too many folders: 26/);
    expect(() => r.admitListed("migration", { dir: repo })).toThrow("migration takes paths");
    expect(() => r.admitListed("other", { paths: [] })).toThrow("unknown reason: other");
    const src = join(repo, "src");
    expect(r.admitListed("migration", { paths: [home, src, odd, at("absent"), repo] })).toEqual({
      admitted: [src, repo],
      leftOut: [home, odd, at("absent")],
      noAnswer: [],
      remaining: 0,
      sessionOnly: null,
    });
    expect(r.list().map((e) => [e.path, e.via])).toEqual([[repo, "migration"]]);
    expect(() => r.admitListed("migration", { paths: [] })).toThrow(/already asked/);
  });

  it("a clone never lands in a git folder", () => {
    const repo = initRepo(at("dest-repo"));
    const bare = at("dest-bare");
    git(box, "init", "-q", "--bare", bare);
    const checkout = join(bare, "main");
    git(repo, "push", "-q", bare, "main");
    git(bare, "worktree", "add", "-q", checkout, "main");
    const r = registry();
    const objects = join(repo, ".git/objects");
    for (const parent of [box, bare, objects, checkout]) r.pickParent(parent);
    const refusal = (parent, name) => message(() => r.cloneDestination(`${parent}/${name}`));
    expect(refusal(bare, "new")).toMatch(/inside a git folder/);
    expect(refusal(objects, "new")).toMatch(/reserved by Git/);
    for (const name of [".git/", ".git/sub", ".g\u200cit", "\ufeff.git", ".git::$INDEX_ALLOCATION"]) {
      expect(refusal(box, name), name).toMatch(/reserved by Git/);
    }
    // A worktree checked out inside a bare repository is not git's own.
    expect(r.cloneDestination(join(checkout, "new"))).toBe(join(checkout, "new"));
    for (const name of [".github", "x.git", "git~10"]) {
      expect(r.cloneDestination(at(name))).toBe(at(name));
    }
  });

  it("knows the names git could take for its own folder", () => {
    // The same cases as `git_folder_names` in `commands/ops.rs`.
    for (const name of [
      ".git", ".GIT", ".Git", ".git.", ".git ", ".git. .", "git~1", "GIT~1",
      ".git::$INDEX_ALLOCATION", ".git:x", ".g\u200cit", "\ufeff.git",
    ]) {
      expect(isGitFolderName(name), name).toBe(true);
    }
    for (const name of ["git", ".github", ".gitignore", "repo.git", "git~2", "my.git", ".gitwand", "", "."]) {
      expect(isGitFolderName(name), name).toBe(false);
    }
  });

  it("a clone in the home folder is not its .config", () => {
    const home = at("clone-home");
    mkdirSync(home);
    const [onHome, elsewhere] = [registry([], home), registry()];
    for (const r of [onHome, elsewhere]) r.pickParent(home);
    for (const name of [".config", ".CONFIG", ".Config.", ".config ", ".config:x", "config~1", ".con\u200cfig", ".con\ufb01g"]) {
      const dest = join(home, name);
      expect(message(() => onHome.cloneDestination(dest)), name).toMatch(/\.config in the home folder/);
      expect(elsewhere.cloneDestination(dest)).toBe(dest);
    }
    // Git reads `~/.config/git/config` too.
    mkdirSync(join(home, ".config"));
    for (const r of [onHome, elsewhere]) r.pickParent(join(home, ".config"));
    for (const name of ["git", "GIT", "Git.", "git ", "git:x", "g\u200cit"]) {
      const dest = join(home, ".config", name);
      expect(message(() => onHome.cloneDestination(dest)), name).toMatch(/^git reads its own settings from \.config/);
      expect(elsewhere.cloneDestination(dest)).toBe(dest);
    }
    for (const name of ["nvim", "gitui", ".config"]) {
      const dest = join(home, ".config", name);
      expect(onHome.cloneDestination(dest)).toBe(dest);
    }
    for (const name of [".dotfiles", ".emacs.d", "config", ".config2"]) {
      expect(onHome.cloneDestination(join(home, name))).toBe(join(home, name));
    }
  });

  it("registers a clone only where it was made", () => {
    const r = registry();
    const parent = at("moved-parent");
    mkdirSync(parent);
    if (process.platform !== "win32") {
      symlinkSync(initRepo(at("moved-other")), join(parent, "clone"));
      r.registerClone(join(parent, "clone"));
      initRepo(at("moved-elsewhere/new"));
      symlinkSync(at("moved-elsewhere"), at("moved-link"));
      r.registerClone(at("moved-link/new"));
      expect(r.list()).toEqual([]);
    }
    const made = initRepo(join(parent, "New"));
    r.registerClone(made);
    // Another spelling of the same folder, where the disk accepts it.
    if (existsSync(join(parent, "new"))) r.registerClone(join(parent, "new"));
    expect(r.list().map((e) => e.path)).toEqual([made]);
  });

  it("a blank or zero-width character is never opened from a list", () => {
    const r = registry();
    const odd = [
      ..."\u200b\u200c\u200d\u2060\ufeff\u00ad\u2800\u3164\u034f\u115f\u1160\u180b\u180f\u2061\u2064\u206a\u206f\uffa0\u{e0041}\u{e007f}",
    ].map((c, i) => initRepo(at(`odd${i}${c}x`)));
    expect(r.admitListed("migration", { paths: odd })).toMatchObject({ admitted: [], leftOut: odd });
  });

  it("estimates the lines of a path like the backend", () => {
    // The same cases as in `commands/repo_registry.rs`.
    for (const [path, lines] of [
      ["a".repeat(50), 1],
      ["a".repeat(51), 2],
      ["é".repeat(50), 1],
      ["仓".repeat(25), 1],
      ["仓".repeat(26), 2],
      ["a".repeat(200), 4],
      ["a".repeat(201), 5],
    ]) {
      expect(linesOf(path), path).toBe(lines);
    }
    const long = initRepo(join(at("b".repeat(100)), "c".repeat(100)));
    expect(registry().admitListed("migration", { paths: [long] }).leftOut).toEqual([long]);
  });

  it("a workspace file is read from an opened workspace folder, 12 lines at a time", () => {
    const dir = at("ws");
    mkdirSync(dir);
    const repos = Array.from({ length: 27 }, (_, i) => {
      const p = join(dir, `r${i}`);
      mkdirSync(p);
      git(p, "init", "-q");
      return p;
    });
    writeFileSync(
      join(dir, ".gitwand-workspace.json"),
      JSON.stringify({ name: "w", repos: repos.map((path) => ({ path, name: "x" })) }),
    );
    const r = registry();
    const ask = () => r.admitListed("workspace-file", { dir });
    expect(message(ask)).toBe(`repo-not-opened: ${dir}`);
    r.register(dir, "workspace-dir", "dialog");
    expect(() => r.admitListed("workspace-file", { dir, paths: repos })).toThrow("workspace-file takes dir");
    for (let opened = 0; opened < repos.length; ) {
      let lines = 0;
      while (opened < repos.length && (lines += linesOf(repos[opened])) <= 12) opened++;
      expect(ask()).toMatchObject({
        admitted: repos.slice(0, opened),
        leftOut: [],
        noAnswer: [],
        remaining: repos.length - opened,
      });
    }
  });

  it("a list leaves out a worktree on the home directory, the picker opens it", () => {
    const dot = initRepo(at("list-dot"));
    const home = at("list-home");
    git(dot, "worktree", "add", "-q", home);
    const r = registry([], home);
    expect(r.admitListed("migration", { paths: [home] }).leftOut).toEqual([home]);
    expect(r.open("repo", home).registered).toBe(true);
    expect(r.requireOpened(home)).toMatchObject({ how: "linked-worktree", entry: { broad: true } });
    // The entry itself is not home-level.
    expect(r.list()[0]).toMatchObject({ path: dot, broad: false });
  });

  it("opens a submodule's worktree by its own folder", () => {
    const repo = initRepo(at("sup"));
    git(repo, "submodule", "add", "-q", initRepo(at("sup-lib")), "sub");
    const wt = at("sup-sub-wt");
    git(join(repo, "sub"), "worktree", "add", "-q", wt);
    const r = registry();
    expect(r.open("repo", wt).registered).toBe(true);
    expect(r.list().map((e) => e.path)).toEqual([wt]);
  });
});
