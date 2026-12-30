import { describe, expect, it, vi } from "vitest";

vi.mock("../backend", () => ({ openInEditor: vi.fn() }));
import { openInEditor } from "../backend";
import { openInExternalEditor } from "../openInExternalEditor";

describe("openInExternalEditor", () => {
  it("resolves to null on success", async () => {
    vi.mocked(openInEditor).mockResolvedValueOnce(undefined);
    expect(await openInExternalEditor("/r", "a.ts", "code")).toBeNull();
    expect(openInEditor).toHaveBeenCalledWith("/r", "a.ts", "code");
  });
  it("an Error rejection gives its message", async () => {
    vi.mocked(openInEditor).mockRejectedValueOnce(new Error("no such editor"));
    expect(await openInExternalEditor("/r", "a.ts", "x")).toBe("editor: no such editor");
  });
  it("a plain string rejection (Tauri's Result<(), String>) gives the text", async () => {
    vi.mocked(openInEditor).mockRejectedValueOnce("spawn nvim: not found");
    expect(await openInExternalEditor("/r", "a.ts", "nvim")).toBe("editor: spawn nvim: not found");
  });
});
