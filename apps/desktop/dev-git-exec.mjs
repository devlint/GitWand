/** Names passed to git by the dev-server, checked as the Rust side checks them. */

/** Mirrors `check_revision` in `git/parse.rs`: git would read an option (`--output=<file>`). */
export function checkRevision(rev) {
  if (rev.startsWith("-")) throw new Error(`not a revision: ${rev}`);
  return rev;
}

/** Mirrors `check_remote` in `git/parse.rs`: git would read an option. */
export function checkRemote(remote) {
  if (remote === "" || remote.startsWith("-")) throw new Error("invalid remote");
  return remote;
}
