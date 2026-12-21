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
};
