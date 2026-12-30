/**
 * The push block of a background run, for the dev-server: the mirror of
 * `src-tauri/src/commands/run_push_block.rs` (parity: `runs` actions
 * `push-block-env`, `inherited-config`, `git-version`, `apply-push-block` and
 * `push-shim`, in `tests/parity/run-push-block.test.mjs`).
 *
 * Two layers, put on every run turn's environment:
 *
 * 1. The env layer: config entries through the environment only, in
 *    `GIT_CONFIG_PARAMETERS` (the env form of `git -c`), after any inherited
 *    value so ours come last and win. Any `git push` the run or its children
 *    start then fails before any network access; commits, hooks and fetches
 *    are untouched, and nothing is written in the repository.
 * 2. The `git` shim: a directory written under the folder it is given
 *    (`gitwand-push-block-<uid>/<hash>/`: `git`, a POSIX `sh` script,
 *    `git.cmd` for cmd and PowerShell, `params`, the block's own entries,
 *    `cmds`, the real git's own commands from `git --list-cmds=main,others`
 *    when the shim is written (helpers and the `git-<name>` programs then on
 *    `PATH` included), and, on Unix, `exec/`, the exec-path mirror),
 *    prepended to the run's `PATH`. After git's global options it runs the
 *    subcommand only when it is in `cmds`, so an alias never runs; it refuses
 *    `push`, `send-pack` and `http-push` by name, an unknown global option,
 *    and `--exec-path=<dir>`; with no subcommand git runs. A git that cannot
 *    list its commands (before 2.18) or tell its exec path refuses the turn
 *    (`SHIM_NO_LIST_SENTENCE`). It runs the command with the real git (an
 *    absolute path) after appending the block's entries to whatever
 *    `GIT_CONFIG_PARAMETERS` the shell has then; a shim that finds itself
 *    again more than 8 deep stops. QA found that Claude Code rebuilds
 *    `GIT_CONFIG_PARAMETERS` in its tool shells; a directory prepended to
 *    `PATH` survives.
 * 3. The exec-path mirror (Unix): git puts its exec path ahead of `PATH` for
 *    every program it starts (`rebase --exec`, `bisect run`, `submodule
 *    foreach`, hooks, its own `git` calls). The shim runs the real git with
 *    `GIT_EXEC_PATH` set to `exec/`, a mirror of `git --exec-path`: a symlink
 *    per entry, except `git` (the shim) and `git-push`, `git-send-pack`,
 *    `git-http-push` (refusing stubs), so every `git` a child of git runs is
 *    the shim again. The exec path and its entries are part of the hash.
 *
 * - `url.gitwand-push-blocked:///.pushInsteadOf` = `""` rewrites every push
 *   URL of a remote without an explicit `pushurl`, and every URL or path given
 *   to `git push`, to a transport that does not exist.
 * - For each remote with an explicit `pushurl`, `remote.<name>.pushurl` = `""`
 *   clears the list (Git 2.46.0+), so the push falls back to `url`, which the
 *   rule above rewrites. Never an `insteadOf` rule (it rewrites fetch URLs
 *   too), never an added pushurl value (git pushes to every value).
 *
 * `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` are not used (an agent that drops
 * names containing `KEY` would keep a lone count, and every git command would
 * die); an inherited trio is folded into `GIT_CONFIG_PARAMETERS`, ahead of the
 * inherited parameters and the block, and removed from the child.
 *
 * Known limits: `gh` or a forge API called directly; an agent that runs git by
 * its absolute path, or edits `PATH`, skips the shim (then `git send-pack
 * <url>`, an alias, or a cleared environment get through); on Windows there is
 * no mirror, so a command git itself runs (`rebase --exec`, a hook) finds the
 * real git first, where only the env layer holds and a cleared environment
 * gets through, and `GIT_CONFIG_GLOBAL` / `GIT_CONFIG_PARAMETERS` /
 * `GIT_CONFIG_COUNT` set in the shell can bring a push URL to such a git
 * (Windows only: on Unix it meets the mirror); a `git-<name>` program already
 * on the run's `PATH` that publishes with its own network code (`git lfs
 * push`), like `gh`; a `git-<name>` program added to `PATH` after the turn
 * started is refused (not in `cmds`); `git.cmd` is only checked
 * as text by the tests, and cmd splits unquoted words at `=`, `,`, `;` where
 * git does not, so an unquoted global option value holding one of them and a
 * command name can hide the subcommand git runs; another, older `git` on the
 * agent's PATH (below 2.46, a remote's own push URL).
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, renameSync, statSync, symlinkSync, unlinkSync, writeSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

/** The `url.<base>` section whose `pushInsteadOf` blocks every push. */
export const PUSH_BLOCK_BASE = "url.gitwand-push-blocked:///";

export const OLD_GIT_PUSHURL_SENTENCE =
  "A remote of this repository has its own push URL: blocking its pushes needs Git 2.46 or later.";

export const CONFIG_UNREADABLE_SENTENCE =
  "GitWand could not read this repository's Git configuration, so it cannot hold this session's git commands.";

