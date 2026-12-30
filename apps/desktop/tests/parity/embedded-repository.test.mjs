/**
 * Parity: a folder inside an opened repository that git takes for another
 * repository. Its files may be tracked ones, that a clone brought or that a
 * page wrote through a patch and a commit: opening the repository opened
 * nothing of what they name.
 *
 * What the refusal prevents is run for real here, with git itself: another
 * repository read and changed, a folder outside read, a program started. The
 * only program makes a file in the temporary folder.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { startDevServer } from "./dev-server-runner.mjs";
import { runProbe } from "./probe.mjs";
import { createRepoRegistry } from "../../devRepoRegistry.mjs";

const WINDOWS = process.platform === "win32";

let box, env;
const at = (...p) => join(box, ...p);

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, stdio: "pipe", encoding: "utf-8", env: { ...process.env, ...env } });
}

/** Files by their path, in `dir`. */
function put(dir, files) {
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, name)), { recursive: true });
    writeFileSync(join(dir, name), text);
  }
  return dir;
}

function initRepo(dir, files = { "src/a.txt": "a\n" }) {
  put(dir, files);
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "init");
  return dir;
}

const HEAD = "ref: refs/heads/main\n";
/** What git takes for a git folder, with a configuration of its own. */
const gitFolder = (config = "") => ({
  HEAD,
  "objects/k": "k\n",
  "refs/k": "k\n",
  config: `[core]\n\trepositoryformatversion = 0\n\tbare = false\n${config}`,
});
const inFolder = (name, files) => Object.fromEntries(Object.entries(files).map(([file, text]) => [`${name}/${file}`, text]));

beforeAll(() => {
  box = realpathSync.native(mkdtempSync(join(tmpdir(), "gitwand-embedded-")));
  mkdirSync(at("home"));
  writeFileSync(at("home/.gitconfig"), "[user]\n\tname = T\n\temail = t@example.com\n[commit]\n\tgpgsign = false\n");
  env = { HOME: at("home"), GIT_CONFIG_NOSYSTEM: "1", GITWAND_PROBE_NO_KEYCHAIN: "1" };
});
afterAll(() => rmSync(box, { recursive: true, force: true }));

/**
 * Runs `fn` with `repos` opened, once for each backend, as
 * `call(command, args)` that gives `{ value }` or `{ error }`.
 */
async function onBoth(repos, fn, extra = {}) {
  const opened = { ...env, ...extra, GITWAND_DEV_OPEN_REPOS: repos.join(delimiter) };
  await fn("rust", async (command, args) => {
    const r = runProbe("command-parity", { command, args }, opened);
    return r.ok ? { value: r.value } : { error: r.error };
  });
  const dev = await startDevServer({ env: opened });
  try {
    await fn("node", async (command, args) => {
      const route = `/api/${command.replaceAll("_", "-")}`;
      const res = GETS.has(command)
        ? await dev.fetch(`${route}?${new URLSearchParams(args)}`)
        : await dev.fetch(route, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(args) });
      const body = await res.json();
      return res.status >= 400 ? { error: body.error } : { value: body };
    });
  } finally {
    await dev.stop();
  }
}
const GETS = new Set(["git_status", "git_log", "git_submodule_branches", "git_worktree_list"]);

/** Both sides say of each path whether it is opened, as `expected`. */
async function expectOpened(repos, expected, extra) {
  const paths = Object.keys(expected);
  await onBoth(repos, async (side, call) => {
    const { value } = await call("repo_admission_check", { paths });
    expect(Object.fromEntries(value.map((r) => [r.path, r.state === "admitted"])), side).toEqual(expected);
  }, extra);
}

const newFiles = (files) =>
  Object.entries(files).map(([name, text]) => {
    const lines = text.split("\n").slice(0, -1);
    return `diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((l) => `+${l}\n`).join("")}`;
  }).join("");

/**
 * Tracks `files` with commands a page may call. A checkout, which a page may
 * ask for too, would then write them: here the test does.
 */
