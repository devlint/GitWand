import { afterEach, describe, expect, it, vi } from "vitest";
import * as core from "@gitwand/core";
import type { MergePrediction, PredictedConflict } from "../../utils/backend-merge-prediction";
import { useI18n } from "../../composables/useI18n";
import { filesToDecide, meetingFileText, meetingText, readMeeting, type Meeting, type MeetingDeps, type MeetingFile } from "../taskMeeting";

const conflict = (ours: string, base: string, theirs: string) =>
  ["<<<<<<< a", ours, "||||||| b", base, "=======", theirs, ">>>>>>> c", ""].join("\n");
/** The engine settles it: only one side changed. */
const SETTLED = conflict("changed", "original", "original");
const OPEN = conflict("return cart.total(user);", "return 1;", "throw new Error(message);");

const engine = async () => ({ resolveAsync: (c: string, p: string, o?: never) => core.resolveAsync(c, p, o) }) as never;
const text = (path: string, content: string): PredictedConflict => ({ path, kind: "text", content });
const read = (prediction: MergePrediction | Error, over: Partial<MeetingDeps> = {}, rc = "") =>
  readMeeting("/r", "o", "t", rc, {
    predict: async () => {
      if (prediction instanceof Error) throw prediction;
      return prediction;
    },
    engine,
    ...over,
  });
const ok = (...files: PredictedConflict[]): MergePrediction => ({ state: "ok", files });

describe("readMeeting", () => {
  it("counts the files left to a person, and the passages of each", async () => {
    const m = await read(ok(text("a.txt", SETTLED), text("b.txt", OPEN + SETTLED), { path: "logo", kind: "whole", content: "" }, { path: "big", kind: "too-large", content: "" }));
    expect(m).toMatchObject({
      kind: "conflicts",
      toDecide: 3,
      files: [
        { path: "a.txt", kind: "text", passages: 1, toDecide: 0 },
        { path: "b.txt", kind: "text", passages: 2, toDecide: 1 },
        { path: "logo", kind: "whole", toDecide: 1 },
        { path: "big", kind: "unread", toDecide: 1 },
      ],
    });
    expect((m as Extract<Meeting, { kind: "conflicts" }>).autoScores).toHaveLength(2);
  });

  it("a file the engine cannot read is one to decide, never a settled one", async () => {
    const failing = async () => ({ resolveAsync: async () => Promise.reject(new Error("boom")) }) as never;
    expect(await read(ok(text("a", SETTLED)), { engine: failing })).toMatchObject({ kind: "conflicts", toDecide: 1, files: [{ kind: "unread" }] });
    // Git says it conflicts, and no passage is found in it.
    expect(await read(ok(text("a", "no marker\n")))).toMatchObject({ kind: "conflicts", toDecide: 1, files: [{ kind: "unread" }] });
  });

  it("clean, unavailable and failed are three different answers", async () => {
    const lazy = vi.fn(engine);
    expect(await read(ok(), { engine: lazy })).toEqual({ kind: "clean" });
    expect(lazy).not.toHaveBeenCalled();
    expect(await read({ state: "git-too-old", files: [] })).toEqual({ kind: "unavailable", why: "git-too-old" });
    expect(await read({ state: "merge-driver", files: [] })).toEqual({ kind: "unavailable", why: "merge-driver" });
    expect(await read(new Error("no such commit"))).toEqual({ kind: "failed", message: "no such commit" });
    const noEngine = async () => Promise.reject(new Error("chunk"));
    expect(await read(ok(text("a", SETTLED)), { engine: noEngine })).toEqual({ kind: "failed", message: "chunk" });
  });
});

describe("the words", () => {
  const { setLocale } = useI18n();
  afterEach(() => setLocale("en"));
  const file = (path: string, toDecide: number, kind: MeetingFile["kind"] = "text"): MeetingFile => ({ path, kind, passages: 1, toDecide });
  const of = (...files: MeetingFile[]) => ({
    ref: "origin/main",
    meeting: { kind: "conflicts", files, toDecide: files.filter((f) => f.toDecide > 0).length, autoScores: [] } as Meeting,
  });

  it("a row names the target, the counts and three files", () => {
    const m = of(file("src/a.ts", 1), file("b.ts", 2), file("x/c.ts", 1), file("d.ts", 1), file("e.ts", 0));
    expect(filesToDecide(m)).toBe(4);
    expect(meetingText(m)).toBe("Will conflict with origin/main (committed work), 4 files need your decision, 1 resolved by GitWand, a.ts, b.ts, c.ts, and 1 more");
  });

  it("says nothing when nothing needs a person, or nothing is known", () => {
    for (const m of [null, of(file("a", 0)), { ref: "m", meeting: { kind: "clean" } as Meeting }, { ref: "m", meeting: { kind: "failed", message: "x" } as Meeting }]) {
      expect(filesToDecide(m)).toBe(0);
      expect(meetingText(m)).toBe("");
    }
  });

  it("each file says what it needs", () => {
    expect([file("a", 0), file("a", 1), file("a", 2), file("a", 1, "whole"), file("a", 1, "unread")].map(meetingFileText)).toEqual([
      "resolved by GitWand", "1 passage to decide", "2 passages to decide", "choose a version", "not analysed",
    ]);
  });
});
