import { gitFetch } from "../utils/backend";
import { isListedRemote } from "../utils/listedRemote";
import { tw } from "../utils/workspaceStrings";

/** Fetches `remote`, or says it could not be checked when it is no remote's name (`isListedRemote`). */
export async function fetchListedRemote(cwd: string, remote: string): Promise<{ success: boolean; message: string }> {
  if (!(await isListedRemote(cwd, remote))) return { success: false, message: tw("freshness.state.failed") };
  return gitFetch(cwd, undefined, remote);
}