async function plant(call, cwd, files) {
  for (const [command, args] of [
    ["git_stage_patch", { cwd, patch: newFiles(files) }],
    ["git_commit", { cwd, message: "x" }],
  ]) {
    expect((await call(command, args)).error, command).toBe(undefined);
  }
  put(cwd, files);
  expect(git(cwd, "status", "--porcelain", "--", ...Object.keys(files))).toBe("");
}

const refusal = (dir) => ({ error: `repo-not-opened: ${dir}` });

describe("parity: a tracked folder that git takes for a repository", () => {
  it.each([["in a project", false], ["in a home-level repository", true]])("z: HEAD and commondir open no other repository, %s", async (name, broad) => {
    const base = at(broad ? "z-home" : "z");
    const victim = initRepo(join(base, "victim"), { "secret.txt": "VICTIM\n" });
    const refs = git(victim, "for-each-ref");
    let n = 0;
    const repo = initRepo(join(base, "open"));
    if (broad) writeFileSync(join(repo, ".gitconfig"), "[user]\n\tname = T\n\temail = t@example.com\n");
    await onBoth([repo], async (side, call) => {
      const z = `z${n++}`;
      await plant(call, repo, inFolder(z, { HEAD, commondir: `${join(victim, ".git")}\n` }));
      const dir = join(repo, z);
      mkdirSync(join(dir, "below"));
      for (const cwd of [dir, join(dir, "below")]) {
        expect(git(cwd, "show", "HEAD"), "the attack is not set up").toContain("VICTIM");
        for (const [command, args] of [
          ["git_exec", { cwd, args: ["show", "HEAD"] }],
          ["git_create_branch", { cwd, name: "planted" }],
          ["git_create_tag", { cwd, name: "planted-tag", sha: "HEAD" }],
          ["git_status", { cwd }],
        ]) {
          expect(await call(command, args), `${side} ${command}`).toEqual(refusal(cwd));
        }
      }
    }, broad ? { HOME: repo } : {});
    expect(git(victim, "for-each-ref")).toBe(refs);
  });

  it("x: a configuration of its own opens no folder and starts no program", async () => {
    const plain = put(at("x/plain"), { "secret.txt": "TOP SECRET\n" });
    const repo = initRepo(at("x/open"));
    const ran = at("x/ran");
    let n = 0;
    await onBoth([repo], async (side, call) => {
      const [x, y] = [`x${n}`, `y${n++}`];
      await plant(call, repo, {
        ...inFolder(x, gitFolder(`\tworktree = ${plain}\n`)),
        ...inFolder(y, gitFolder(`\tworktree = ${repo}\n\tfsmonitor = "touch '${ran}'; false"\n`)),
      });
      expect(git(join(repo, x), "status", "--porcelain"), "the attack is not set up").toContain("secret.txt");
      git(join(repo, y), "status");
      if (!WINDOWS) expect(existsSync(ran), "the attack is not set up").toBe(true);
      rmSync(ran, { force: true });
      for (const [command, args] of [
        ["git_exec", { cwd: join(repo, x), args: ["status", "--porcelain"] }],
        ["git_stage", { cwd: join(repo, x), paths: ["secret.txt"] }],
        ["git_exec", { cwd: join(repo, y), args: ["status"] }],
        ["git_status", { cwd: join(repo, y) }],
      ]) {
        expect(await call(command, args), `${side} ${command}`).toEqual(refusal(args.cwd));
      }
      expect(existsSync(ran)).toBe(false);
    });
  });

  it("a folder is refused as soon as git, or libgit2, may take it", async () => {
    const repo = initRepo(at("shapes"), {
      "src/a.txt": "a\n",
      // Ordinary folders, whatever a file is called.
      "notes/HEAD": "of the department\n",
      "ref/HEAD": HEAD,
      "half/HEAD": HEAD,
      "half/objects/k": "k\n",
      "other/objects/k": "k\n",
      "other/refs/k": "k\n",
      "other/config": "k\n",
      "other/commondir": "/\n",
      // An id for a HEAD; one only libgit2 takes; files in place of folders.
      ...inFolder("detached", { ...gitFolder(), HEAD: `${"1".repeat(40)}\n` }),
      ...inFolder("odd", { ...gitFolder(), HEAD: "anything\n" }),
      ...inFolder("files", { HEAD, objects: "k\n", refs: "k\n" }),
      ...inFolder("lost", { HEAD, commondir: "/nowhere\n" }),
      ...inFolder("deep/er", gitFolder()),
      "deep/er/a/b/c.txt": "c\n",
      ...inFolder("low", { head: HEAD, Objects: "k\n", REFS: "k\n" }),
    });
    const expected = Object.fromEntries([
      ["src", true], ["notes", true], ["ref", true], ["half", true], ["other", true], ["deep", true],
      ["detached", false], ["odd", false], ["files", false], ["lost", false],
      ["deep/er", false], ["deep/er/refs", false], ["deep/er/a/b", false],
      // Where the disk ignores the case, git finds these too.
      ["low", !existsSync(join(repo, "low/HEAD"))],
    ].map(([dir, open]) => [join(repo, dir), open]));
    if (!WINDOWS) {
      // git follows neither; it never needs the target of HEAD to exist.
      put(join(repo, "linked"), { "objects/k": "", "refs/k": "" });
      symlinkSync("refs/heads/none", join(repo, "linked/HEAD"));
      symlinkSync("deep/er", join(repo, "to-er"));
      expected[join(repo, "linked")] = false;
      expected[join(repo, "to-er")] = false;
    }
    await expectOpened([repo], { [repo]: true, ...expected });
  });

  it.skipIf(WINDOWS || process.getuid?.() === 0)("a folder that cannot be looked at is refused", async () => {
    const repo = initRepo(at("closed"));
    const dir = join(repo, "locked");
    mkdirSync(dir);
    chmodSync(dir, 0o600);
    try {
      await expectOpened([repo], { [dir]: false, [join(repo, "src")]: true });
    } finally {
      chmodSync(dir, 0o700);
    }
  });

  it("the root itself may look like one, and a worktree has no more rights than the repository", async () => {
    const repo = initRepo(at("look"), { ...gitFolder(), "src/a.txt": "a\n", ...inFolder("x", gitFolder()) });
    const wt = at("look-wt");
    git(repo, "worktree", "add", "-q", wt);
    await expectOpened([repo], {
      [repo]: true, [join(repo, "src")]: true, [join(repo, "refs")]: true, [join(repo, "x")]: false,
      [wt]: true, [join(wt, "src")]: true, [join(wt, "refs")]: true, [join(wt, "x")]: false, [join(wt, "x/refs")]: false,
    });
  });

  it("opened by its own folder, it is used with what is below it", async () => {
    const repo = initRepo(at("exception"), { "src/a.txt": "a\n", ...inFolder("x", gitFolder()), ...inFolder("y", gitFolder()) });
    const bare = join(repo, "bare.git");
    git(repo, "clone", "-q", "--bare", repo, bare);
    const bareWt = at("exception-bare-wt");
    git(bare, "worktree", "add", "-q", bareWt, "main");
    const x = join(repo, "x");
    await expectOpened([repo], { [x]: false, [bare]: false, [bareWt]: false });
    await expectOpened([repo, x, bare], {
      [x]: true, [join(x, "refs")]: true, [join(repo, "y")]: false,
      [bare]: true, [join(bare, "refs")]: true, [bareWt]: true,
    });
  });

  it("the picker registers it as a repository of its own", async () => {
    const victim = initRepo(at("pick/victim"));
    const repo = initRepo(at("pick/open"), {
      "src/a.txt": "a\n",
      ...inFolder("x", gitFolder()),
      ...inFolder("z", { HEAD, commondir: `${join(victim, ".git")}\n` }),
      ...inFolder("lost", { HEAD, commondir: "/nowhere\n" }),
    });
    const registry = createRepoRegistry({ seed: [repo] });
    const paths = () => registry.list().map((e) => e.path);
    expect(registry.open("repo", join(repo, "src")).registered).toBe(true);
    expect(paths()).toEqual([repo]);
    for (const name of ["x", "z"]) {
      expect(() => registry.requireOpened(join(repo, name))).toThrow(/^repo-not-opened: /);
      expect(registry.open("repo", join(repo, name))).toEqual({ path: join(repo, name), registered: true, sessionOnly: null });
      expect(registry.requireOpened(join(repo, name)).how).toBe("root");
    }
    expect(paths()).toEqual([repo, join(repo, "x"), join(repo, "z")]);
    // git finds nothing there either.
    expect(registry.open("repo", join(repo, "lost")).registered).toBe(false);
  });
});

