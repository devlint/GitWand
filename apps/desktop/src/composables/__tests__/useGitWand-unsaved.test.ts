/** Which conflicted files hold, on screen only, something else than what was loaded or saved. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const CONFLICT = (n: number) => ["<<<<<<< ours", `a${n}`, "=======", `b${n}`, ">>>>>>> theirs"].join("\n");
const TWO = `x\n${CONFLICT(1)}\ny\n${CONFLICT(2)}\n`;
const { write, disk } = vi.hoisted(() => ({
  write: vi.fn(async (..._a: unknown[]) => {}),
  /** What is read, when not TWO, and git's own version of it. */
  disk: { text: null as string | null, rebuilt: "" },
}));
vi.mock("../useSnapshots", () => ({ useSnapshots: () => ({ capture: async () => null }) }));
vi.mock("../useFolderHistory", () => ({ useFolderHistory: () => ({ addToHistory: vi.fn() }) }));
vi.mock("@/utils/backend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/utils/backend")>()),
  getConflictedFiles: vi.fn(async () => ["one.txt", "two.txt"]),
  readFile: vi.fn(async () => disk.text ?? TWO),
  reconstructConflict: vi.fn(async () => ({ content: disk.rebuilt, wtMatchesSide: false })),
  writeFile: write,
  readGitwandrc: vi.fn(async () => ""),
  getTreeConflicts: vi.fn(async () => []),
}));

import { useGitWand } from "../useGitWand";

const open = async () => {
  const gw = useGitWand();
  await gw.openPath("/r");
  return gw;
};
beforeEach(() => {
  write.mockReset().mockResolvedValue(undefined);
  Object.assign(disk, { text: null, rebuilt: "" });
});

describe("useGitWand: conflicts decided on screen only", () => {
  it("none as loaded; a file once a conflict in it is decided; none again once undone", async () => {
    const gw = await open();
    expect(gw.files.value).toHaveLength(2);
    expect(gw.unsavedPaths.value).toEqual([]);
    await gw.resolveHunkManual("one.txt", 0, "ours");
    expect(gw.unsavedPaths.value).toEqual(["one.txt"]);
    gw.undo();
    expect(gw.unsavedPaths.value).toEqual([]);
  });

  it("saved: none, although Undo stays possible; a failed save keeps it", async () => {
    const gw = await open();
    await gw.resolveHunkManual("one.txt", 0, "ours");
    write.mockRejectedValueOnce(new Error("full"));
    await gw.saveFile("one.txt");
    expect(gw.unsavedPaths.value).toEqual(["one.txt"]);
    await gw.saveFile("one.txt");
    expect([gw.canUndo.value, gw.unsavedPaths.value]).toEqual([true, []]);
    await gw.resolveHunkManual("two.txt", 0, "ours");
    await gw.saveAllFiles();
    expect(gw.unsavedPaths.value).toEqual([]);
  });

  it("decided while its save runs: what was not written still counts", async () => {
    const gw = await open();
    await gw.resolveHunkManual("one.txt", 0, "ours");
    let done!: () => void;
    write.mockImplementationOnce(() => new Promise<void>((r) => (done = r)));
    const saving = gw.saveFile("one.txt");
    await gw.resolveHunkManual("one.txt", 0, "theirs");
    done();
    await saving;
    expect(gw.unsavedPaths.value).toEqual(["one.txt"]);
  });

  it("Reconstruct the conflict decides nothing, nor does undoing it; a choice made in it counts", async () => {
    Object.assign(disk, { text: "x\nmine\n", rebuilt: TWO });
    const gw = await open();
    expect(gw.files.value[0].markerless).toBeDefined();
    await gw.reconstructAndResolve("one.txt");
    expect(gw.files.value[0].content).toBe(TWO);
    expect(gw.unsavedPaths.value).toEqual([]);
    gw.undo();
    expect(gw.files.value[0].content).toBe("x\nmine\n");
    expect(gw.unsavedPaths.value).toEqual([]);
    gw.redo();
    await gw.resolveHunkManual("one.txt", 0, "ours");
    expect(gw.unsavedPaths.value).toEqual(["one.txt"]);
    // Written, the disk is no longer what it was: back to it is a change.
    await gw.saveFile("one.txt");
    expect(gw.unsavedPaths.value).toEqual([]);
    gw.undo();
    expect(gw.unsavedPaths.value).toEqual(["one.txt"]);
  });

  it("the next merge starts from nothing, whatever the last one left to undo", async () => {
    const gw = await open();
    await gw.resolveHunkManual("one.txt", 0, "ours");
    await gw.openPath("/r");
    expect([gw.canUndo.value, gw.unsavedPaths.value]).toEqual([true, []]);
  });
});
