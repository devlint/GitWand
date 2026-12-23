/**
 * A conflicted file without markers has no hunk, which is not the same as being
 * settled: unreadable, binary, deleted on one side, absent, edited by hand, a
 * submodule. On real repositories, through the three ways that save: Apply from
 * the preview, the auto-resolve of a rebase, and ⌘S.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.setConfig({ testTimeout: 60_000 });

const ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "GitWand Test",
  GIT_AUTHOR_EMAIL: "test@gitwand.test",
  GIT_COMMITTER_NAME: "GitWand Test",
  GIT_COMMITTER_EMAIL: "test@gitwand.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_EDITOR: "true",
  GIT_ALLOW_PROTOCOL: "file",
};
const run = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, env: ENV });
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: ENV, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const unmerged = (cwd: string) =>
  [...new Set(git(cwd, "ls-files", "-u", "-z").split("\0").filter(Boolean).map((l) => l.split("\t")[1]))].sort();
const stageOf = (cwd: string, n: number, p: string) => {
  const r = run(cwd, "show", `:${n}:${p}`);
  return r.status === 0 ? r.stdout : Buffer.alloc(0);
};
const strict = (b: Buffer) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(b);

vi.mock("../useSnapshots", () => ({ useSnapshots: () => ({ capture: async () => null }) }));
vi.mock("../useFolderHistory", () => ({ useFolderHistory: () => ({ addToHistory: vi.fn() }) }));
// The routes of the backend, over the real repository (commands/ops.rs, commands/files.rs).
vi.mock("@/utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/backend")>()),
  getConflictedFiles: async (cwd: string) =>
    git(cwd, "diff", "--name-only", "-z", "--diff-filter=U").split("\0").filter(Boolean),
  getTreeConflicts: async (cwd: string) =>
    run(cwd, "status", "--porcelain=v2", "-z", "--untracked-files=no").stdout.toString().split("\0")
      .filter((r) => r.startsWith("u "))
      .map((r) => r.slice(2).split(" "))
      .map((p) => ({ code: p[0], hasBase: +p[2] > 0, hasOurs: +p[3] > 0, hasTheirs: +p[4] > 0, kind: [p[3], p[4]].includes("160000") ? "submodule" as const : [p[3], p[4]].includes("120000") ? "symlink" as const : null, path: p.slice(9).join(" ") }))
      .filter((c) => !(c.hasOurs && c.hasTheirs) || c.kind),
  gitRepoState: async () => ({ state: "clean" }),
  readGitwandrc: async () => "",
  readFile: async (cwd: string, p: string) => strict(readFileSync(join(cwd, p))),
  // Follows a link, as the backend does, unless told not to.
  writeFile: async (cwd: string, p: string, content: string, opts?: { noFollow?: boolean }) => {
    if (opts?.noFollow && lstatSync(join(cwd, p), { throwIfNoEntry: false })?.isSymbolicLink())
      throw new Error(`refusing to write through a symlink: ${p}`);
    writeFileSync(join(cwd, p), content);
  },
  // The dev-server's own: the parity tests hold it to the command.
  leftoverConflictMarkers: async (cwd: string, paths: string[]) =>
    leftoverConflictMarkers(cwd, paths, { git: "git", check: () => {}, fileOf: (p: string) => join(cwd, p) }),
  shellExec: async (cwd: string, command: string) => execFileSync("sh", ["-c", command], { cwd, env: ENV, encoding: "utf-8" }),
  gitCommit: async (cwd: string, message: string) => (git(cwd, "commit", "-q", "-m", message), git(cwd, "rev-parse", "HEAD")),
  gitStage: async (cwd: string, paths: string[]) => void git(cwd, "--literal-pathspecs", "add", "--", ...paths),
  resolveTreeConflict: async (cwd: string, p: string, choice: string) => {
    if (choice === "delete") return void git(cwd, "rm", "-q", "-f", "--", p);
    // `checkout` leaves a submodule where it is (submodule_side in commands/ops.rs).
    const stage = git(cwd, "ls-files", "-s", "--", p).split("\n").find((l) => l.includes(` ${choice === "ours" ? 2 : 3}\t`));
    if (stage?.startsWith("160000")) return void git(cwd, "update-index", "--cacheinfo", `160000,${stage.split(" ")[1]},${p}`);
    git(cwd, "checkout", `--${choice}`, "--", p);
    git(cwd, "add", "--", p);
  },
  reconstructConflict: async (cwd: string, p: string) => {
    const [base, ours, theirs] = [1, 2, 3].map((n) => stageOf(cwd, n, p));
    if (!ours.length && !theirs.length) throw new Error(`no index stages for ${p}`);
    const dir = mkdtempSync(join(tmpdir(), "gw-recon-"));
    try {
      const names = [["ours", ours], ["base", base], ["theirs", theirs]] as const;
      for (const [n, b] of names) writeFileSync(join(dir, n), b);
      const labels = names.flatMap(([n]) => ["-L", n]);
      const r = run(cwd, "merge-file", "-p", "--diff3", ...labels, ...names.map(([n]) => join(dir, n)));
      if (r.status === 255) throw new Error(`git merge-file error: ${r.stderr}`);
      const wt = existsSync(join(cwd, p)) ? readFileSync(join(cwd, p)) : Buffer.alloc(0);
      const attr = run(cwd, "check-attr", "-z", "binary", "--", p).stdout.toString().split("\0")[2];
      return {
        content: strict(r.stdout),
        wtMatchesSide: [ours, theirs].some((s) => s.length > 0 && wt.equals(s)),
        declaredBinary: attr === "set",
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
}));

// @ts-expect-error — plain .mjs module without declarations
import { leftoverConflictMarkers } from "../../../dev-conflict-markers.mjs";
import { rebaseAutoResolve } from "../rebaseAutoResolve";
import { useApplyFromPreview } from "../useApplyFromPreview";
import { useConflictSave } from "../useConflictSave";
import { useCustomAutomations } from "../useCustomAutomations";
import { useGitWand } from "../useGitWand";
import { t } from "../useI18n";
import { createResidual } from "../../workspace/useResidual";
import { createTaskUpdate } from "../../workspace/useTaskUpdate";

type Side = "base" | "ours" | "theirs";
interface Kind {
  file: string;
  /** Its bytes on each side; null: absent. */
  sides?: Record<Side, string | Buffer | null>;
  /** Anything else a side holds. */
  extra?: (repo: string, side: Side) => void;
  /** Done to the work tree once git has stopped. */
  after?: (path: string) => void;
}
const latin1 = (s: string) => Buffer.from(s, "latin1");
const TEXT = { base: "one\n", ours: "two\n", theirs: "three\n" };
const KINDS: Record<string, Kind> = {
  "latin1 text": { file: "a.txt", sides: { base: latin1("é1\n"), ours: latin1("é2\n"), theirs: latin1("é3\n") } },
  "a binary": {
    file: "a.png",
    sides: { base: Buffer.from([0x89, 0, 1]), ours: Buffer.from([0x89, 0, 2]), theirs: Buffer.from([0x89, 0, 3]) },
  },
  "a binary, its name accented": {
    file: "été.png",
    sides: { base: Buffer.from([0x89, 0, 1]), ours: Buffer.from([0x89, 0, 2]), theirs: Buffer.from([0x89, 0, 3]) },
  },
  "a binary readable as UTF-8 (NUL and ASCII)": { file: "a.dat", sides: { base: "a\0b1", ours: "a\0b2", theirs: "a\0b3" } },
  "text on our side, a binary on theirs": { file: "a.dat", sides: { base: "one\n", ours: "two\n", theirs: "a\0b3" } },
  "a binary whose text looks like a conflict": {
    file: "a.dat",
    sides: { base: "a\0b1", ours: "a\0\n<<<<<<< a\nx\n=======\nx \n>>>>>>> b\n", theirs: "a\0b3" },
  },
  "text declared binary in .gitattributes": {
    file: "a.dat",
    sides: { base: "const a = 1;\n", ours: "const a  = 1;\n", theirs: "const   a = 1;\n" },
    extra: (repo) => writeFileSync(join(repo, ".gitattributes"), "*.dat binary\n"),
  },
  "deleted on their side": { file: "a.txt", sides: { base: "one\n", ours: "two\n", theirs: null } },
  "deleted on our side": { file: "a.txt", sides: { base: "one\n", ours: null, theirs: "three\n" } },
  "deleted on both, renamed differently": {
    file: "a.txt",
    sides: { base: "one\ntwo\nthree\n", ours: null, theirs: null },
    extra: (repo, side) => {
      if (side !== "base") writeFileSync(join(repo, `${side}.txt`), "one\ntwo\nthree\n");
      rmSync(join(repo, side === "ours" ? "theirs.txt" : "ours.txt"), { force: true });
    },
  },
  "absent from the work tree": { file: "a.txt", sides: TEXT, after: (p) => rmSync(p) },
  "edited by hand, no marker left": { file: "a.txt", sides: TEXT, after: (p) => writeFileSync(p, "by hand\n") },
  "not readable (000)": { file: "a.txt", sides: TEXT, after: (p) => chmodSync(p, 0o000) },
  "writable only (200)": { file: "a.txt", sides: TEXT, after: (p) => chmodSync(p, 0o200) },
  "a submodule": { file: "sub", extra: submodule },
  "a link, its target changed on both sides": { file: "link", extra: linkTo({ base: "t1", ours: "t2", theirs: "t3" }) },
  "a link to nothing": { file: "link", extra: linkTo({ base: "no1", ours: "no2", theirs: "no3" }) },
  "a link out of the repository": { file: "link", extra: linkTo({ base: "t1", ours: tmpdir(), theirs: "t3" }) },
  "a link here, a file there": { file: "link", extra: linkTo({ base: null, ours: "t2", theirs: null }) },
  "a file and a link at the same path in the index": {
    file: "a.txt",
    sides: TEXT,
    extra: targets,
    after: (p) => {
      const repo = join(p, "..");
      const sha = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, env: ENV, input: "t3", encoding: "utf-8" }).trim();
      execFileSync("git", ["update-index", "--index-info"], { cwd: repo, env: ENV, input: `120000 ${sha} 3\ta.txt\n` });
      rmSync(p);
      symlinkSync("t2", p);
    },
  },
};

