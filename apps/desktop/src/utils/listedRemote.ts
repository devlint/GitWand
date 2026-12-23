import { gitExec } from "./backend";

/**
 * Whether `remote` is the name of one of the repository's remotes, the only
 * ones the backend fetches. Git's configuration may hold an address instead
 * (`gh pr checkout` of a fork writes one in `branch.<b>.pushRemote`). When the
 * names cannot be read, false: nothing can be checked then.
 */
export async function isListedRemote(cwd: string, remote: string): Promise<boolean> {
  return (await remoteNames(cwd))?.includes(remote) ?? false;
}

/**
 * Whether what git's configuration calls a remote is an address. The plain
 * name of a remote this repository does not have (a global
 * `remote.pushDefault`) is none. When the names cannot be read, true: nothing
 * can be checked then. Same rule as the status's `pushToAddress`.
 */
export async function isAddress(cwd: string, remote: string): Promise<boolean> {
  if (remote === "" || remote === ".") return false;
  const names = await remoteNames(cwd);
  return names === null || (!names.includes(remote) && (remote === ".." || /[\\/:]/.test(remote)));
}

async function remoteNames(cwd: string): Promise<string[] | null> {
  const r = await gitExec(cwd, ["remote"]).catch(() => null);
  return r?.exitCode === 0 ? r.stdout.split("\n").map((name) => name.trim()) : null;
}
