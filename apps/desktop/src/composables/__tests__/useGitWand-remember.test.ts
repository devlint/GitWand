import { describe, it, expect, vi, beforeEach } from "vitest";

const { addToHistory } = vi.hoisted(() => ({ addToHistory: vi.fn() }));

vi.mock("../useFolderHistory", () => ({
  useFolderHistory: () => ({ addToHistory }),
}));

vi.mock("@/utils/backend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/backend")>();
  return {
    ...actual,
    pickFolder: vi.fn(),
    getConflictedFiles: vi.fn(async () => []),
    readFile: vi.fn(async () => ""),
    writeFile: vi.fn(),
    readGitwandrc: vi.fn(async () => ""),
    getTreeConflicts: vi.fn(async () => []),
    gitStage: vi.fn(),
  };
});

import { useGitWand } from "../useGitWand";
import { pickFolder } from "@/utils/backend";

describe("useGitWand openPath and the recent folders", () => {
  beforeEach(() => addToHistory.mockClear());

  it("records the folder by default", async () => {
    const gw = useGitWand();
    await gw.openPath("/wt");
    expect(addToHistory).toHaveBeenCalledTimes(1);
    expect(addToHistory).toHaveBeenCalledWith("/wt");
  });

  it("does not record it with rememberFolders: false, and still opens it", async () => {
    const gw = useGitWand({ rememberFolders: false });
    await gw.openPath("/wt");
    expect(addToHistory).not.toHaveBeenCalled();
    expect(gw.folderPath.value).toBe("/wt");
  });

  it("openFolder picks a repository, started at the folder already open", async () => {
    const gw = useGitWand();
    await gw.openPath("/wt");
    vi.mocked(pickFolder).mockResolvedValueOnce("/other");
    await gw.openFolder();
    expect(pickFolder).toHaveBeenCalledWith("repo", "/wt");
    expect(gw.folderPath.value).toBe("/other");
  });
});