/** An empty `remote.<name>.pushurl` clears the list (git `remote.c`, 2.46.0). */
const PUSHURL_RESET_MIN = [2, 46];

const U32_MAX = 4294967295;
const USIZE_MAX = 18446744073709551615n;

/** Rust's `u32::from_str`: an optional `+`, then ASCII digits, no overflow. */
function parseU32(s) {
  if (!/^\+?[0-9]+$/.test(s)) return null;
  const n = Number(s);
  return n <= U32_MAX ? n : null;
}

/** `"git version 2.39.3 (Apple Git-145)"` -> `[2, 39]`; `null` when unreadable. */
export function parseGitVersion(text) {
  const t = String(text).trim();
  if (!t.startsWith("git version ")) return null;
  const parts = t.slice("git version ".length).split(/[^0-9]/);
  if (parts.length < 2) return null;
  const major = parseU32(parts[0]);
  const minor = parseU32(parts[1]);
  return major === null || minor === null ? null : [major, minor];
}

/**
 * The entries of the block: the `pushInsteadOf` rule, then one empty
 * `remote.<name>.pushurl` per remote with an explicit push URL, in order,
 * deduplicated.
 */
export function pushBlockEntries(pushurlRemotes) {
  const out = [[`${PUSH_BLOCK_BASE}.pushInsteadOf`, ""]];
  for (const name of pushurlRemotes) {
    const key = `remote.${name}.pushurl`;
    if (!out.some(([k]) => k === key)) out.push([key, ""]);
  }
  return out;
}

/** git's `sq_quote`: single quotes, with `'` and `!` written `'\''` / `'\!'`. */
function sqQuote(s) {
  return `'${s.replace(/['!]/g, (c) => `'\\${c}'`)}'`;
}

/**
 * One `GIT_CONFIG_PARAMETERS` entry: `'key=value'`, or `'key'='value'` for a
 * key with an `=` (git reads that form from 2.31; such a key is a pushurl
 * reset, only sent to a git of 2.46 or later).
 */
export function configParameter(key, value) {
  return key.includes("=") ? `${sqQuote(key)}=${sqQuote(value)}` : sqQuote(`${key}=${value}`);
}

/** `[["GIT_CONFIG_PARAMETERS", inherited (if any) + the entries]]`. */
export function pushBlockEnv(inheritedParams, entries) {
  const parts = [];
  const p = inheritedParams == null ? "" : inheritedParams.trim();
  if (p) parts.push(p);
  for (const [k, v] of entries) parts.push(configParameter(k, v));
  return [["GIT_CONFIG_PARAMETERS", parts.join(" ")]];
}

/** A name git reads as env config. */
export function isEnvConfig(name) {
  return name === "GIT_CONFIG_COUNT" || name === "GIT_CONFIG_PARAMETERS" || name.startsWith("GIT_CONFIG_KEY_") || name.startsWith("GIT_CONFIG_VALUE_");
}

/** Rust's `usize::from_str` on a trimmed count, or `null`. */
function parseCount(s) {
  const t = s.trim();
  if (!/^\+?[0-9]+$/.test(t)) return null;
  const n = BigInt(t);
  return n <= USIZE_MAX ? n : null;
}

/**
 * The child's inherited env config, folded: `{ params, count }`. `params` is
 * the `GIT_CONFIG_COUNT` entries then the inherited `GIT_CONFIG_PARAMETERS`
 * (null when nothing), `count` the trio's size (null without a trio). A count
 * that is not a number, a missing or empty `GIT_CONFIG_KEY_n` or a missing
 * `GIT_CONFIG_VALUE_n` throws `CONFIG_UNREADABLE_SENTENCE`.
 */
export function inheritedConfig(env) {
  const refuse = () => new Error(CONFIG_UNREADABLE_SENTENCE);
  const parts = [];
  let count = null;
  if (env.GIT_CONFIG_COUNT !== undefined) {
    const n = parseCount(String(env.GIT_CONFIG_COUNT));
    if (n === null) throw refuse();
    for (let i = 0n; i < n; i++) {
      const k = env[`GIT_CONFIG_KEY_${i}`];
      const v = env[`GIT_CONFIG_VALUE_${i}`];
      if (k === undefined || v === undefined || k === "") throw refuse();
      parts.push(configParameter(String(k), String(v)));
    }
    count = Number(n);
  }
  const p = env.GIT_CONFIG_PARAMETERS === undefined ? "" : String(env.GIT_CONFIG_PARAMETERS).trim();
  if (p) parts.push(p);
  return { params: parts.length ? parts.join(" ") : null, count };
}

