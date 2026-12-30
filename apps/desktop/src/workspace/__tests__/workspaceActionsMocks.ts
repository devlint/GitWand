/**
 * Test-only: the module mocks shared by the Actions shell tests (`WorkspaceActions*.test.ts`).
 * Each file keeps its `vi.mock(...)` lines (they are hoisted, so they cannot live in a helper) and
 * builds the mocked module from here with a dynamic import, as `workspaceShellMocks.ts` does.
 * This file imports nothing that is mocked, so a factory never waits on itself; the helpers that
 * mount the shell are in `workspaceActionsHarness.ts`.
 */
import { vi } from "vitest";

/** What the faked run and Actions commands record and answer. */
export const actionsFake = {
  started: [] as Array<Record<string, unknown>>,
  listing: { repoRoot: "/main-root", files: [] as unknown[], truncated: false },
  /** What `run_bots_list` lists (same root as the Actions listing). */
  bots: [] as unknown[],
};

export function resetActionsFake(): void {
  actionsFake.started = [];
  actionsFake.listing = { repoRoot: "/main-root", files: [], truncated: false };
  actionsFake.bots = [];
}

/** `utils/backend-runs`: an installed Claude-like agent; `runStart` records its options. */
export function runsBackendMock() {
  return {
    runAgentInfo: vi.fn(async () => ({ installed: true, supported: true, login: "subscription", platformRefused: false })),
    runStart: vi.fn(async (o: Record<string, unknown>) => {
      actionsFake.started.push(o);
      return 800 + actionsFake.started.length;
    }),
    runSend: vi.fn(async () => {}),
    runStop: vi.fn(async () => {}),
  };
}

/** `utils/backend-actions`: the repository listing is `actionsFake.listing`, its Bots `actionsFake.bots`. */
export function actionsBackendMock<T extends object>(real: T): T {
  return {
    ...real,
    runActionsList: vi.fn(async () => actionsFake.listing),
    runBotsList: vi.fn(async () => ({ repoRoot: actionsFake.listing.repoRoot, files: actionsFake.bots, truncated: false })),
  };
}

/** `utils/backend`: the shell's mock with the commands the Actions tests touch. */
export async function shellBackendMock<T extends object>(real: T): Promise<T> {
  const { backendMock } = await import("./workspaceShellMocks");
  return backendMock(real, {
    listDir: vi.fn(async () => {
      throw new Error("no listing in tests");
    }),
    clipboardReadText: vi.fn(async () => ""),
    clipboardWriteText: vi.fn(async () => true),
    openExternalUrl: vi.fn(async () => {}),
    worktreeHooksTrust: vi.fn(),
    worktreeRunHook: vi.fn(),
    worktreeUrl: vi.fn(async () => null),
    worktreeGuard: vi.fn(),
  });
}