const dirs: string[] = [];
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-kinds-")));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const TARGETS = ["t1", "t2", "t3"];
function targets(repo: string) {
  for (const t of TARGETS) writeFileSync(join(repo, t), `text of ${t}\n`);
}
/** `link`, to the target of each side; null: a file. */
function linkTo(to: Record<Side, string | null>) {
  return (repo: string, side: Side) => {
    targets(repo);
    if (lstatSync(join(repo, "link"), { throwIfNoEntry: false })) unlinkSync(join(repo, "link"));
    if (to[side] === null) writeFileSync(join(repo, "link"), `${side}\n`);
    else symlinkSync(to[side], join(repo, "link"));
  };
}
/** The files a link of these tests leads to, when there are some: never written. */
function expectTargetsUntouched(repo: string) {
  for (const t of TARGETS)
    if (existsSync(join(repo, t))) expect(readFileSync(join(repo, t), "utf-8")).toBe(`text of ${t}\n`);
  for (const t of ["no1", "no2", "no3"]) expect(existsSync(join(repo, t))).toBe(false);
}

const subShas = {} as Record<Side, string>;
function submodule(repo: string, side: Side) {
  if (side === "base") {
    const src = temp();
    git(src, "init", "-q", "-b", "main");
    const add = (s: Side) => {
      writeFileSync(join(src, "f"), s);
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", s);
      subShas[s] = git(src, "rev-parse", "HEAD");
    };
    add("base");
    add("ours");
    git(src, "branch", "ours");
    git(src, "reset", "-q", "--keep", "HEAD~1");
    add("theirs");
    git(repo, "submodule", "--quiet", "add", src, "sub");
  }
  git(join(repo, "sub"), "checkout", "-q", subShas[side]);
}