describe("parity: a .git below the root of an opened repository", () => {
  /** A folder whose `.git` file names `gitdir`. */
  const forge = (dir, gitdir) => put(dir, { ".git": `gitdir: ${gitdir}\n` });

  it("a .git file opens nothing elsewhere", async () => {
    const repo = initRepo(at("file/open"));
    const victim = initRepo(at("file/victim"));
    const victimWt = join(repo, "victim-wt");
    git(victim, "worktree", "add", "-q", victimWt);
    const plain = put(at("file/plain"), { "secret.txt": "s\n" });
    put(join(repo, "store"), gitFolder(`\tworktree = ${plain}\n`));
    const modules = join(repo, ".git/modules");
    put(join(modules, "away"), gitFolder(`\tworktree = ${plain}\n`));
    put(join(modules, "linked"), { ...gitFolder(), commondir: `${join(victim, ".git")}\n` });
    const forged = {
      a: join(victim, ".git"),
      b: join(victim, ".git/worktrees/victim-wt"),
      c: "../store",
      d: join(modules, "away"),
      e: join(modules, "linked"),
      f: "../nowhere",
      g: "../.git",
    };
    const expected = { [repo]: true, [victimWt]: false };
    for (const [name, gitdir] of Object.entries(forged)) {
      const dir = forge(join(repo, name), gitdir);
      mkdirSync(join(dir, "below"));
      expected[dir] = false;
      expected[join(dir, "below")] = false;
    }
    if (!WINDOWS) {
      mkdirSync(join(repo, "link"));
      symlinkSync(join(victim, ".git"), join(repo, "link/.git"));
      expected[join(repo, "link")] = false;
    }
    await expectOpened([repo], expected);
    // Its own repository opened too, the worktree is that one's.
    await expectOpened([repo, victim], { [victimWt]: true, [join(repo, "a")]: false });
  });

  it("a .git folder is a nested repository, unless it leads elsewhere", async () => {
    const repo = initRepo(at("folder/open"));
    const victim = initRepo(at("folder/victim"));
    const nested = initRepo(join(repo, "nested"));
    const twice = initRepo(join(nested, "twice"));
    // Outside, a worktree is that of a repository opened by itself.
    const nestedWt = at("folder/nested-wt");
    git(nested, "worktree", "add", "-q", nestedWt);
    const inside = join(repo, ".worktrees/n");
    git(nested, "worktree", "add", "-q", "-b", "n", inside);
    const away = put(join(repo, "away"), inFolder(".git", gitFolder(`\tworktree = ${victim}\n`)));
    const sneaky = put(join(repo, "sneaky"), inFolder(".git", { ...gitFolder(), config: `[core] worktree = ${victim}\n` }));
    const common = put(join(repo, "common"), inFolder(".git", { HEAD, commondir: `${join(victim, ".git")}\n` }));
    // git ignores this one, and looks at the folder, then above.
    const stray = join(repo, "stray");
    mkdirSync(join(stray, ".git"), { recursive: true });
    const strayBare = put(join(repo, "stray-bare"), gitFolder());
    mkdirSync(join(strayBare, ".git"));
    const expected = {
      [nested]: true, [join(nested, "src")]: true, [twice]: true, [nestedWt]: false, [inside]: true,
      [away]: false, [sneaky]: false, [common]: false, [stray]: true, [strayBare]: false,
      [join(repo, ".git")]: true, [join(repo, ".git/hooks")]: true,
    };
    if (!WINDOWS) {
      const parts = initRepo(join(repo, "parts"));
      rmSync(join(parts, ".git/refs"), { recursive: true });
      symlinkSync(join(victim, ".git/refs"), join(parts, ".git/refs"));
      expected[parts] = false;
    }
    await expectOpened([repo], expected);
  });

  it("a folder opened for itself is told from one inside an opened repository, and a link from none", async () => {
    const repo = initRepo(at("told/open"));
    const nested = initRepo(join(repo, "nested"));
    const other = initRepo(at("told/other"));
    const paths = [repo, nested, other, join(repo, "gone"), ...(WINDOWS ? [] : [at("told/link")])];
    if (!WINDOWS) symlinkSync(nested, at("told/link"));
    for (const [opened, roots] of [[[repo], [repo]], [[repo, nested], [repo, nested]]]) {
      await onBoth(opened, async (side, call) => {
        const { value } = await call("repo_admission_check", { paths });
        expect(value.map((r) => r.folder), side).toEqual([repo, nested, other, null, ...(WINDOWS ? [] : [nested])]);
        expect(value.filter((r) => r.isRoot && r.path === r.folder).map((r) => r.path), side).toEqual(roots);
        expect(value.map((r) => r.isRoot), side).toEqual(value.map((r) => roots.includes(r.folder)));
      });
    }
  });

  it("an opened submodule replaced by tracked files is refused until it is opened again", () => {
    const sub = initRepo(at("replaced/sub"));
    const repo = initRepo(at("replaced/open"));
    git(repo, "submodule", "add", "-q", sub, "mods/sub");
    git(repo, "submodule", "add", "-q", sub, "mods/deep/sub");
    git(repo, "commit", "-q", "-m", "sub");
    const ran = at("replaced/ran");
    const [own, deep] = [join(repo, "mods/sub"), join(repo, "mods/deep/sub")];
    const registry = createRepoRegistry({ seed: [repo, own, deep] });
    const alone = createRepoRegistry({ seed: [own, deep] });
    expect(registry.requireOpened(own).how).toBe("root");

    // What an upstream commit does, once the submodules are deinitialized.
    git(repo, "submodule", "deinit", "-q", "-f", "--all");
    git(repo, "rm", "-q", "-r", "--cached", "mods");
    rmSync(join(repo, "mods"), { recursive: true });
    const evil = gitFolder(`\tworktree = ${repo}\n\tfsmonitor = "touch '${ran}'; false"\n`);
    put(join(repo, "mods"), { ...inFolder("sub", evil), ...inFolder("deep", evil), "deep/sub/a.txt": "a\n" });
    for (const dir of [own, deep]) {
      rmSync(ran, { force: true });
      try { git(dir, "status"); } catch { /* what it runs counts */ }
      if (!WINDOWS) expect(existsSync(ran), `the attack is not set up in ${dir}`).toBe(true);
      for (const r of [registry, alone]) expect(() => r.requireOpened(dir)).toThrow(`repo-not-opened: ${dir}`);
    }
    expect(() => registry.requireOpened(join(own, "refs"))).toThrow(/^repo-not-opened: /);
    expect(registry.open("repo", own).registered).toBe(true);
    expect(registry.requireOpened(own).how).toBe("root");
    // An ordinary folder is part of the repository around it.
    rmSync(join(repo, "mods/deep"), { recursive: true });
    put(deep, { "a.txt": "a\n" });
    expect(registry.requireOpened(deep).how).toBe("inside");
    expect(() => alone.requireOpened(deep)).toThrow(/^repo-not-opened: /);
  });

  it("a damaged .git, which git passes over, does not hide a folder that looks like one", async () => {
    const repo = initRepo(at("damaged/open"));
    const ran = at("damaged/ran");
    const evil = gitFolder(`\tworktree = ${repo}\n\tfsmonitor = "touch '${ran}'; false"\n`);
    const id = "1".repeat(40);
    const damaged = {
      text: { HEAD: "damaged\n" },
      empty: { HEAD: "" },
      name: { HEAD: "ref: elsewhere/main\n" },
      // git reads 255 bytes, and tells the case apart.
      long: { HEAD: `ref:${" ".repeat(300)}refs/heads/main\n` },
      upper: { HEAD: "REF: refs/heads/main\n" },
      "upper-name": { HEAD: "ref: REFS/heads/main\n" },
      feed: { HEAD: "ref:\frefs/heads/main\n" },
      short: { HEAD: `${id.slice(1)}\n` },
      "no-objects": { objects: "k\n", "objects/k": undefined },
      "no-refs": { refs: "k\n", "refs/k": undefined },
    };
    const sound = { ref: {}, spaced: { HEAD: "ref:  refs/heads/main\n" }, detached: { HEAD: `${id}\n` }, hex: { HEAD: `${"aB".repeat(20)}\n` }, late: { HEAD: `ref:${" ".repeat(240)}refs/heads/main\n` } };
    const dotGit = (over) =>
      inFolder(".git", Object.fromEntries(Object.entries({ ...gitFolder(), ...over }).filter(([, text]) => text !== undefined)));
    const expected = {};
    for (const [name, over] of Object.entries({ ...damaged, ...sound })) {
      const open = name in sound;
      const look = put(join(repo, "look", name), { ...evil, ...dotGit(over), "src/a.txt": "a\n" });
      const below = put(join(repo, "around", name), evil) && put(join(repo, "around", name, "in"), dotGit(over));
      const plain = put(join(repo, "plain", name), { ...dotGit(over), "src/a.txt": "a\n" });
      Object.assign(expected, { [look]: open, [join(look, "src")]: open, [below]: open, [plain]: true });
      if (WINDOWS) continue;
      for (const dir of [look, below]) {
        rmSync(ran, { force: true });
        try { git(dir, "status"); } catch { /* what it runs counts */ }
        expect(existsSync(ran), `git passes over the .git of ${dir}`).toBe(!open);
      }
    }
    if (!WINDOWS) {
      const linked = put(join(repo, "look/linked"), { ...evil, ...dotGit({}) });
      rmSync(join(linked, ".git/HEAD"));
      symlinkSync("refs/heads/none", join(linked, ".git/HEAD"));
      const away = put(join(repo, "look/away"), { ...evil, ...dotGit({}) });
      rmSync(join(away, ".git/HEAD"));
      symlinkSync("../HEAD", join(away, ".git/HEAD"));
      Object.assign(expected, { [linked]: true, [away]: false });
    }
    await expectOpened([repo], expected);
    const wt = at("damaged/wt");
    git(repo, "worktree", "add", "-q", wt);
    const inWt = put(join(wt, "x"), { ...evil, ...dotGit(damaged.text) });
    await expectOpened([repo], { [wt]: true, [inWt]: false });

    // No command runs git there, whichever way the folder came to the page.
    const dir = join(repo, "look/text");
    rmSync(ran, { force: true });
    await onBoth([repo], async (side, call) => {
      for (const [command, args] of [["git_status", { cwd: dir }], ["git_exec", { cwd: dir, args: ["status"] }], ["git_worktree_list", { cwd: dir }]]) {
        expect(await call(command, args), `${side} ${command}`).toEqual(refusal(dir));
      }
    });
    expect(existsSync(ran)).toBe(false);
    // Picked by the user, it is their choice.
    await expectOpened([repo, dir], { [dir]: true });
  }, 60_000);

  it("no command brings a .git", async () => {
    const repo = initRepo(at("brings/open"));
    await onBoth([repo], async (side, call) => {
      for (const name of ["n/.git", "n/.git/config", "n/.GIT/config"]) {
        const { error } = await call("git_stage_patch", { cwd: repo, patch: newFiles({ [name]: "k\n" }) });
        // `.GIT` is another name where the disk keeps the case apart.
        if (name.includes(".git") || process.platform !== "linux") expect(error, `${side} ${name}`).toBeTruthy();
        expect((await call("write_file", { cwd: repo, path: name, content: "k\n" })).error, `${side} ${name}`).toMatch(/git folder/);
      }
      expect(existsSync(join(repo, "n"))).toBe(false);
    });
  });

  it("submodules and worktrees keep working", async () => {
    const deep = initRepo(at("subs/deep-src"));
    const inner = initRepo(at("subs/in-src"));
    git(inner, "submodule", "add", "-q", deep, "deep");
    git(inner, "commit", "-q", "-m", "deep");
    const sup = initRepo(at("subs/sup"));
    git(sup, "submodule", "add", "-q", inner, "libs/in");
    git(sup, "submodule", "update", "-q", "--init", "--recursive");
    git(sup, "commit", "-q", "-m", "in");
    const [sub, subDeep] = [join(sup, "libs/in"), join(sup, "libs/in/deep")];
    const wt = join(sup, ".worktrees/t");
    git(sup, "worktree", "add", "-q", wt);
    git(wt, "submodule", "update", "-q", "--init", "--recursive");
    const subWt = join(sup, ".worktrees/s");
    git(sub, "worktree", "add", "-q", "--detach", subWt);
    const expected = Object.fromEntries(
      [sub, join(sub, "src"), subDeep, join(subDeep, "src"), wt, join(wt, "src"), join(wt, "libs/in"), join(wt, "libs/in/deep/src"), subWt]
        .map((dir) => [dir, true]),
    );
    await expectOpened([sup], expected);
    await onBoth([sup], async (side, call) => {
      expect((await call("git_exec", { cwd: subDeep, args: ["rev-parse", "--verify", "HEAD"] })).error, side).toBe(undefined);
    });
    // A repository added where it was, with its own `.git`.
    const old = initRepo(join(sup, "old"));
    git(sup, "submodule", "add", "-q", "./old", "old");
    await expectOpened([sup], { [old]: true });
    // Opened alone, a worktree answers for the submodules in it.
    await expectOpened([wt], { [wt]: true, [join(wt, "libs/in")]: true, [sup]: false, [sub]: false });
    // The repository moved: git wrote relative links in the submodules.
    const moved = at("subs/moved");
    renameSync(sup, moved);
    await expectOpened([moved], { [join(moved, "libs/in")]: true, [join(moved, "libs/in/deep")]: true });
  }, 60_000);
});

