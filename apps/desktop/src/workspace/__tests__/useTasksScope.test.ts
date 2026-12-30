// @vitest-environment jsdom
import { describe, it, expect, vi } from "vitest";
import { createApp, defineComponent, h, ref, nextTick } from "vue";
import type { WorktreeEntry } from "../../utils/backend";
import { createTasks } from "../useTasks";

const main = (path: string): WorktreeEntry => ({
  path,
  branch: "main",
  head: "abcdef1",
  is_main: true,
  is_locked: false,
  lock_reason: null,
  is_bare: false,
  is_prunable: false,
  prunable_reason: null,
});

describe("createTasks built inside a component", () => {
  it("keeps following the repositories after that component is unmounted", async () => {
    const repos = ref([
      { path: "/a", name: "a" },
      { path: "/b", name: "b" },
    ]);
    const disposeScope = vi.fn(async (_p: string) => {});
    let tasks!: ReturnType<typeof createTasks>;
    const Comp = defineComponent({
      setup() {
        tasks = createTasks({
          repos,
          list: async (p) => [main(p)],
          disposeScope,
          hasSessions: () => false,
          storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
          emptyMessage: () => "EMPTY",
          sync: async () => {
            throw new Error("no registry");
          },
          report: () => {},
          registry: { rename: async () => {}, archive: async () => {}, restore: async () => {}, forget: async () => {}, dismissPr: async () => {} },
        });
        return () => h("div");
      },
    });
    const app = createApp(Comp);
    app.mount(document.createElement("div"));
    await tasks.refreshAll();
    app.unmount();
    repos.value = [{ path: "/a", name: "a" }];
    await nextTick();
    expect(tasks.groups.value.map((g) => g.repoPath)).toEqual(["/a"]);
    expect(disposeScope).toHaveBeenCalledWith("/b");
    expect(tasks.selected.value?.path).toBe("/a");
    tasks.stop();
  });
});