/** `main` (ours) and `topic` (theirs), in conflict on ok.ts, which the engine settles, and on `kind`. */
function repoOf(kind: Kind | null): string {
  const repo = temp();
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "merge.conflictstyle", "diff3");
  const commit = (side: Side, ok: string) => {
    writeFileSync(join(repo, "ok.ts"), ok);
    // A rebase drops a commit that differs from another by its spaces only.
    writeFileSync(join(repo, `${side}.md`), `${side} only\n`);
    if (kind?.sides) {
      const bytes = kind.sides[side];
      if (bytes === null) rmSync(join(repo, kind.file), { force: true });
      else writeFileSync(join(repo, kind.file), bytes);
    }
    kind?.extra?.(repo, side);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", side);
  };
  commit("base", "const a = 1;\n");
  git(repo, "checkout", "-q", "-b", "topic");
  commit("theirs", "const   a = 1;\n");
  git(repo, "checkout", "-q", "main");
  commit("ours", "const a  = 1;\n");
  return repo;
}

/** What is on disk at `p`, its rights put back. */
function onDisk(repo: string, p: string): string | null {
  const full = join(repo, p);
  const st = lstatSync(full, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink()) return `-> ${readlinkSync(full)}`;
  const { mode } = st;
  if (st.isDirectory()) return git(full, "rev-parse", "HEAD");
  chmodSync(full, 0o600);
  const bytes = readFileSync(full).toString("hex");
  chmodSync(full, mode);
  return bytes;
}
const merging = (repo: string) => existsSync(join(repo, ".git/MERGE_HEAD"));
const rebasing = (repo: string) => existsSync(join(repo, ".git/rebase-merge"));

/** The three ways, wired as App.vue does. */
function harness(repo: string) {
  const gw = useGitWand();
  const stage = async (paths: string[]) => void git(repo, "add", "--", ...paths);
  const said: string[] = [];
  const next = vi.fn(async () => {});
  const save = useConflictSave({
    files: gw.files,
    saveFile: gw.saveFile,
    saveAllFiles: gw.saveAllFiles,
    stage,
    next,
    fail: (m) => void said.push(m),
  });
  let conflicted: string[] = [];
  const apply = (after: () => void, predicate?: () => boolean) =>
    useApplyFromPreview({
      cwd: () => repo,
      repoState: async () => ({ state: "clean" }),
      snapshot: async () => null,
      runMerge: async () => {
        run(repo, "merge", "topic");
        after();
      },
      runCherryPick: async () => {},
      runRebaseOnto: async () => ({ conflict: false }),
      refresh: async () => void (conflicted = unmerged(repo)),
      conflictedPaths: () => conflicted,
      openConflicts: gw.openPath,
      resolveAll: gw.resolveAll,
      saveAll: gw.saveAllFiles,
      stage,
      files: () => gw.files.value,
      finalize: async () => void git(repo, "merge", "--continue"),
      applyPredicateFor: () => predicate,
    }).apply("merge", "topic", 1);
  const rebase = (scope: string | null = null) =>
    rebaseAutoResolve({
      paused: async () => (rebasing(repo) ? { hasConflict: unmerged(repo).length > 0 } : null),
      open: () => gw.openPath(repo),
      resolveAll: () => gw.resolveAll({ shouldApply: () => (scope ? () => false : undefined) }),
      scope: () => scope,
      files: () => gw.files.value,
      saveAll: gw.saveAllFiles,
      stage,
      conflicted: async () => unmerged(repo),
      advance: async () => void run(repo, "rebase", "--continue"),
    });
  return { gw, save, said, next, apply, rebase };
}
const startRebase = (repo: string) => {
  git(repo, "checkout", "-q", "topic");
  run(repo, "rebase", "main");
};

