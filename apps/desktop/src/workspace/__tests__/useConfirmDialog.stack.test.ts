import { describe, it, expect } from "vitest";
import { effectScope, nextTick, ref } from "vue";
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

  it("one raised in the background waits for the answer to the one being read", async () => {
    const { confirm, confirmLater, pending, settle } = useConfirmDialog();
    const read = confirm({ title: "read", message: "" });
    const later = confirmLater({ title: "later", message: "" });
    expect(pending.value?.title).toBe("read");
    settle(true);
    // The dialog closes in between: a double click does not answer both.
    expect(pending.value).toBeNull();
    expect(await read).toBe(true);
    await nextTick();
    expect(pending.value?.title).toBe("later");
    settle(true);
    expect(await later).toBe(true);
    await nextTick();
    expect(pending.value).toBeNull();
  });

  it("it is dropped, as a no, when it has no object left; shown at once when nothing is", async () => {
    const { confirm, confirmLater, pending, settle } = useConfirmDialog();
    let still = true;
    void confirm({ title: "read", message: "" });
    const stale = confirmLater({ title: "stale", message: "" }, () => still);
    const next = confirmLater({ title: "next", message: "" });
    still = false;
    settle(false);
    expect(await stale).toBe(false);
    await nextTick();
    expect(pending.value?.title).toBe("next");
    settle(true);
    expect(await next).toBe(true);
    void confirmLater({ title: "alone", message: "" });
    expect(pending.value?.title).toBe("alone");
  });

  it("the one on screen closes, as a no, when it has no object left; the next one shows", async () => {
    const { confirmLater, pending, settle } = useConfirmDialog();
    const still = ref(true);
    const shown = confirmLater({ title: "shown", message: "" }, () => still.value);
    const next = confirmLater({ title: "next", message: "" });
    expect(pending.value?.title).toBe("shown");
    still.value = false;
    expect(await shown).toBe(false);
    await nextTick();
    expect(pending.value?.title).toBe("next");
    // An answered question watches nothing any more.
    still.value = true;
    await nextTick();
    still.value = false;
    await nextTick();
    expect(pending.value?.title).toBe("next");
    settle(true);
    expect(await next).toBe(true);
  });

  it("the interface goes away: every question ends, as a no", async () => {
    const scope = effectScope();
    const { confirm, confirmLater } = scope.run(() => useConfirmDialog())!;
    const all = [confirm({ title: "a", message: "" }), confirmLater({ title: "b", message: "" })];
    scope.stop();
    expect(await Promise.all(all)).toEqual([false, false]);
  });
});