/** Remote names from `git config -z --get-regexp` records `key\nvalue\0`. */
function parsePushurlRemotes(stdout) {
  const out = [];
  for (const record of stdout.split("\0")) {
    const key = record.split("\n")[0];
    // Rust's strip_prefix then strip_suffix: "remote.pushurl" is no match.
    if (key.length < "remote.".length + ".pushurl".length) continue;
    if (!key.startsWith("remote.") || !key.endsWith(".pushurl")) continue;
    const name = key.slice("remote.".length, key.length - ".pushurl".length);
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * `env` with, as env config, only `inherited.params` (in
 * `GIT_CONFIG_PARAMETERS`): every other env-config variable removed.
 */
function withEnvConfig(env, params) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!isEnvConfig(k)) out[k] = v;
  if (params != null) out.GIT_CONFIG_PARAMETERS = params;
  return out;
}

/**
 * The remotes with an explicit `pushurl` that `git config` reads in `cwd`
 * (all scopes), under the child's environment `env` with only its folded env
 * config. Exit 1 is no match; any other failure throws
 * `CONFIG_UNREADABLE_SENTENCE` (fail closed).
 */
export function devRemotesWithPushurl(cwd, env, inherited, { git = "git" } = {}) {
  const r = spawnSync(git, ["config", "-z", "--get-regexp", "^remote\\..*\\.pushurl$"], {
    cwd,
    env: withEnvConfig(env, inherited.params),
    encoding: "utf-8",
    windowsHide: true,
  });
  if (r.error) throw new Error(CONFIG_UNREADABLE_SENTENCE);
  if (r.status === 0) return parsePushurlRemotes(r.stdout ?? "");
  if (r.status === 1) return [];
  throw new Error(CONFIG_UNREADABLE_SENTENCE);
}

const versions = new Map();

/** The version of `git`, asked once per binary. */
export function devGitVersion(git = "git") {
  if (versions.has(git)) return versions.get(git);
  const r = spawnSync(git, ["--version"], { encoding: "utf-8", windowsHide: true });
  const v = !r.error && r.status === 0 ? parseGitVersion(r.stdout ?? "") : null;
  versions.set(git, v);
  return v;
}

const atLeast = (v, min) => v != null && (v[0] > min[0] || (v[0] === min[0] && v[1] >= min[1]));

/**
 * The run's environment: a new object, `baseEnv` with one
 * `GIT_CONFIG_PARAMETERS` (inherited first, the block last) and no
 * `GIT_CONFIG_COUNT` trio. Throws `CONFIG_UNREADABLE_SENTENCE` (a malformed
 * trio, a config git cannot read) or `OLD_GIT_PUSHURL_SENTENCE` (a remote with
 * its own push URL, and a git below 2.46 or of unknown version).
 * `version` (`[maj, min]` or null) overrides asking `git`. Then the shim layer
 * (`applyPushShim`, under `temp`): `NO_GIT_SENTENCE` or
 * `SHIM_UNWRITABLE_SENTENCE` when it cannot be put. `guard`: what is held
 * (`GUARD_RUN`); without `push`, the shim layer only. `who`: the project's identity
 * (`identityEntries`), in the environment alone on Windows. Mirror of `apply_guard`.
 */
export function devApplyPushBlock(baseEnv, cwd, { git = "git", version, temp = tmpdir(), guard = GUARD_RUN, who = [] } = {}) {
  if (!guard.push) return applyPushShim({ ...baseEnv }, temp, git, [], guard);
  const inherited = inheritedConfig(baseEnv);
  const remotes = devRemotesWithPushurl(cwd, baseEnv, inherited, { git });
  if (remotes.length) {
    const v = version === undefined ? devGitVersion(git) : version;
    if (!atLeast(v, PUSHURL_RESET_MIN)) throw new Error(OLD_GIT_PUSHURL_SENTENCE);
  }
  const out = { ...baseEnv };
  if (inherited.count !== null) {
    delete out.GIT_CONFIG_COUNT;
    for (let i = 0; i < inherited.count; i++) {
      delete out[`GIT_CONFIG_KEY_${i}`];
      delete out[`GIT_CONFIG_VALUE_${i}`];
    }
  }
  const block = pushBlockEntries(remotes);
  const entries = [...who, ...block];
  out.GIT_CONFIG_PARAMETERS = pushBlockEnv(inherited.params, entries)[0][1];
  return applyPushShim(out, temp, git, isWindows ? block : entries, guard);
}

// ── The `git` shim (second layer) ───────────────────────────────────────────

/** What the shim prints when it refuses a push. */
export const SHIM_REFUSAL_SENTENCE = "GitWand blocks pushes from background runs: this run cannot push. Leave the push to the person.";

/** What the shim prints when it refuses a push in an agent tab. */
export const PUSH_REFUSAL_SENTENCE = "GitWand guardrail: this task does not push. Leave the push to the person.";

/** What the shim prints when it refuses a command that commits. */
export const COMMIT_REFUSAL_SENTENCE = "GitWand guardrail: this task does not commit. Leave the changes uncommitted: the person commits.";

/** What the shim prints for an alias, or an option it cannot read past. */
export const OTHER_REFUSAL_SENTENCE = "GitWand guardrail: git runs only its own commands in this session, not an alias or an option GitWand does not know.";

/** The file a session's shim adds `<rule>\t<command>` to when it refuses. */
export const GUARD_LOG_ENV = "GITWAND_GUARD_LOG";