describe.each(Object.entries(KINDS))("%s", (_name, kind) => {
  it("Apply from the preview: untouched, not staged; the merge stops there and names it", async () => {
    const repo = repoOf(kind);
    let before: string | null = null;
    const h = harness(repo);
    const out = await h.apply(() => {
      kind.after?.(join(repo, kind.file));
      before = onDisk(repo, kind.file);
    });
    expect(unmerged(repo)).toContain(kind.file);
    expect(onDisk(repo, kind.file)).toBe(before);
    expect(merging(repo)).toBe(true);
    expect(out).toMatchObject({ stoppedReason: "residual", finalized: false, appliedHunks: 1, filesResolved: ["ok.ts"] });
    expect(out.residualFiles).toContain(kind.file);
    expect(out.operationError).toContain(kind.file);
    expectTargetsUntouched(repo);
    expect(unmerged(repo)).not.toContain("ok.ts");
  });

  it("the auto-resolve of a rebase: the same", async () => {
    const repo = repoOf(kind);
    startRebase(repo);
    kind.after?.(join(repo, kind.file));
    const before = onDisk(repo, kind.file);
    const said = await harness(repo).rebase();
    expect(unmerged(repo)).toContain(kind.file);
    expect(unmerged(repo)).not.toContain("ok.ts");
    expect(onDisk(repo, kind.file)).toBe(before);
    expect(rebasing(repo)).toBe(true);
    expect(said).toContain(kind.file);
    expectTargetsUntouched(repo);
  });

  it("⌘S, and an engine or bulk choice: untouched, not staged", async () => {
    const repo = repoOf(kind);
    run(repo, "merge", "topic");
    kind.after?.(join(repo, kind.file));
    const before = onDisk(repo, kind.file);
    const h = harness(repo);
    await h.gw.openPath(repo);
    await h.save.saveAll();
    await h.gw.resolveFile(kind.file);
    await h.save.saveIfSettled(kind.file);
    await h.gw.resolveFileBulk(kind.file, "theirs");
    await h.save.saveIfSettled(kind.file);
    expect(await h.gw.saveFile(kind.file)).toHaveLength(1);
    expect(onDisk(repo, kind.file)).toBe(before);
    expect(unmerged(repo)).toContain(kind.file);
    // The ordinary file beside it goes on as before.
    await h.gw.resolveHunkManual("ok.ts", 0, "theirs");
    await h.save.saveIfSettled("ok.ts");
    expect(unmerged(repo)).not.toContain("ok.ts");
    expect(readFileSync(join(repo, "ok.ts"), "utf-8")).toBe("const   a = 1;\n");
    expect(h.next).toHaveBeenCalledOnce();
    expect(onDisk(repo, kind.file)).toBe(before);
    expectTargetsUntouched(repo);
  });
});

describe("settled by its own buttons", () => {
  const start = async (name: string) => {
    const kind = KINDS[name];
    const repo = repoOf(kind);
    run(repo, "merge", "topic");
    kind.after?.(join(repo, kind.file));
    const h = harness(repo);
    await h.gw.openPath(repo);
    await h.gw.resolveAll();
    await h.save.saveIfSettled("ok.ts");
    return { repo, h, file: kind.file };
  };

  it.each([
    ["latin1 text", latin1("é3\n")],
    ["a binary readable as UTF-8 (NUL and ASCII)", Buffer.from("a\0b3")],
    ["absent from the work tree", Buffer.from("three\n")],
    ["deleted on our side", Buffer.from("three\n")],
  ])("%s: their version, then the merge can be finished", async (name, theirs) => {
    const { repo, h, file } = await start(name);
    await h.gw.resolveTreeConflictFile(file, "theirs");
    expect(unmerged(repo)).toEqual([]);
    expect(readFileSync(join(repo, file)).equals(theirs)).toBe(true);
    await h.save.saveAll();
    git(repo, "commit", "-q", "--no-edit");
    expect(run(repo, "show", `HEAD:${file}`).stdout.equals(theirs)).toBe(true);
  });

  it("deleted on their side: the deletion", async () => {
    const { repo, h, file } = await start("deleted on their side");
    await h.gw.resolveTreeConflictFile(file, "delete");
    await h.save.saveAll();
    expect(unmerged(repo)).toEqual([]);
    expect(existsSync(join(repo, file))).toBe(false);
  });

  it("edited by hand: kept as it is, or rebuilt and settled hunk by hunk", async () => {
    const kept = await start("edited by hand, no marker left");
    await kept.h.gw.resolveByStaging(kept.file);
    expect(unmerged(kept.repo)).toEqual([]);
    expect(git(kept.repo, "show", ":a.txt")).toBe("by hand");

    const { repo, h, file } = await start("edited by hand, no marker left");
    await h.gw.reconstructAndResolve(file);
    await h.save.saveIfSettled(file);
    expect(unmerged(repo)).toEqual([file]);
    await h.gw.resolveHunkManual(file, 0, "theirs");
    await h.save.saveIfSettled(file);
    expect(unmerged(repo)).toEqual([]);
    expect(git(repo, "show", ":a.txt")).toBe("three");
  });
});