describe("parity: git run in a submodule's folder", () => {
  it("a submodule of the index is not enough: the folder must be the submodule's", async () => {
    const lib = initRepo(at("branches/lib"));
    const victim = initRepo(at("branches/victim"));
    git(victim, "branch", "hidden");
    const repo = initRepo(at("branches/open"));
    git(repo, "submodule", "add", "-q", lib, "sub");
    git(repo, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(40)},x`);
    put(join(repo, "x"), { HEAD, commondir: `${join(victim, ".git")}\n` });
    expect(git(join(repo, "x"), "branch"), "the attack is not set up").toContain("hidden");
    const opened = { ...env, GITWAND_DEV_OPEN_REPOS: repo };
    const dev = await startDevServer({ env: opened });
    try {
      for (const [path, ok] of [["sub", true], ["x", false]]) {
        const rust = runProbe("git-submodule-branches", { cwd: repo, path }, opened);
        const res = await dev.fetch(`/api/git-submodule-branches?${new URLSearchParams({ cwd: repo, path })}`);
        const node = await res.json();
        if (ok) {
          expect(rust.value.map((b) => b.name)).toEqual(["main"]);
          expect(node.map((b) => b.name)).toEqual(["main"]);
        } else {
          expect(rust.error).toBe(`repo-not-opened: ${join(repo, path)}`);
          expect(node.error).toBe(rust.error);
        }
      }
    } finally {
      await dev.stop();
    }
  });

  it("a remote that is a folder git takes for a repository is an address", async () => {
    const victim = initRepo(at("remote/victim"));
    const repo = initRepo(at("remote/open"), { ...inFolder("z", { HEAD, commondir: `${join(victim, ".git")}\n` }), "src/HEAD": "k\n" });
    const opened = { ...env, GITWAND_DEV_OPEN_REPOS: repo };
    const dev = await startDevServer({ env: opened });
    try {
      for (const [remote, address] of [["z", true], ["src", false]]) {
        const res = await dev.fetch(`/api/git-remote-is-address?${new URLSearchParams({ cwd: repo, remote })}`);
        expect(await res.json(), remote).toBe(address);
        expect(runProbe("command-parity", { command: "git_remote_is_address", args: { cwd: repo, remote } }, opened).value, remote).toBe(address);
      }
    } finally {
      await dev.stop();
    }
  });

  it("no submodule is added from a folder of this computer", async () => {
    const lib = initRepo(at("add/lib"));
    const repo = initRepo(at("add/open"), { "src/a.txt": "a\n", ...inFolder("host:x", WINDOWS ? {} : { HEAD, commondir: `${join(lib, ".git")}\n` }) });
    const attempt = async (urls, why) =>
      onBoth([repo], async (side, call) => {
        for (const url of urls) {
          const { error } = await call("git_submodule_add", { cwd: repo, url, path: "new" });
          expect(error, `${side} ${url}`).toMatch(why);
        }
        expect(existsSync(join(repo, "new"))).toBe(false);
      });
    const local = /^a submodule is added from a server's address, not from a folder of this computer: /;
    const named = [lib, `file://${lib}`, `FILE://${lib}`, "lib", "~/lib", "src", ...(WINDOWS ? ["C:\\lib", "C:/lib"] : ["host:x"])];
    await attempt([...named, "../lib", "./src"], local);
    git(repo, "remote", "add", "origin", lib);
    await attempt(["../lib"], local);
    // Too many steps up, and git is back in the repository's folder.
    git(repo, "remote", "set-url", "origin", "git@gitwand.invalid:a/b.git");
    await attempt(["../../../src", "./../.././../src"], local);
    // Resolved against the remote: git is asked, and finds nobody there.
    git(repo, "remote", "set-url", "origin", "https://gitwand.invalid/a/b.git");
    await attempt(["../lib", "./lib", "https://gitwand.invalid/x.git"], /^(?!a submodule is added).*gitwand\.invalid/s);
  }, 60_000);
});