/** What every background run gets: `{push, commit, tab}`, mirror of `Guard`. */
export const GUARD_RUN = Object.freeze({ push: true, commit: false, tab: false });

/** The turn is refused: no real git to put behind the shim. */
export const NO_GIT_SENTENCE = "GitWand could not find the git program, so it cannot hold this session's git commands.";

/** The turn is refused: the shim directory could not be prepared. */
export const SHIM_UNWRITABLE_SENTENCE = "GitWand could not write the git wrapper that holds this session's git commands.";

/** What the shim prints when its `params` file cannot be read. */
export const SHIM_BROKEN_SENTENCE = "GitWand's git wrapper could not read its settings, so this session cannot use git.";

/** The shim directories live in `<temp>/<prefix><uid or user name>/`. */
const SHIM_PARENT_PREFIX = "gitwand-push-block-";

/** Bumped when the shim text changes, so a new text gets a new directory. */
const SHIM_FORMAT = "gitwand-push-shim-9";

/** What the shim prints when the real git it runs finds the shim again. */
export const SHIM_LOOP_SENTENCE = "GitWand's git wrapper found itself instead of git, so this session cannot use git.";

/** The turn is refused: the real git could not list its own commands. */
export const SHIM_NO_LIST_SENTENCE = "GitWand could not list the commands of this git, so it cannot hold this session's git commands.";

/** How many shims deep a git call may go before the shim stops. */
const SHIM_MAX_DEPTH = 8;

/**
 * What the real git is asked for: its commands, without aliases. Helpers are
 * kept: git runs them through `git`, the shim again for its children.
 */
export const SHIM_LIST_CMDS = "--list-cmds=main,others";

/**
 * Global options git reads before its subcommand: those that take the next
 * argument; the `=` forms; those that take none (`--exec-path` alone prints a
 * path; `--exec-path=<dir>` is refused). Anything else that starts with `-` is
 * refused, except the options that run no command (`SHIM_NO_COMMAND`).
 */
const SHIM_OPTS_WITH_ARG = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source", "--shallow-file"];
// `--super-prefix=`: git before 2.40 passes it to its own submodule commands
const SHIM_OPTS_EQ = ["--git-dir=", "--work-tree=", "--namespace=", "--config-env=", "--attr-source=", "--super-prefix="];
const SHIM_FLAGS = [
  "--exec-path",
  "-p",
  "-P",
  "--paginate",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--no-advice",
];

/** Options in place of a subcommand that run no command of the user's. */
const SHIM_NO_COMMAND = ["--version", "-v", "--help", "-h", "--html-path", "--man-path", "--info-path", "--list-cmds=*"];

/**
 * Commands refused by name when pushes are held, and left out of `cmds`. The
 * remote helpers stay: git runs them through `git` to fetch, and they push
 * only through `git send-pack`.
 */
const PUSH_COMMANDS = ["push", "send-pack", "http-push"];

/** Commands refused by name when commits are held (not `merge`, `pull`, `rebase`). */
const COMMIT_COMMANDS = ["commit", "commit-tree", "cherry-pick", "revert", "am", "history", "replay", "fast-import"];

/** Those that leave an operation without committing, alone after the command: not refused. */
const COMMIT_UNDO = ["cherry-pick", "revert", "am"];

/** `[rule, its commands]` for each rule that holds. */
const refusedBy = (guard) => [...(guard.push ? [["push", PUSH_COMMANDS]] : []), ...(guard.commit ? [["commit", COMMIT_COMMANDS]] : [])];

/** The rule that refuses the git command `name`, or null. */
const guardRefuses = (guard, name) => refusedBy(guard).find(([, commands]) => commands.includes(name))?.[0] ?? null;

/** What the agent reads when `rule` refuses it (`other`: an alias or an unknown option). */
function guardSentence(guard, rule) {
  if (rule === "commit") return COMMIT_REFUSAL_SENTENCE;
  if (rule === "push") return guard.tab ? PUSH_REFUSAL_SENTENCE : SHIM_REFUSAL_SENTENCE;
  return guard.tab || !guard.push ? OTHER_REFUSAL_SENTENCE : SHIM_REFUSAL_SENTENCE;
}

/** The `sh` lines that refuse: the log's line (`$1` rule, `$2` command), then the sentence `$3`. */
const SH_REFUSE = [
  "gw_refuse() {",
  '\tif [ -n "${GITWAND_GUARD_LOG:-}" ]; then',
  "\t\t{ printf '%s\\t%s\\n' \"$1\" \"$2\" >>\"$GITWAND_GUARD_LOG\"; } 2>/dev/null",
  "\tfi",
  "\tprintf '%s\\n' \"$3\" >&2",
  "\texit 1",
  "}",
];

/**
 * The exec-path mirror for the real git's exec path `execPath`, whose entries
 * are `names`: `[name, "link", target]` per entry, except `git`, a link to the
 * shim `shimGit` (there even when the exec path has none), and
 * the commands `guard` refuses, `[name, "refuse", ""]`. Sorted by name (code units, as
 * Rust sorts bytes for these ASCII names).
 */