describe("links are never written through", () => {
  const LINKS = ["a link, its target changed on both sides", "a link to nothing", "a file and a link at the same path in the index"];
  const open = async (name: string) => {
    const kind = KINDS[name];
    const repo = repoOf(kind);
    run(repo, "merge", "topic");
    kind.after?.(join(repo, kind.file));
    const h = harness(repo);
    await h.gw.openPath(repo);
    return { repo, h, file: kind.file };
  };

  it.each(LINKS)("%s: a side to choose, nothing to rebuild; theirs is their link", async (name) => {
    const { repo, h, file } = await open(name);
    const before = onDisk(repo, file);
    expect(h.gw.files.value.find((f) => f.path === file)).toMatchObject({ sideOnly: true, content: "" });
    await h.gw.reconstructAndResolve(file);
    await h.gw.resolveFileBulk(file, "theirs");
    await h.save.saveIfSettled(file);
    await h.save.saveAll();
    expect(onDisk(repo, file)).toBe(before);
    expect(unmerged(repo)).toContain(file);
    expectTargetsUntouched(repo);

    await h.gw.resolveTreeConflictFile(file, "theirs");
    expect(unmerged(repo)).not.toContain(file);
    expect(onDisk(repo, file)).toMatch(/^-> (t3|no3)$/);
    expectTargetsUntouched(repo);
  });

  it("a submodule: a side to choose, with its own words", async () => {
    const { h, file } = await open("a submodule");
    const f = h.gw.files.value.find((f) => f.path === file);
    expect(f).toMatchObject({ sideOnly: true });
    expect(f?.loadError).toMatch(/submodule/i);
  });

  it("a file that became a link since it was opened is neither written nor staged", async () => {
    const repo = repoOf(null);
    run(repo, "merge", "topic");
    const h = harness(repo);
    await h.gw.openPath(repo);
    writeFileSync(join(repo, "work"), "not committed\n");
    rmSync(join(repo, "ok.ts"));
    symlinkSync("work", join(repo, "ok.ts"));
    await h.save.saveAll();
    await h.gw.resolveHunkManual("ok.ts", 0, "theirs");
    await h.save.saveIfSettled("ok.ts");
    await h.save.saveAll();
    expect(readFileSync(join(repo, "work"), "utf-8")).toBe("not committed\n");
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(h.said.join()).toMatch(/ok\.ts.*symlink/);
    expect(h.next).not.toHaveBeenCalled();
  });
});

describe("ordinary files", () => {
  it("Apply finishes the merge", async () => {
    const repo = repoOf(null);
    const out = await harness(repo).apply(() => {});
    expect(out).toMatchObject({ stoppedReason: "clean", finalized: true, appliedHunks: 1, operationError: null });
    expect(merging(repo)).toBe(false);
    expect(git(repo, "rev-list", "--count", "--merges", "HEAD")).toBe("1");
  });

  it("the auto-resolve finishes the rebase", async () => {
    const repo = repoOf(null);
    startRebase(repo);
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(await harness(repo).rebase()).toBeNull();
    expect(git(repo, "log", "--format=%s", "-3")).toBe("theirs\nours\nbase");
    expect(rebasing(repo)).toBe(false);
    expect(unmerged(repo)).toEqual([]);
  });

  it("a hunk left outside the displayed folder stops the auto-resolve, which names it and the way out", async () => {
    const repo = repoOf(null);
    startRebase(repo);
    const said = await harness(repo).rebase("packages/core");
    expect(said).toContain("ok.ts");
    expect(said).toContain("Whole repo");
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(rebasing(repo)).toBe(true);
    // Displayed: the editor shows its hunk, there is nothing to say.
    expect(await harness(repo).rebase("ok.ts")).toBeNull();
    // `ok` is not the folder of `ok.ts`.
    expect(await harness(repo).rebase("ok")).toContain("ok.ts");
  });

  it("a hunk the user left out keeps its file in conflict", async () => {
    const repo = repoOf(null);
    const out = await harness(repo).apply(() => {}, () => false);
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(out).toMatchObject({ stoppedReason: "residual", residualFiles: ["ok.ts"], residualHunks: 1, operationError: null });
  });

  it("a rebase step that cannot be saved stops the auto-resolve, which says so", async () => {
    const repo = repoOf(null);
    startRebase(repo);
    chmodSync(join(repo, "ok.ts"), 0o444);
    expect(await harness(repo).rebase()).toMatch(/ok\.ts.*(EACCES|EPERM)/);
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(rebasing(repo)).toBe(true);
  });

  it("⌘S writes a half-resolved file without staging it; after a failed save it stages the file and goes on", async () => {
    const repo = repoOf(null);
    run(repo, "merge", "topic");
    const h = harness(repo);
    await h.gw.openPath(repo);
    await h.save.saveAll();
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(h.next).not.toHaveBeenCalled();

    chmodSync(join(repo, "ok.ts"), 0o444);
    await h.gw.resolveHunkManual("ok.ts", 0, "theirs");
    await h.save.saveIfSettled("ok.ts");
    await h.save.saveAll();
    expect(h.said).toHaveLength(2);
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(h.next).not.toHaveBeenCalled();

    chmodSync(join(repo, "ok.ts"), 0o644);
    await h.save.saveAll();
    expect(unmerged(repo)).toEqual([]);
    expect(readFileSync(join(repo, "ok.ts"), "utf-8")).toBe("const   a = 1;\n");
    expect(h.next).toHaveBeenCalledOnce();
    // Once: it is staged, a later save has nothing more to stage.
    await h.save.saveAll();
    expect(h.next).toHaveBeenCalledOnce();
  });
});