it("a submodule's relative address is resolved against the remote git chooses", async () => {
  const [server, fork] = ["https://gitwand.invalid/a/b.git", "https://fork.invalid/a/b.git"];
  let n = 0;
  for (const [what, setup] of [
    ["one remote, not named origin", [["remote", "add", "up", server]]],
    ["two, none named origin", [["remote", "add", "up", server], ["remote", "add", "fork", fork]]],
    ["two, one named origin", [["remote", "add", "up", server], ["remote", "add", "origin", fork]]],
    ["the branch's", [["remote", "add", "up", server], ["remote", "add", "origin", fork], ["config", "branch.main.remote", "up"]]],
    ["the branch follows a local one", [["remote", "add", "up", server], ["config", "branch.main.remote", "."]]],
    ["no branch", [["remote", "add", "up", server], ["checkout", "-q", "--detach"]]],
    ["one with a setting and no address", [["remote", "add", "up", server], ["config", "remote.other.prune", "true"]]],
    ["one remote, of this computer", [["remote", "add", "up", box]]],
    ["none", []],
  ]) {
    const repo = initRepo(at("choice", String(n++)));
    for (const args of setup) git(repo, ...args);
    // Asked to git itself: it names the address it could not read.
    let answer = "";
    try { git(repo, "submodule", "add", "../lib", "new"); } catch (e) { answer = e.stderr; }
    const host = /(gitwand|fork)\.invalid/.exec(answer)?.[0];
    await onBoth([repo], async (side, call) => {
      const { error } = await call("git_submodule_add", { cwd: repo, url: "../lib", path: "new" });
      if (host) expect(error, `${side}: ${what}`).toContain(`https://${host}/a/lib`);
      else expect(error, `${side}: ${what}`).toMatch(/^a submodule is added from a server's address/);
    });
  }
}, 60_000);

it("the check starts no process", () => {
  const repo = initRepo(at("spawn"), { "a/b/c/d.txt": "d\n" });
  const script = `
    import { createRepoRegistry } from ${JSON.stringify(new URL("../../devRepoRegistry.mjs", import.meta.url).href)};
    createRepoRegistry({ seed: [process.argv[1]] }).requireOpened(process.argv[1] + "/a/b/c");
  `;
  // Without a PATH, git could not be found.
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", script, repo], { env: { PATH: "" }, encoding: "utf-8" });
  expect([r.status, r.stderr]).toEqual([0, ""]);
});