export function mirrorPlan(execPath, names, shimGit, guard = GUARD_RUN) {
  const set = new Set(names.filter((n) => n && n !== "." && n !== ".." && !/[/\\]/.test(n)));
  set.add("git");
  return [...set]
    .sort((a, b) => (Buffer.from(a) < Buffer.from(b) ? -1 : Buffer.from(a) > Buffer.from(b) ? 1 : 0))
    .map((n) => (n === "git" ? [n, "link", shimGit] : (n.startsWith("git-") && guardRefuses(guard, n.slice(4))) ? [n, "refuse", ""] : [n, "link", `${execPath}/${n}`]));
}

/** The refusing stub of the mirror for `name` (`git-push` called by its dashed name). */
export function mirrorStub(name = "git-push", guard = GUARD_RUN) {
  const command = name.replace(/^git-/, "");
  const rule = guardRefuses(guard, command) ?? "other";
  return ["#!/bin/sh", ...SH_REFUSE, `gw_refuse ${rule} ${command} ${shQuote(guardSentence(guard, rule))}`, ""].join("\n");
}

/** What the mirror adds to the shim directory's hash (empty without one). */
export function mirrorKey(execPath, names) {
  const n = [...names].sort((a, b) => (Buffer.from(a) < Buffer.from(b) ? -1 : Buffer.from(a) > Buffer.from(b) ? 1 : 0));
  return `${execPath}\0${n.join("\n")}`;
}

/** A single-quoted `sh` word. */
const shQuote = (s) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * The `cmds` file from the real git's `--list-cmds` output: each name made of
 * `A-Z a-z 0-9 . _ -`, not refused, once, in order, one per line.
 */
export function shimCmds(listOutput, guard = GUARD_RUN) {
  const seen = [];
  for (const raw of String(listOutput).split("\n")) {
    const name = raw.trim();
    if (/^[A-Za-z0-9._-]+$/.test(name) && !guardRefuses(guard, name) && !seen.includes(name)) seen.push(name);
  }
  return seen.map((n) => `${n}\n`).join("");
}

/** A path in `git.cmd`: cmd reads `%` as a variable, so it is written `%%`. */
const cmdPath = (s) => s.replace(/%/g, "%%");

const isWindows = process.platform === "win32";

/** The `params` file: the block's own entries (no inherited value) and a newline. */
export function shimParams(entries) {
  return `${pushBlockEnv(null, entries)[0][1]}\n`;
}

/** The shim directory's name: a hash of the real git, the entries, the commands, the mirror (`mirrorKey`) and what `guard` holds. */
export function shimDirName(realGit, params, cmds, mirror, guard = GUARD_RUN) {
  return createHash("sha256").update(`${SHIM_FORMAT}\0${realGit}\0${params}\0${cmds}\0${mirror}\0${guard.push} ${guard.commit} ${guard.tab}`, "utf8").digest("hex").slice(0, 32);
}


/**
 * The text of the shim files for the real git `realGit` in directory `dir`
 * (the `params` and `cmds` paths are `dir` + `/name` for `sh`, `\name` for
 * cmd): `{ git, gitCmd, params, cmds }`. With `mirror`, the `sh` shim runs
 * the real git with `GIT_EXEC_PATH` set to the mirror, `dir` + `/exec`.
 */