/** Integration mode: a task's worktree, updated from its target (topic), then what is left decided there. */
function integration(repo: string) {
  const gw = useGitWand({ rememberFolders: false, snapshotOnSave: false });
  const stage = async (cwd: string, paths: string[]) => void git(cwd, "add", "--", ...paths);
  const update = (after: () => void = () => {}) =>
    createTaskUpdate(() => repo, {
      fetch: async () => ({ success: true, message: "" }),
      standing: async () => ({ behind: 1 }) as never,
      repoState: async () => ({ state: merging(repo) ? "merge" : "clean" }) as never,
      status: async () => ({ branch: "main", staged: [], unstaged: [], untracked: [], conflicted: unmerged(repo) }),
      merge: async () => {
        run(repo, "merge", "topic");
        after();
        return { success: true, conflicts: true, message: "" } as never;
      },
      stage,
      continueMerge: async () => void git(repo, "merge", "--continue"),
      snapshot: async () => null,
      session: gw,
      applyPredicateFor: () => undefined,
    }).update({ plan: { ref: "topic", fetchRemote: null } as never, agent: null, anyway: false, estimate: 1 });
  const residual = createResidual(() => repo, {
    session: gw,
    stage,
    operation: async (_cwd, action) => void git(repo, "merge", `--${action}`),
    applyPredicateFor: () => undefined,
    confirm: async () => true,
    refresh: async () => {},
    refreshSnapshot: async () => {},
  });
  return { gw, update, residual };
}

describe.each(Object.entries(KINDS))("Integration mode, %s", (_name, kind) => {
  it("the update leaves it untouched and in conflict, and names it", async () => {
    const repo = repoOf(kind);
    let before: string | null = null;
    const out = await integration(repo).update(() => {
      kind.after?.(join(repo, kind.file));
      before = onDisk(repo, kind.file);
    });
    expect(out).toMatchObject({ kind: "residual", files: expect.arrayContaining([kind.file]) });
    expect(unmerged(repo)).toContain(kind.file);
    expect(unmerged(repo)).not.toContain("ok.ts");
    expect(onDisk(repo, kind.file)).toBe(before);
    expect(merging(repo)).toBe(true);
    expectTargetsUntouched(repo);
  });

  it("a decision that is not one of its own leaves it untouched; the file beside it is settled", async () => {
    const repo = repoOf(kind);
    run(repo, "merge", "topic");
    kind.after?.(join(repo, kind.file));
    const before = onDisk(repo, kind.file);
    const { gw, residual } = integration(repo);
    await residual.sync(unmerged(repo));
    expect(gw.unsavedPaths.value).toEqual([]);
    await residual.acceptProposal(kind.file);
    await residual.resolveFileBulk(kind.file, "theirs");
    await residual.resolveHunk(kind.file, 0, "theirs");
    await residual.resolveHunk("ok.ts", 0, "theirs");
    expect(unmerged(repo)).toContain(kind.file);
    expect(unmerged(repo)).not.toContain("ok.ts");
    expect(onDisk(repo, kind.file)).toBe(before);
    expect(residual.unsaved.value).toEqual([]);
    expect(gw.unsavedPaths.value).toEqual([]);
    // Git refuses to finish a merge with a file in conflict.
    await residual.finish();
    expect(residual.error.value).not.toBeNull();
    expect(merging(repo)).toBe(true);
    expectTargetsUntouched(repo);
  });
});

