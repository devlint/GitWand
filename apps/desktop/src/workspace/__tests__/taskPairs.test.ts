import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Meeting, MeetingFile } from "../taskMeeting";
import { encountersOf, MAX_COMPARED, ownFiles, pairsOf, type PairTask } from "../taskPairs";

const file = (path: string, toDecide = 1): MeetingFile => ({ path, kind: "text", passages: 1, toDecide });
const conflicts = (...files: MeetingFile[]): Meeting => ({ kind: "conflicts", files, toDecide: files.filter((f) => f.toDecide > 0).length, autoScores: [] });
const CLEAN: Meeting = { kind: "clean" };
const task = (name: string, over: Partial<PairTask> = {}): PairTask => ({
  path: `/${name}`, title: name, repo: "/r", branch: name, head: `h-${name}`, ahead: 1, targetRef: "main", meeting: CLEAN, rc: `rc-${name}`, ...over,
});
const names = (tasks: PairTask[], selected: string | null = null) => pairsOf(tasks, selected).pairs.map((p) => p.a.title + p.b.title);

describe("pairsOf", () => {
  it("compares each two tasks of a repository once, the same way whichever comes first", () => {
    const [a, b, c] = ["a", "b", "c"].map((n) => task(n)) as [PairTask, PairTask, PairTask];
    expect(names([a, b, c]).sort()).toEqual(["ab", "ac", "bc"]);
    const key = (tasks: PairTask[]) => pairsOf(tasks, null).pairs[0]!.key;
    expect(key([a, b])).toBe(key([b, a]));
    expect(names([a, task("z", { repo: "/other" })])).toEqual([]);
    expect(names([a, b, c], "/c")).toEqual(["ac", "bc", "ab"]);
  });

  it("leaves out a task with nothing of its own, detached, or whose target is not known", () => {
    for (const over of [{ ahead: 0 }, { branch: "" }, { meeting: { kind: "failed", message: "x" } }, { meeting: { kind: "unavailable", why: "merge-driver" } }] as Partial<PairTask>[]) {
      expect(names([task("a"), task("b", over)])).toEqual([]);
    }
  });

  it("does not compare the same commit, nor a stack", () => {
    expect(names([task("a", { head: "h" }), task("b", { head: "h" })])).toEqual([]);
    expect(names([task("a"), task("b", { targetRef: "a" })])).toEqual([]);
    expect(names([task("a", { targetRef: "b" }), task("b")])).toEqual([]);
  });

  it("stops at a number of tasks, never without the selected one", () => {
    const all = Array.from({ length: MAX_COMPARED + 2 }, (_, i) => task(`t${i}`));
    const last = all[all.length - 1]!;
    const found = pairsOf(all, last.path);
    expect(found.pairs).toHaveLength((MAX_COMPARED * (MAX_COMPARED - 1)) / 2);
    expect(found.pairs.filter((p) => p.a === last || p.b === last)).toHaveLength(MAX_COMPARED - 1);
    expect(found.left.get("/r")).toBe(2);
    expect(encountersOf(all, found, () => undefined).get("/t0")).toEqual({ tasks: [], left: 2 });
  });
});

describe("encountersOf", () => {
  it("names the other task on both sides, those to decide first; without an answer, nothing", () => {
    const tasks = [task("a"), task("b"), task("c"), task("d")];
    const compared = pairsOf(tasks, null);
    const answers: Record<string, Meeting> = { ab: conflicts(file("x", 0)), ac: conflicts(file("y")), bc: CLEAN };
    const byKey = new Map(compared.pairs.map((p) => [p.key, answers[p.a.title + p.b.title]]));
    const found = encountersOf(tasks, compared, (k) => byKey.get(k));
    expect(found.get("/a")!.tasks.map((t) => [t.title, t.toDecide])).toEqual([["c", 1], ["b", 0]]);
    expect(found.get("/b")!.tasks.map((t) => t.title)).toEqual(["a"]);
    expect(found.has("/d")).toBe(false);
  });
});

describe("a conflict with the target is not another task's doing (real git)", () => {
  let dir = "";
  const git = (...args: string[]) => {
    try {
      return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      // merge-tree answers 1 when files conflict.
      if ((e as { status?: number }).status === 1 && args[0] === "merge-tree") return (e as { stdout: string }).stdout;
      throw e;
    }
  };
  const commit = (files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    git("add", "-A");
    git("commit", "-qm", "c");
    return git("rev-parse", "HEAD").trim();
  };
  const merged = (ours: string, theirs: string): Meeting => {
    const [, ...paths] = git("merge-tree", "--write-tree", "--no-messages", "--name-only", "-z", ours, theirs).split("\0").filter(Boolean);
    return paths.length ? conflicts(...paths.map((p) => file(p))) : CLEAN;
  };
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "gw-pairs-"));
    git("init", "-q", "-b", "main");
  }, 30_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("A, up to date, is not blamed for what B, behind, conflicts with in main", () => {
    commit({ shared: "1\n", both: "1\n" });
    git("switch", "-qc", "b");
    const b = commit({ shared: "b\n", both: "b\n" });
    git("switch", "-q", "main");
    const main = commit({ shared: "main\n" });
    git("switch", "-qc", "a");
    const a = commit({ both: "a\n" });
    const tasks = [task("a", { head: a, meeting: merged(main, a) }), task("b", { head: b, meeting: merged(main, b) })];
    const [pair] = pairsOf(tasks, null).pairs;
    const plain = merged(pair!.a.head, pair!.b.head) as Extract<Meeting, { kind: "conflicts" }>;
    expect(plain.files.map((f) => f.path)).toEqual(["both", "shared"]);
    expect(ownFiles(pair!, plain).map((f) => f.path)).toEqual(["both"]);
  }, 30_000);
});