export function shimFiles(realGit, dir, params, cmds, mirror, guard = GUARD_RUN) {
  const withArg = SHIM_OPTS_WITH_ARG.join(" | ");
  const flags = [...SHIM_OPTS_EQ.map((o) => `${o}*`), ...SHIM_FLAGS].join(" | ");
  const noCommand = SHIM_NO_COMMAND.join(" | ");
  const other = shQuote(guardSentence(guard, "other"));
  const git = [
    "#!/bin/sh",
    "# Written by GitWand: what this session may do with git. git runs only its",
    "# own commands, listed in cmds when GitWand wrote this file (an alias never",
    "# runs), and never those refused by name below.",
    ...SH_REFUSE,
    "skip=",
    "sub=",
    'for arg in "$@"; do',
    '\tif [ -n "$skip" ]; then',
    "\t\tskip=",
    "\t\tcontinue",
    "\tfi",
    "\tcase $arg in",
    `\t--exec-path=*) gw_refuse other '' ${other} ;;`,
    `\t${withArg}) skip=1 ;;`,
    `\t${flags}) ;;`,
    "\t*)",
    "\t\tsub=$arg",
    "\t\tbreak",
    "\t\t;;",
    "\tesac",
    "done",
    ...(guard.commit
      ? [
          "gw_prev=",
          "gw_last=",
          'for arg in "$@"; do',
          "\tgw_prev=$gw_last",
          "\tgw_last=$arg",
          "done",
          '[ "$gw_prev" != "$sub" ] || case "$sub $gw_last" in',
          `${COMMIT_UNDO.flatMap((c) => [`"${c} --abort"`, `"${c} --quit"`]).join(" | ")}) sub= ;;`,
          "esac",
        ]
      : []),
    "case $sub in",
    `'' | ${noCommand}) ;;`,
    ...refusedBy(guard).map(([rule, commands]) => `${commands.join(" | ")}) gw_refuse ${rule} "$sub" ${shQuote(guardSentence(guard, rule))} ;;`),
    `-*) gw_refuse other '' ${other} ;;`,
    "*)",
    "\tgw_ok=",
    "\twhile IFS= read -r gw_c; do",
    '\t\tif [ "$gw_c" = "$sub" ]; then',
    "\t\t\tgw_ok=1",
    "\t\t\tbreak",
    "\t\tfi",
    `\tdone < ${shQuote(`${dir}/cmds`)}`,
    `\t[ -n "$gw_ok" ] || gw_refuse other '' ${other}`,
    "\t;;",
    "esac",
    "gw_depth=${GITWAND_PUSH_SHIM_DEPTH:-0}",
    "case $gw_depth in",
    "'' | *[!0-9]*) gw_depth=0 ;;",
    `???*) gw_depth=${SHIM_MAX_DEPTH} ;;`,
    "esac",
    `if [ "$gw_depth" -ge ${SHIM_MAX_DEPTH} ]; then`,
    `\tprintf '%s\\n' ${shQuote(SHIM_LOOP_SENTENCE)} >&2`,
    "\texit 1",
    "fi",
    "GITWAND_PUSH_SHIM_DEPTH=$((gw_depth + 1))",
    "export GITWAND_PUSH_SHIM_DEPTH",
    ...(guard.push
      ? [
          `IFS= read -r gw_params < ${shQuote(`${dir}/params`)} || {`,
          `\tprintf '%s\\n' ${shQuote(SHIM_BROKEN_SENTENCE)} >&2`,
          "\texit 1",
          "}",
          'GIT_CONFIG_PARAMETERS="${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }$gw_params"',
          "export GIT_CONFIG_PARAMETERS",
        ]
      : []),
    ...(mirror ? [`GIT_EXEC_PATH=${shQuote(`${dir}/exec`)}`, "export GIT_EXEC_PATH"] : []),
    `exec ${shQuote(realGit)} "$@"`,
    "",
  ].join("\n");
  const c = [
    "@echo off",
    "rem Written by GitWand: what this session may do with git. git runs only its",
    "rem own commands, listed in cmds when GitWand wrote this file (an alias never",
    "rem runs), and never those refused by name below.",
    "rem cmd splits an unquoted word at spaces, =, commas",
    "rem and semicolons: after an option that takes a value, a word that is not a",
    "rem command is taken as part of the value, the first command as the subcommand,",
    "rem and if none comes the call is refused; --exec-path followed by anything is",
    "rem refused.",
    "setlocal EnableExtensions DisableDelayedExpansion",
    'set "gw_maybe="',
    'set "gw_seen="',
    ":scan",
    'set "gw_a=%~1"',
    "if not defined gw_a goto scanend",
    'if "%gw_a:~0,12%"=="--exec-path=" goto refuse',
    'if "%gw_a%"=="--exec-path" goto execpath',
  ];
  for (const o of SHIM_OPTS_WITH_ARG) c.push(`if "%gw_a%"=="${o}" goto skiparg`);
  for (const o of SHIM_OPTS_EQ) c.push(`if "%gw_a:~0,${o.length}%"=="${o}" goto flag`);
  for (const f of SHIM_FLAGS) if (f !== "--exec-path") c.push(`if "%gw_a%"=="${f}" goto flag`);
  for (const n of SHIM_NO_COMMAND) {
    if (n.endsWith("=*")) {
      // unquoted, cmd has split `--list-cmds=x` at the `=`
      const o = n.slice(0, -2);
      c.push(`if "%gw_a:~0,${o.length}%"=="${o}" goto run`);
    } else c.push(`if "%gw_a%"=="${n}" goto run`);
  }
  c.push('if "%gw_a:~0,1%"=="-" goto refuse');
  for (const [rule, commands] of refusedBy(guard)) {
    for (const r of commands) c.push(`if /i "%gw_a%"=="${r}" goto refuse${rule}`);
  }
  // The redirection comes first: a digit before `>>` would be a handle.
  const refuse = (label, rule, command) => [
    `:refuse${label}`,
    `if defined GITWAND_GUARD_LOG >>"%GITWAND_GUARD_LOG%" echo ${rule}\t${command}`,
    `echo ${guardSentence(guard, rule)} 1>&2`,
    "exit /b 1",
  ];
  c.push(
    'set "gw_ok="',
    `for /f "usebackq delims=" %%c in ("${cmdPath(dir)}\\cmds") do if "%%c"=="%gw_a%" set "gw_ok=1"`,
    "if defined gw_ok goto run",
    "if not defined gw_maybe goto refuse",
    'set "gw_seen=1"',
    "shift",
    "goto scan",
    ":scanend",
    "if defined gw_seen goto refuse",
    "goto run",
    ":execpath",
    "shift",
    'set "gw_a=%~1"',
    "if defined gw_a goto refuse",
    "goto run",
    ":skiparg",
    'set "gw_maybe=1"',
    "shift",
    "shift",
    "goto scan",
    ":flag",
    "shift",
    "goto scan",
    ...refuse("", "other", ""),
    ...refusedBy(guard).flatMap(([rule]) => refuse(rule, rule, "%gw_a%")),
    ":run",
    'set "gw_d=0"',
    'set /a "gw_d=GITWAND_PUSH_SHIM_DEPTH" 2>nul',
    `if %gw_d% GEQ ${SHIM_MAX_DEPTH} goto loop`,
    'set /a "GITWAND_PUSH_SHIM_DEPTH=gw_d+1"',
    ...(guard.push
      ? [
          'set "gw_p="',
          `for /f "usebackq delims=" %%p in ("${cmdPath(dir)}\\params") do set "gw_p=%%p"`,
          "if defined gw_p goto params",
          `echo ${SHIM_BROKEN_SENTENCE} 1>&2`,
          "exit /b 1",
          ":params",
          "if defined GIT_CONFIG_PARAMETERS goto append",
          'set "GIT_CONFIG_PARAMETERS=%gw_p%"',
          "goto exec",
          ":append",
          'set "GIT_CONFIG_PARAMETERS=%GIT_CONFIG_PARAMETERS% %gw_p%"',
          ":exec",
        ]
      : []),
    `"${cmdPath(realGit)}" %*`,
    "exit /b %ERRORLEVEL%",
    ":loop",
    `echo ${SHIM_LOOP_SENTENCE} 1>&2`,
    "exit /b 1",
  );
  return { git, gitCmd: `${c.join("\r\n")}\r\n`, params, cmds };
}

