/**
 * WorkspaceBody's `watch(repoWatcher.restarting, …)`: when a restarted watch
 * has settled (true -> false), the Files or Integration mode on screen reads
 * once more. WorkspaceBody builds its own watcher and a dozen services, so it
 * is not mounted here: the watch block is cut out of the component's source
 * and run against real Vue refs, with the mode maps stubbed.
 */
import { describe, it, expect, vi } from "vitest";
import { nextTick, ref, watch } from "vue";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const source = readFileSync(resolve(__dirname, "../WorkspaceBody.vue"), "utf-8");
const start = source.indexOf("watch(repoWatcher.restarting,");
const block = start < 0 ? "" : source.slice(start, source.indexOf("\n});", start) + 4);

function setup(mode: "files" | "integration" | "session", path: string | null = "/wt") {
  const restarting = ref(false);
  const selectedPath = ref<string | null>(path);
  const selectedMode = ref(mode);
  const files = { catchUp: vi.fn() };
  const integration = { catchUp: vi.fn() };
  const run = new Function(
    "watch", "repoWatcher", "selectedPath", "selectedMode", "filesModes", "integrationModes",
    block,
  );
  run(
    watch,
    { restarting },
    selectedPath,
    selectedMode,
    new Map([["/wt", files]]),
    new Map([["/wt", integration]]),
  );
  return { restarting, selectedPath, files, integration };
}

describe("WorkspaceBody — catch-up when the watch restart settles", () => {
  it("the watch block is found in the component", () => {
    expect(block).toContain("catchUp()");
  });

  it("true -> false: the Files mode on screen catches up, once; Integration does not", async () => {
    const t = setup("files");
    t.restarting.value = true;
    await nextTick();
    expect(t.files.catchUp).not.toHaveBeenCalled(); // not at the start of the restart
    t.restarting.value = false;
    await nextTick();
    expect(t.files.catchUp).toHaveBeenCalledTimes(1);
    expect(t.integration.catchUp).not.toHaveBeenCalled();
  });

  it("true -> false: the Integration mode on screen catches up", async () => {
    const t = setup("integration");
    t.restarting.value = true;
    await nextTick();
    t.restarting.value = false;
    await nextTick();
    expect(t.integration.catchUp).toHaveBeenCalledTimes(1);
    expect(t.files.catchUp).not.toHaveBeenCalled();
  });

  it("another mode, or no selected task: nothing catches up", async () => {
    const s = setup("session");
    s.restarting.value = true;
    await nextTick();
    s.restarting.value = false;
    await nextTick();
    expect(s.files.catchUp).not.toHaveBeenCalled();
    expect(s.integration.catchUp).not.toHaveBeenCalled();

    const n = setup("files", null);
    n.restarting.value = true;
    await nextTick();
    n.restarting.value = false;
    await nextTick();
    expect(n.files.catchUp).not.toHaveBeenCalled();
  });
});
