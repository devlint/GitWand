/**
 * Test-only: what `WorkspaceBots.test.ts`'s mocked modules read and record. Imports nothing that
 * is mocked, so a mock factory can load it.
 */
import type { RepoActionFile } from "../../utils/backend-actions";

export const botsFake = {
  /** What `run_bots_list` lists. */
  files: [] as RepoActionFile[],
  /** Each `ActionRun.runByKey` call's arguments. */
  runByKey: [] as unknown[][],
  /** When set, the next `runByKey` answers this instead of the real launch (a refusal). */
  refuseNext: null as string | null,
  /** The workspace's Action launcher, to start a launch of its own from a test. */
  launch: null as null | { run: { runByKey(...args: never[]): Promise<string | null> } },
};