describe("Integration mode, settled there", () => {
  it.each([
    "latin1 text", "a binary, its name accented", "deleted on our side", "a submodule",
    "a link, its target changed on both sides", "a link to nothing", "a link out of the repository",
  ])("%s: their version, then Finish", async (name) => {
    const kind = KINDS[name];
    const repo = repoOf(kind);
    const { update, residual } = integration(repo);
    await update();
    await residual.sync(unmerged(repo));
    await residual.resolveTree(kind.file, "theirs");
    expect(residual.error.value).toBeNull();
    expect(unmerged(repo)).toEqual([]);
    await residual.finish();
    expect(merging(repo)).toBe(false);
    expect(git(repo, "rev-parse", `HEAD:${kind.file}`)).toBe(git(repo, "rev-parse", `topic:${kind.file}`));
    expectTargetsUntouched(repo);
  });

  const edited = KINDS["edited by hand, no marker left"];
  const rebuilt = async (kind: Kind) => {
    const repo = repoOf(kind);
    run(repo, "merge", "topic");
    kind.after?.(join(repo, kind.file));
    const i = integration(repo);
    await i.residual.sync(unmerged(repo));
    await i.residual.reconstruct(kind.file);
    return { repo, ...i };
  };

  it("a conflict rebuilt counts as unsaved work only once something is decided in it", async () => {
    const two = { base: "a\n1\n2\n3\n4\nb\n", ours: "a2\n1\n2\n3\n4\nb2\n", theirs: "a3\n1\n2\n3\n4\nb3\n" };
    const { repo, gw, residual } = await rebuilt({ ...edited, sides: two });
    expect(residual.unsaved.value).toEqual([]);
    expect(gw.unsavedPaths.value).toEqual([]);
    await residual.resolveHunk("a.txt", 0, "theirs");
    expect(residual.unsaved.value).toEqual(["a.txt"]);
    expect(gw.unsavedPaths.value).toEqual(["a.txt"]);
    expect(readFileSync(join(repo, "a.txt"), "utf-8")).toBe("by hand\n");
    await residual.resolveHunk("a.txt", 0, "theirs");
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(git(repo, "show", ":a.txt")).toBe(two.theirs.trim());
    expect(residual.unsaved.value).toEqual([]);
  });

  it("a conflict rebuilt without any conflict in its text is settled", async () => {
    const merged = { base: "a\n1\n2\n3\nb\n", ours: "a2\n1\n2\n3\nb\n", theirs: "a\n1\n2\n3\nb3\n" };
    const { repo, residual } = await rebuilt({
      file: "a.txt",
      sides: merged,
      // Merged by git: put back in conflict, as when the modes of the two sides differ.
      after: (p) => {
        const cwd = join(p, "..");
        const sha = (rev: string) => git(cwd, "rev-parse", `${rev}:a.txt`);
        const lines = [`100644 ${sha("main~1")} 1`, `100644 ${sha("main")} 2`, `100755 ${sha("topic")} 3`].map((l) => `${l}\ta.txt\n`);
        const zero = `0 ${"0".repeat(40)}\ta.txt\n`;
        execFileSync("git", ["update-index", "--index-info"], { cwd, env: ENV, input: zero + lines.join("") });
        writeFileSync(p, "by hand\n");
      },
    });
    expect(residual.error.value).toBeNull();
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(git(repo, "show", ":a.txt")).toBe("a2\n1\n2\n3\nb3");
  });

  it("a file that became a link is neither written nor staged, and stays unsaved", async () => {
    const repo = repoOf(null);
    run(repo, "merge", "topic");
    const { gw, residual } = integration(repo);
    await residual.sync(unmerged(repo));
    writeFileSync(join(repo, "work"), "not committed\n");
    rmSync(join(repo, "ok.ts"));
    symlinkSync("work", join(repo, "ok.ts"));
    await residual.resolveHunk("ok.ts", 0, "theirs");
    expect(residual.error.value).toContain("symlink");
    expect(readFileSync(join(repo, "work"), "utf-8")).toBe("not committed\n");
    expect(unmerged(repo)).toEqual(["ok.ts"]);
    expect(residual.unsaved.value).toEqual(["ok.ts"]);
    expect(gw.unsavedPaths.value).toEqual(["ok.ts"]);
  });

  it("an ordinary file with an accented name is settled by the update", async () => {
    const repo = repoOf({ file: "café.ts", sides: { base: "const a = 1;\n", ours: "const a  = 1;\n", theirs: "const   a = 1;\n" } });
    expect(await integration(repo).update()).toMatchObject({ kind: "updated", resolvedFiles: 2 });
    expect(merging(repo)).toBe(false);
  });
});