/** `gitwand-push-block-<uid>` (Unix) or `-<user name>` (elsewhere). */
export function shimParentName() {
  if (typeof process.getuid === "function") return `${SHIM_PARENT_PREFIX}${process.getuid()}`;
  const user = (process.env.USERNAME ?? "").replace(/[^A-Za-z0-9._-]/g, "");
  return `${SHIM_PARENT_PREFIX}${user || "user"}`;
}

const unwritable = () => new Error(SHIM_UNWRITABLE_SENTENCE);

/** A directory of ours: created if missing (0700), never a symlink, owned by us, made 0700. */
function privateDir(dir) {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw unwritable();
  }
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    throw unwritable();
  }
  if (st.isSymbolicLink() || !st.isDirectory()) throw unwritable();
  if (!isWindows) {
    if (st.uid !== process.getuid()) throw unwritable();
    if ((st.mode & 0o777) !== 0o700) {
      try {
        chmodSync(dir, 0o700);
      } catch {
        throw unwritable();
      }
    }
  }
}

/** Writes `content` at `path` unless it is already there: a temp file, then a rename. */
function writeAtomic(path, content, mode) {
  try {
    const same = readFileSync(path, "utf8") === content;
    const st = lstatSync(path);
    if (same && st.isFile() && (isWindows || (st.mode & 0o777) === mode)) return;
  } catch {
    // missing or unreadable: written below
  }
  const tmp = join(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}`);
  try {
    const fd = openSync(tmp, "wx", mode);
    try {
      writeSync(fd, content);
      if (!isWindows) fchmodSync(fd, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
  } catch {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw unwritable();
  }
}

/** The parent of the shim directories, private: where a session's refusal log goes too. */
export function shimParent(temp) {
  const parent = join(temp, shimParentName());
  privateDir(parent);
  return parent;
}

/**
 * Writes the shim for `realGit`, `params` and `cmds` under
 * `<temp>/gitwand-push-block-<uid>/<hash>/` and returns that directory. The
 * same content is the same directory; no other directory is touched.
 */
export function writeShim(temp, realGit, params, cmds, exec = null, guard = GUARD_RUN) {
  // `git.cmd` quotes both paths with `"`: one inside cannot be written.
  if (realGit.includes('"') || String(temp).includes('"')) throw unwritable();
  const parent = shimParent(temp);
  const key = exec ? mirrorKey(exec.path, exec.names) : "";
  const dir = join(parent, shimDirName(realGit, params, cmds, key, guard));
  privateDir(dir);
  const files = shimFiles(realGit, dir, params, cmds, exec !== null, guard);
  writeAtomic(join(dir, "params"), files.params, 0o644);
  writeAtomic(join(dir, "cmds"), files.cmds, 0o644);
  writeAtomic(join(dir, "git.cmd"), files.gitCmd, 0o644);
  writeAtomic(join(dir, "git"), files.git, 0o755);
  if (exec) writeMirror(join(dir, "exec"), mirrorPlan(exec.path, exec.names, join(dir, "git"), guard), guard);
  return dir;
}

/**
 * Writes the mirror `plan` in `dir` (private): a symlink already pointing at
 * its target, or a stub already written, is kept; anything else is replaced
 * through a temp name and a rename.
 */
