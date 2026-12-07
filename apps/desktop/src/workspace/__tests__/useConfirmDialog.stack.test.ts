import { describe, it, expect } from "vitest";
import { useConfirmDialog } from "../useConfirmDialog";

describe("useConfirmDialog stacking", () => {
  it("a second question replaces the open one, answering it no", async () => {
    const { confirm, pending, settle } = useConfirmDialog();
    const first = confirm({ title: "a", message: "a" });
    const second = confirm({ title: "b", message: "b" });
    expect(await first).toBe(false);
    expect(pending.value?.title).toBe("b");
    settle(true);
    expect(await second).toBe(true);
  });
});
