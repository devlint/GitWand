import { describe, it, expect, vi, beforeEach } from "vitest";

const { capture } = vi.hoisted(() => ({ capture: vi.fn(async () => null) }));

vi.mock("../useSnapshots", () => ({ useSnapshots: () => ({ capture }) }));
vi.mock("../useFolderHistory", () => ({ useFolderHistory: () => ({ addToHistory: vi.fn() }) }));
vi.mock("@/utils/backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/backend")>();
  return {
    ...actual,
    pickFolder: vi.fn(),
    // A file to write: with none, there is nothing to take a snapshot for.
    getConflictedFiles: vi.fn(async () => ["a.ts"]),
    readFile: vi.fn(async () => "<<<<<<< a\n1\n=======\n2\n>>>>>>> b\n"),
    writeFile: vi.fn(),
    readGitwandrc: vi.fn(async () => ""),
    getTreeConflicts: vi.fn(async () => []),
    gitStage: vi.fn(),
  };
});

import { writeFile } from "@/utils/backend";
import { useGitWand } from "../useGitWand";

describe("useGitWand saveAllFiles and the Time Machine", () => {
  beforeEach(() => vi.clearAllMocks());

  it("captures a snapshot by default", async () => {
    const gw = useGitWand();
    await gw.openPath("/wt");
    await gw.saveAllFiles();
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith("/wt", "resolution", expect.any(String));
  });

  it("takes none with snapshotOnSave: false, and still saves", async () => {
    const gw = useGitWand({ snapshotOnSave: false });
    await gw.openPath("/wt");
    expect(await gw.saveAllFiles()).toEqual([]);
    expect(writeFile).toHaveBeenCalledTimes(1);
    expect(capture).not.toHaveBeenCalled();
  });
});