function writeMirror(dir, plan, guard) {
  privateDir(dir);
  for (const [name, kind, target] of plan) {
    const path = join(dir, name);
    if (kind === "refuse") {
      writeAtomic(path, mirrorStub(name, guard), 0o755);
      continue;
    }
    try {
      if (readlinkSync(path) === target) continue;
    } catch {
      // absent, or not a symlink: replaced below
    }
    const tmp = join(dir, `.${name}.${randomBytes(8).toString("hex")}`);
    try {
      symlinkSync(target, tmp);
      renameSync(tmp, path);
    } catch {
      try {
        unlinkSync(tmp);
      } catch {
        // nothing to clean
      }
      throw unwritable();
    }
  }
}

/** A shim directory (its parent is named `gitwand-push-block-…`), or its mirror `…/exec`. */
const isShimDirOnly = (dir) => basename(dirname(dir)).startsWith(SHIM_PARENT_PREFIX);
const isShimDir = (dir) => isShimDirOnly(dir) || (basename(dir) === "exec" && isShimDirOnly(dirname(dir)));

function isExecutable(p) {
  try {
    const st = statSync(p);
    return st.isFile() && (isWindows || (st.mode & 0o111) !== 0);
  } catch {
    return false;
  }
}

/**
 * The real git behind the shim: `binary` when it is absolute (and a file),
 * else the first `binary` on `path` (absolute entries only), past any shim
 * directory. `null` when there is none.
 */
export function resolveRealGit(binary, path) {
  if (isAbsolute(binary)) {
    try {
      return statSync(binary).isFile() ? binary : null;
    } catch {
      return null;
    }
  }
  if (/[\\/]/.test(binary) || !binary) return null;
  if (path == null) return null;
  const name = isWindows && !/\.[^.]+$/.test(binary) ? `${binary}.exe` : binary;
  for (const dir of String(path).split(delimiter)) {
    if (!dir || !isAbsolute(dir) || isShimDir(dir)) continue;
    const p = join(dir, name);
    if (isExecutable(p)) return p;
  }
  return null;
}

/** The key of `PATH` in `env` (any case on Windows), or null. */
function pathKey(env) {
  if (Object.prototype.hasOwnProperty.call(env, "PATH")) return "PATH";
  if (isWindows) return Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? null;
  return null;
}

/**
 * The commands of the real git `real` (its own, and the `git-<name>` programs
 * on `path`), as the `cmds` file; throws `SHIM_NO_LIST_SENTENCE` when it
 * cannot list them (a git older than 2.18, say) or lists none.
 */
function listCommands(real, path, guard) {
  const env = { ...process.env };
  const key = pathKey(env) ?? "PATH";
  if (path != null) env[key] = path;
  delete env.GIT_EXEC_PATH;
  const r = spawnSync(real, [SHIM_LIST_CMDS], { env, encoding: "utf8" });
  const cmds = r.status === 0 ? shimCmds(r.stdout ?? "", guard) : "";
  if (!cmds) throw new Error(SHIM_NO_LIST_SENTENCE);
  return cmds;
}

/**
 * The real git's own exec path (`git --exec-path`, without an inherited
 * `GIT_EXEC_PATH`) and its entries: `{ path, names }`; throws
 * `SHIM_NO_LIST_SENTENCE` when it cannot be read.
 */
function execListing(real, path) {
  const env = { ...process.env };
  delete env.GIT_EXEC_PATH;
  const key = pathKey(env) ?? "PATH";
  if (path != null) env[key] = path;
  const r = spawnSync(real, ["--exec-path"], { env, encoding: "utf8" });
  const execPath = (r.stdout ?? "").replace(/[\r\n]+$/, "");
  if (r.status !== 0 || !isAbsolute(execPath)) throw new Error(SHIM_NO_LIST_SENTENCE);
  try {
    return { path: execPath, names: readdirSync(execPath) };
  } catch {
    throw new Error(SHIM_NO_LIST_SENTENCE);
  }
}

/**
 * The shim layer: writes the shim for the block's `entries` and the real git
 * (`binary`, see `resolveRealGit`) under `temp`, and returns a new `env` with
 * its directory first on `PATH` (`env`'s own, else this process's). Throws
 * `NO_GIT_SENTENCE`, `SHIM_NO_LIST_SENTENCE` or `SHIM_UNWRITABLE_SENTENCE`.
 */
export function applyPushShim(env, temp, binary, entries, guard = GUARD_RUN) {
  const key = pathKey(env);
  const path = key ? env[key] : process.env.PATH;
  const real = resolveRealGit(binary, path);
  if (real === null) throw new Error(NO_GIT_SENTENCE);
  const cmds = listCommands(real, path, guard);
  // The mirror needs symlinks: not on Windows (a git started by git finds the real git first there).
  const exec = isWindows ? null : execListing(real, path);
  const dir = writeShim(temp, real, shimParams(entries), cmds, exec, guard);
  const out = { ...env };
  out[key ?? "PATH"] = path ? `${dir}${delimiter}${path}` : dir;
  return out;
}
