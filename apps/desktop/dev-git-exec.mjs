/**
 * What `/api/git-exec` runs: the twin of `src-tauri/src/git/exec.rs`, same
 * table (`exec_allowed.json`), same refusals. An allowlist: git accepts any
 * unambiguous abbreviation of an option, and has too many that name a file or
 * a program, for a list of forbidden ones to hold.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

const ALLOWED = JSON.parse(readFileSync(new URL("./src-tauri/src/git/exec_allowed.json", import.meta.url), "utf-8"));

/**
 * Mirrors `check_revision` in `git/parse.rs`: a revision git cannot read as an
 * option, nor as a path outside the repository (`git diff` then compares any
 * two files, as with `--no-index`).
 */
export function checkRevision(rev) {
  if (rev.startsWith("-") || leavesRepository(rev)) throw new Error(`not a revision: ${rev}`);
  return rev;
}

/** The names of the repository's remotes. Mirrors `remote_names`. */
export function remoteNames(cwd, git = "git") {
  return execFileSync(git, ["remote"], { cwd, encoding: "utf-8" }).split("\n").filter(Boolean);
}

/**
 * Mirrors `listed_remote` in `commands/ops.rs`: a remote by its name. git would
 * also take an address, a folder or a program to run (`ext::…`), and read a
 * listed name that starts with `-` as an option.
 */
export function checkListedRemote(cwd, remote, git) {
  if (remote !== "" && !remote.startsWith("-") && remoteNames(cwd, git).includes(remote)) return;
  throw new Error(`not a remote of this repository: ${withoutUserInfo(remote)}`);
}

/** Mirrors `without_user_info`: an address without the password or token before its host. */
function withoutUserInfo(given) {
  const scheme = given.indexOf("://");
  const start = scheme < 0 ? 0 : scheme + 3;
  const at = given.lastIndexOf("@");
  return at >= start && given.includes(":") ? given.slice(0, start) + given.slice(at + 1) : given;
}

/**
 * Mirrors `check_rebase_step` in `commands/ops.rs`: a line of the interactive
 * rebase as the interface writes it. git's other verbs run a command or move
 * refs.
 */
export function checkRebaseStep(line) {
  if (!/^(pick|reword|edit|squash|fixup|drop) [0-9a-f]{4,64}( [^\n]*)?$/.test(line)) {
    throw new Error(`not a rebase step: ${line}`);
  }
}

/** Mirrors `leaves_repository`. */
const leavesRepository = (arg) => /^[\\/]/.test(arg) || isAbsolute(arg) || arg.split(/[\\/]/).includes("..");

/**
 * Throws unless `args` is a command the frontend asks for. `remotes` gives the
 * names of the repository's remotes. Mirrors `check_exec`.
 */
export function checkGitExec(args, remotes) {
  if (args.length === 0) throw new Error("No arguments provided");
  const refuse = (arg) => { throw new Error(`not allowed through git_exec: ${arg}`); };
  if (!args.every((a) => typeof a === "string")) refuse("an argument that is not text");

  let i = 0;
  for (; args[i]?.startsWith("-"); i++) {
    if (ALLOWED.global.includes(args[i])) continue;
    if (args[i] !== "-c") refuse(args[i]);
    i++;
    if (!ALLOWED.config.includes(args[i])) refuse(`-c ${args[i] ?? ""}`);
  }
  const name = args[i] ?? "";
  const command = Object.hasOwn(ALLOWED.commands, name) ? ALLOWED.commands[name] : refuse(name);
  const rest = args.slice(i + 1);
  if (command.needsOption && !rest[0]?.startsWith("-")) refuse(name);

  const names = [];
  for (let n = 0; n < rest.length; n++) {
    const arg = rest[n];
    if (arg === "--" && command.paths) {
      const outside = rest.slice(n + 1).find(leavesRepository);
      if (outside !== undefined) refuse(outside);
      break;
    }
    if (command.values?.includes(arg)) {
      n++;
      if (n === rest.length) refuse(arg);
    } else if (arg.startsWith("-")) {
      const known =
        command.flags?.includes(arg) ||
        command.prefixes?.some((p) => arg.startsWith(p)) ||
        (command.counts && /^-n?[0-9]+$/.test(arg));
      if (!known) refuse(arg);
    } else {
      if (leavesRepository(arg)) refuse(arg);
      if (names.length === 0 && command.first && !command.first.includes(arg)) refuse(`${name} ${arg}`);
      names.push(arg);
    }
  }
  if (names.length > (command.max ?? Infinity)) refuse(`${name} ${names.at(-1)}`);
  if (command.pushesTag) {
    // A remote by its name: git would take a path or an address as well, and
    // run what a repository there says.
    const [remote, ref] = names;
    if (!ref?.startsWith("refs/tags/") || ref.includes(":")) refuse(`${name} ${ref ?? ""}`);
    if (!remotes().includes(remote)) refuse(`${name} ${remote}`);
  }
}
