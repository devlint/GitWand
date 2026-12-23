import { gitExec } from "./backend";

/**
 * Whether `remote` is the name of one of the repository's remotes, the only
 * ones the backend fetches. Git's configuration may hold an address instead
 * (`gh pr checkout` of a fork writes one in `branch.<b>.pushRemote`). When the
 * names cannot be read, false: nothing can be checked then.
 */
export async function isListedRemote(cwd: string, remote: string): Promise<boolean> {
  const r = await gitExec(cwd, ["remote"]).catch(() => null);
  return r?.exitCode === 0 && r.stdout.split("\n").some((name) => name.trim() === remote);
}
