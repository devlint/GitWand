/**
 * v3.13 PR 3 — Both creation paths go through the worktree service
 * (`useWorktreeCreation` → `worktree_create`), never the old commands, and
 * App.vue registers the setup-tab runner the composable needs.
 */
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const read = (p: string) => readFileSync(resolve(__dirname, p), "utf-8");
const appVue = read("../App.vue");
const manager = read("../components/WorktreeManager.vue");
const terminalOutput = read("../composables/terminalOutput.ts");

describe("worktree creation wiring", () => {
  it("App.vue creates AI tasks through useWorktreeCreation and registers the setup runner", () => {
    expect(appVue).toMatch(/useWorktreeCreation\(\)/);
    expect(appVue).toMatch(/registerSetupRunner\(/);
    // The runner it registers runs the hook through the output router.
    expect(appVue).toMatch(/runHookTab\("setup"/);
    expect(terminalOutput).toMatch(/worktreeRunHook\(/);
    expect(appVue).not.toMatch(/scratchWorktreeCreate\(/);
  });

  it("WorktreeManager creates through useWorktreeCreation, never gitWorktreeAdd", () => {
    expect(manager).toMatch(/useWorktreeCreation\(\)/);
    expect(manager).not.toMatch(/gitWorktreeAdd\(/);
    expect(manager).toMatch(/kind: "manual"/);
  });

  it("both interfaces register the dialog that asks about a folder set by the repository", () => {
    expect(appVue).toMatch(/registerCreationConfirm\(askConfirmLater\)/);
    // Stays until closed: it says that no setup or teardown runs.
    expect(appVue).toMatch(/registerCreationWarning\(\(text\) => showDetailToast\(text, null, 0, /);
    expect(read("../workspace/WorkspaceBody.vue")).toMatch(/registerCreationConfirm\(confirmLater\)/);
  });
});