describe("a custom automation, run from the merge editor", () => {
  const rule = (command: string, trigger = "ok.ts") => ({ id: "r", name: "build", enabled: true, trigger, command, commitMessage: "build {file}" });
  const start = (kind: Kind | null) => {
    const repo = repoOf(kind);
    run(repo, "merge", "topic");
    kind?.after?.(join(repo, kind.file));
    return { repo, head: git(repo, "rev-parse", "HEAD"), before: git(repo, "ls-files", "-s") };
  };
  const { executeRule } = useCustomAutomations();
  /** Refused, naming `files` and no other; nothing staged nor committed. */
  async function stops({ repo, head, before }: ReturnType<typeof start>, r: ReturnType<typeof rule>, matched: string, files: string[]) {
    await expect(executeRule(repo, r, matched)).rejects.toThrow(t("mergeEditor.automationStopped", files.join(", ")));
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "ls-files", "-s")).toBe(before);
  }

  it.each([...Object.entries(KINDS), ["a text and its markers", { file: "a.txt", sides: TEXT }] as [string, Kind]])("does nothing while a file of no concern to it is in conflict: %s", async (_name, kind) => {
    const s = start(kind);
    await stops(s, rule("echo built >ok.ts"), "ok.ts", unmerged(s.repo).filter((p) => p !== "ok.ts"));
    expect(readFileSync(join(s.repo, "ok.ts"), "utf-8")).toContain("<<<<<<<");
  });

  const attributes = (text: string) => (repo: string) => writeFileSync(join(repo, ".gitattributes"), text);
  const utf16 = (s: string) => Buffer.from(`\ufeff${s}`, "utf16le");
  const MARKED: Record<string, Kind> = {
    "UTF-8 text": { file: "a.snap", sides: TEXT },
    "latin1 text": { file: "a.snap", sides: KINDS["latin1 text"].sides },
    "UTF-16 text": {
      file: "a.snap",
      sides: { base: utf16("é1\n"), ours: utf16("é2\n"), theirs: utf16("é3\n") },
      extra: attributes("*.snap working-tree-encoding=UTF-16LE-BOM\n"),
    },
    "longer markers": { file: "a.snap", sides: TEXT, extra: attributes("*.snap conflict-marker-size=10\n") },
    "a file declared -diff": { file: "a.snap", sides: TEXT, extra: attributes("*.snap -diff\n") },
  };
  it.each(Object.entries(MARKED))("commits nothing when the command left the conflict in its file: %s", async (_name, kind) => {
    const s = start(kind);
    // ok.ts settled by hand: the rule's own file is the only one in conflict.
    writeFileSync(join(s.repo, "ok.ts"), "by hand\n");
    git(s.repo, "add", "ok.ts");
    await stops({ ...s, before: git(s.repo, "ls-files", "-s") }, rule("true", "*.snap"), "a.snap", ["a.snap"]);
  });

  it("a file that cannot be read stops it too", async () => {
    const s = start({ file: "a.snap", sides: TEXT, after: (p) => chmodSync(p, 0o200) });
    writeFileSync(join(s.repo, "ok.ts"), "by hand\n");
    git(s.repo, "add", "ok.ts");
    const before = git(s.repo, "ls-files", "-s");
    await expect(executeRule(s.repo, rule("true", "*.snap"), "a.snap")).rejects.toThrow();
    expect(git(s.repo, "ls-files", "-s")).toBe(before);
    expect(git(s.repo, "rev-parse", "HEAD")).toBe(s.head);
  });

  const snaps: Kind = {
    file: "a.snap",
    sides: TEXT,
    extra: (repo, side) => {
      writeFileSync(join(repo, "b.snap"), `${side}\n`);
      writeFileSync(join(repo, "ok.ts"), "same\n");
    },
  };
  it("commits every file its trigger names once the command rebuilt them all", async () => {
    const { repo } = start(snaps);
    expect(unmerged(repo)).toEqual(["a.snap", "b.snap"]);
    await executeRule(repo, rule("for f in *.snap; do echo built >$f; done", "*.snap"), "a.snap");
    expect(merging(repo)).toBe(false);
    for (const f of ["a.snap", "b.snap"]) expect(git(repo, "show", `HEAD:${f}`)).toBe("built");
  });

  it("commits nothing of a file renamed on both sides, whose markers are longer", async () => {
    const lines = "a\nb\nc\nd\ne\nf\ng\nh\n";
    const s = start({
      file: "a.snap",
      extra: (repo, side) => {
        for (const f of ["base.snap", "ours.snap", "theirs.snap"]) rmSync(join(repo, f), { force: true });
        writeFileSync(join(repo, `${side}.snap`), `${lines}${side}\n`);
        writeFileSync(join(repo, "ok.ts"), "same\n");
      },
    });
    await stops(s, rule("true", "*.snap"), "ours.snap", ["ours.snap", "theirs.snap"]);
  });

  it("commits none of them when one still holds its conflict", async () => {
    const s = start(snaps);
    await stops(s, rule("echo built >a.snap", "*.snap"), "a.snap", ["b.snap"]);
  });

  it("without a commit message, runs whatever else is in conflict, and commits nothing", async () => {
    const { repo, head, before } = start(KINDS["latin1 text"]);
    expect(await executeRule(repo, { ...rule("echo built >ok.ts; echo done"), commitMessage: "" }, "ok.ts")).toEqual({ output: "done\n" });
    expect(readFileSync(join(repo, "ok.ts"), "utf-8")).toBe("built\n");
    expect(git(repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(repo, "ls-files", "-s")).toBe(before);
  });

  it("commits what the command rebuilt: text, a binary, a deletion", async () => {
    const lock: Kind = {
      file: "bun.lockb",
      sides: { base: Buffer.from([0, 1]), ours: Buffer.from([0, 2]), theirs: Buffer.from([0, 3]) },
      extra: (repo) => writeFileSync(join(repo, "ok.ts"), "same\n"),
    };
    const text = start(null);
    await executeRule(text.repo, rule("echo built >ok.ts"), "ok.ts");
    expect(merging(text.repo)).toBe(false);
    expect(git(text.repo, "show", "HEAD:ok.ts")).toBe("built");

    const binary = start(lock);
    await executeRule(binary.repo, rule("printf '\\000\\004' >bun.lockb", "bun.lockb"), "bun.lockb");
    expect(merging(binary.repo)).toBe(false);
    expect(run(binary.repo, "show", "HEAD:bun.lockb").stdout).toEqual(Buffer.from([0, 4]));

    const gone = start(null);
    await executeRule(gone.repo, rule("rm ok.ts"), "ok.ts");
    expect(merging(gone.repo)).toBe(false);
    expect(run(gone.repo, "show", "HEAD:ok.ts").status).not.toBe(0);
  });
});
