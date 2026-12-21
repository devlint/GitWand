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
 * 2. The `git` shim: a directory written under the temp directory
 *    (`gitwand-push-block-<uid>/<hash>/`: `git`, a POSIX `sh` script,
 *    `git.cmd` for cmd and PowerShell, and `params`, the block's own entries),
 *    prepended to the run's `PATH`. It refuses `push` and `send-pack` after
 *    git's global options, and a `-c` / `--config-env` there (key cut at the
 *    first `=` for `-c`, the last for `--config-env`, as git does), a
 *    `git config` or a `git remote set-url` / `add` that names an alias, a URL
 *    rewrite, a remote's `url` or `pushurl`, or an include (any case), and
 *    `git config -e` / `--edit` / `edit`. A `git config` naming such a key runs
 *    only as a plain read: first argument `--get`, `--get-all`,
 *    `--get-regexp`, `get`, `-l`, `--list` or `list`, and no other option. It
 *    runs any other command with the real git (an absolute path)
 *    after appending the block's entries to whatever `GIT_CONFIG_PARAMETERS`
 *    the shell has then; a shim that finds itself again more than 8 deep
 *    stops. QA found that Claude Code rebuilds `GIT_CONFIG_PARAMETERS` in its
 *    tool shells; a directory prepended to `PATH` survives.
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
 * <url>`, the refused `-c` rules, `git config` and `git remote` writes, or a
 * cleared environment
 * get through); a config file edited directly, or `GIT_CONFIG_GLOBAL` /
 * `GIT_CONFIG_PARAMETERS` / `GIT_CONFIG_COUNT` set by the shell; a git global
 * option the shim does not know ends its scan (only `send-pack` gets past
 * it); `git.cmd` is only checked as text by the tests (cmd splits unquoted
 * words at `=`, `,`, `;`); another, older `git` on the agent's PATH (below
 * 2.46, a remote's own push URL).
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join } from "node:path";

/** The `url.<base>` section whose `pushInsteadOf` blocks every push. */
export const PUSH_BLOCK_BASE = "url.gitwand-push-blocked:///";

export const OLD_GIT_PUSHURL_SENTENCE =
  "A remote of this repository has its own push URL: background runs then need Git 2.46 or later, which GitWand uses to stop a run from pushing.";

export const CONFIG_UNREADABLE_SENTENCE =
  "GitWand could not read this repository's Git configuration, so it cannot stop a run from pushing.";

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
 * `SHIM_UNWRITABLE_SENTENCE` when it cannot be put.
 */
export function devApplyPushBlock(baseEnv, cwd, { git = "git", version, temp = tmpdir() } = {}) {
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
  const entries = pushBlockEntries(remotes);
  out.GIT_CONFIG_PARAMETERS = pushBlockEnv(inherited.params, entries)[0][1];
  return applyPushShim(out, temp, git, entries);
}

// ── The `git` shim (second layer) ───────────────────────────────────────────

/** What the shim prints when it refuses a push. */
export const SHIM_REFUSAL_SENTENCE = "GitWand blocks pushes from background runs: this run cannot push. Leave the push to the person.";

/** The turn is refused: no real git to put behind the shim. */
export const NO_GIT_SENTENCE = "GitWand could not find the git program, so it cannot stop a run from pushing.";

/** The turn is refused: the shim directory could not be prepared. */
export const SHIM_UNWRITABLE_SENTENCE = "GitWand could not write the git wrapper that stops a run from pushing.";

/** What the shim prints when its `params` file cannot be read. */
export const SHIM_BROKEN_SENTENCE = "GitWand's git wrapper could not read its settings, so this run cannot use git.";

/** The shim directories live in `<temp>/<prefix><uid or user name>/`. */
const SHIM_PARENT_PREFIX = "gitwand-push-block-";

/** Bumped when the shim text changes, so a new text gets a new directory. */
const SHIM_FORMAT = "gitwand-push-shim-5";

/** What the shim prints when the real git it runs finds the shim again. */
export const SHIM_LOOP_SENTENCE = "GitWand's git wrapper found itself instead of git, so this run cannot use git.";

/** How many shims deep a git call may go before the shim stops. */
const SHIM_MAX_DEPTH = 8;

/**
 * Global options git reads before its subcommand (besides `-c` and
 * `--config-env`, whose key is checked): those that take the next argument;
 * the `=` forms; those that take none. Anything else ends the scan.
 */
/** `git remote` subcommands that write a remote's URL. */
const SHIM_REMOTE_WRITES = ["set-url", "add"];

/**
 * `git config` reads: a `git config` naming a refused key runs only when its
 * first argument is one of these and no other argument is an option.
 */
const SHIM_CONFIG_READS = ["--get", "--get-all", "--get-regexp", "get", "-l", "--list", "list"];
const SHIM_OPTS_WITH_ARG = ["-C", "--git-dir", "--work-tree", "--namespace", "--attr-source", "--shallow-file"];
const SHIM_OPTS_EQ = ["--git-dir=", "--work-tree=", "--namespace=", "--exec-path=", "--attr-source="];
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

/**
 * Config keys the shim refuses on its command line (`-c`, `--config-env`) and
 * in any argument of `git config`, in any case: an alias, a URL rewrite, a remote's URL, an include. `*` is any text.
 */
const SHIM_REFUSED_KEYS = ["alias.*", "url.*.insteadof", "url.*.pushinsteadof", "remote.*.url", "remote.*.pushurl", "include.path", "includeif.*.path"];

/** `alias.*` -> `[aA][lL][iI][aA][sS].*`: an `sh` pattern in any case. */
const shAnyCase = (pattern) => pattern.replace(/[A-Za-z]/g, (c) => `[${c.toLowerCase()}${c.toUpperCase()}]`);

/** A path in `git.cmd`: cmd reads `%` as a variable, so it is written `%%`. */
const cmdPath = (s) => s.replace(/%/g, "%%");

const isWindows = process.platform === "win32";

/** The `params` file: the block's own entries (no inherited value) and a newline. */
export function shimParams(entries) {
  return `${pushBlockEnv(null, entries)[0][1]}\n`;
}

/** The shim directory's name: a hash of the real git and the entries. */
export function shimDirName(realGit, params) {
  return createHash("sha256").update(`${SHIM_FORMAT}\0${realGit}\0${params}`, "utf8").digest("hex").slice(0, 32);
}

/** A single-quoted `sh` word. */
const shQuote = (s) => `'${s.replace(/'/g, "'\\''")}'`;

/**
 * The text of the shim files for the real git `realGit` in directory `dir`
 * (the `params` path is `dir` + `/params` for `sh`, `\params` for cmd):
 * `{ git, gitCmd, params }`.
 */
export function shimFiles(realGit, dir, params) {
  const remoteWrites = SHIM_REMOTE_WRITES.join(" | ");
  const configReads = SHIM_CONFIG_READS.join(" | ");
  const withArg = SHIM_OPTS_WITH_ARG.join(" | ");
  const flags = [...SHIM_OPTS_EQ.map((o) => `${o}*`), ...SHIM_FLAGS].join(" | ");
  const keys = SHIM_REFUSED_KEYS.map(shAnyCase).join(" | ");
  const git = [
    "#!/bin/sh",
    "# Written by GitWand: the push block of a background run. A push is refused,",
    "# and so is a -c or --config-env, a git config or a git remote set-url / add",
    "# that sets an alias, a URL rewrite, a remote's URL or an include; any other",
    "# git command runs the real git with the block's settings added.",
    "gw_refuse() {",
    `\tprintf '%s\\n' ${shQuote(SHIM_REFUSAL_SENTENCE)} >&2`,
    "\texit 1",
    "}",
    "gw_key() {",
    "\tcase $1 in",
    `\t${keys}) return 0 ;;`,
    "\tesac",
    "\treturn 1",
    "}",
    "skip=",
    "sub=",
    "cfg_n=",
    "cfg_bad=",
    "cfg_read=",
    "cfg_opt=",
    'for arg in "$@"; do',
    "\tcase $sub in",
    "\t'') ;;",
    "\tconfig)",
    "\t\tcase $arg in",
    "\t\t-e | --edit) gw_refuse ;;",
    "\t\tesac",
    '\t\tif [ -z "$cfg_n" ]; then',
    "\t\t\tcfg_n=1",
    "\t\t\tcase $arg in",
    "\t\t\tedit) gw_refuse ;;",
    `\t\t\t${configReads}) cfg_read=1 ;;`,
    "\t\t\tesac",
    "\t\telse",
    "\t\t\tcase $arg in",
    "\t\t\t-*) cfg_opt=1 ;;",
    "\t\t\tesac",
    "\t\tfi",
    '\t\tgw_key "$arg" && cfg_bad=1',
    "\t\tcontinue",
    "\t\t;;",
    "\tremote)",
    "\t\tcase $arg in",
    `\t\t${remoteWrites}) gw_refuse ;;`,
    "\t\tesac",
    "\t\tcontinue",
    "\t\t;;",
    "\t*) break ;;",
    "\tesac",
    "\tcase $skip in",
    "\tkey)",
    "\t\tskip=",
    '\t\tgw_key "${arg%%=*}" && gw_refuse',
    "\t\tcontinue",
    "\t\t;;",
    "\tenvkey)",
    "\t\tskip=",
    '\t\tgw_key "${arg%=*}" && gw_refuse',
    "\t\tcontinue",
    "\t\t;;",
    "\targ)",
    "\t\tskip=",
    "\t\tcontinue",
    "\t\t;;",
    "\tesac",
    "\tcase $arg in",
    "\t-c) skip=key ;;",
    "\t--config-env) skip=envkey ;;",
    "\t--config-env=*)",
    "\t\tgw_k=${arg#--config-env=}",
    '\t\tgw_key "${gw_k%=*}" && gw_refuse',
    "\t\t;;",
    `\t${withArg}) skip=arg ;;`,
    `\t${flags}) ;;`,
    "\t*) sub=$arg ;;",
    "\tesac",
    "done",
    "case $sub in",
    "push | send-pack) gw_refuse ;;",
    "esac",
    'if [ -n "$cfg_bad" ] && { [ -z "$cfg_read" ] || [ -n "$cfg_opt" ]; }; then',
    "\tgw_refuse",
    "fi",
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
    `IFS= read -r gw_params < ${shQuote(`${dir}/params`)} || {`,
    `\tprintf '%s\\n' ${shQuote(SHIM_BROKEN_SENTENCE)} >&2`,
    "\texit 1",
    "}",
    'GIT_CONFIG_PARAMETERS="${GIT_CONFIG_PARAMETERS:+$GIT_CONFIG_PARAMETERS }$gw_params"',
    "export GIT_CONFIG_PARAMETERS",
    `exec ${shQuote(realGit)} "$@"`,
    "",
  ].join("\n");
  const c = [
    "@echo off",
    "rem Written by GitWand: the push block of a background run. A push is refused,",
    "rem and so is a -c or --config-env, a git config or a git remote set-url / add",
    "rem that sets an alias, a URL rewrite, a remote's URL or an include; any other",
    "rem git command runs the real git with the block's settings added. cmd splits",
    "rem an unquoted word at spaces, =, commas and semicolons: after an option that",
    "rem takes a value, every bare word up to the next option is checked for push",
    "rem and send-pack too, and a --config-env key is cut at its last = only when",
    "rem the word is quoted.",
    "setlocal EnableExtensions DisableDelayedExpansion",
    'set "gw_maybe="',
    'set "gw_cfg="',
    'set "gw_cfgbad="',
    'set "gw_cfgread="',
    'set "gw_cfgn="',
    'set "gw_cfgopt="',
    ":scan",
    'set "gw_a=%~1"',
    "if not defined gw_a goto run",
  ];
  c.push('if "%gw_a%"=="-c" goto keyc', 'if "%gw_a%"=="--config-env" goto keyenv');
  c.push('if "%gw_a:~0,13%"=="--config-env=" goto keyeq');
  for (const o of SHIM_OPTS_WITH_ARG) c.push(`if "%gw_a%"=="${o}" goto skiparg`);
  for (const o of SHIM_OPTS_EQ) c.push(`if "%gw_a:~0,${o.length}%"=="${o}" goto flag`);
  for (const f of SHIM_FLAGS) c.push(`if "%gw_a%"=="${f}" goto ${f === "--exec-path" ? "flagmaybe" : "flag"}`);
  c.push(
    'if "%gw_a:~0,1%"=="-" goto run',
    'if /i "%gw_a%"=="push" goto refuse',
    'if /i "%gw_a%"=="send-pack" goto refuse',
    'if /i "%gw_a%"=="config" goto subconfig',
    'if /i "%gw_a%"=="remote" goto subremote',
    "if not defined gw_maybe goto run",
    "shift",
    "goto scan",
    ":keyc",
    "shift",
    'set "gw_k=%~1"',
    'set "gw_cut=first"',
    "goto checkkey",
    ":keyenv",
    "shift",
    'set "gw_k=%~1"',
    'set "gw_cut=last"',
    "goto checkkey",
    ":keyeq",
    'set "gw_k=%gw_a:~13%"',
    'set "gw_cut=last"',
    "goto checkkey",
    ":subconfig",
    'set "gw_cfg=1"',
    ":cfgnext",
    "shift",
    'set "gw_k=%~1"',
    "if not defined gw_k goto cfgdone",
    'if /i "%gw_k%"=="push" goto refuse',
    'if /i "%gw_k%"=="send-pack" goto refuse',
    'if "%gw_k%"=="-e" goto refuse',
    'if "%gw_k%"=="--edit" goto refuse',
    "if defined gw_cfgn goto cfgrest",
    'set "gw_cfgn=1"',
    'if "%gw_k%"=="edit" goto refuse',
    ...SHIM_CONFIG_READS.map((r) => `if "%gw_k%"=="${r}" set "gw_cfgread=1"`),
    "goto cfgkey",
    ":cfgrest",
    'if "%gw_k:~0,1%"=="-" set "gw_cfgopt=1"',
    ":cfgkey",
    'set "gw_cut=none"',
    ":checkkey",
    "if not defined gw_k goto keyok",
    'if "%gw_cut%"=="first" for /f "delims==" %%k in ("%gw_k%") do set "gw_k=%%k"',
    "setlocal EnableDelayedExpansion",
    'set "gw_n="',
    'if "!gw_cut!"=="last" for /l %%i in (0,1,8191) do if "!gw_k:~%%i,1!"=="=" set "gw_n=%%i"',
    'if defined gw_n for %%n in (!gw_n!) do set "gw_k=!gw_k:~0,%%n!"',
  );
  for (const k of SHIM_REFUSED_KEYS) {
    const star = k.indexOf("*");
    if (star < 0) c.push(`if /i "!gw_k!"=="${k}" goto refusekey`);
    else {
      const pre = k.slice(0, star);
      const post = k.slice(star + 1);
      c.push(
        post
          ? `if /i "!gw_k:~0,${pre.length}!"=="${pre}" if /i "!gw_k:~-${post.length}!"=="${post}" goto refusekey`
          : `if /i "!gw_k:~0,${pre.length}!"=="${pre}" goto refusekey`,
      );
    }
  }
  c.push(
    "endlocal",
    ":keyok",
    "if defined gw_cfg goto cfgnext",
    'set "gw_maybe=1"',
    "shift",
    "goto scan",
    ":refusekey",
    "endlocal",
    'if defined gw_cfg (set "gw_cfgbad=1" & goto cfgnext)',
    "goto refuse",
    ":cfgdone",
    "if defined gw_cfgbad if not defined gw_cfgread goto refuse",
    "if defined gw_cfgbad if defined gw_cfgopt goto refuse",
    "goto run",
    ":subremote",
    "shift",
    'set "gw_a=%~1"',
    "if not defined gw_a goto run",
    'if /i "%gw_a%"=="set-url" goto refuse',
    'if /i "%gw_a%"=="add" goto refuse',
    'if /i "%gw_a%"=="push" goto refuse',
    'if /i "%gw_a%"=="send-pack" goto refuse',
    "goto subremote",
    ":skiparg",
    'set "gw_maybe=1"',
    "shift",
    "shift",
    "goto scan",
    ":flagmaybe",
    'set "gw_maybe=1"',
    ":flag",
    "shift",
    "goto scan",
    ":refuse",
    `echo ${SHIM_REFUSAL_SENTENCE} 1>&2`,
    "exit /b 1",
    ":run",
    'set "gw_d=0"',
    'set /a "gw_d=GITWAND_PUSH_SHIM_DEPTH" 2>nul',
    `if %gw_d% GEQ ${SHIM_MAX_DEPTH} goto loop`,
    'set /a "GITWAND_PUSH_SHIM_DEPTH=gw_d+1"',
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
    `"${cmdPath(realGit)}" %*`,
    "exit /b %ERRORLEVEL%",
    ":loop",
    `echo ${SHIM_LOOP_SENTENCE} 1>&2`,
    "exit /b 1",
  );
  return { git, gitCmd: `${c.join("\r\n")}\r\n`, params };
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

/**
 * Writes the shim for `realGit` and `params` under
 * `<temp>/gitwand-push-block-<uid>/<hash>/` and returns that directory. The
 * same content is the same directory; no other directory is touched.
 */
export function writeShim(temp, realGit, params) {
  // `git.cmd` quotes both paths with `"`: one inside cannot be written.
  if (realGit.includes('"') || String(temp).includes('"')) throw unwritable();
  const parent = join(temp, shimParentName());
  privateDir(parent);
  const dir = join(parent, shimDirName(realGit, params));
  privateDir(dir);
  const files = shimFiles(realGit, dir, params);
  writeAtomic(join(dir, "params"), files.params, 0o644);
  writeAtomic(join(dir, "git.cmd"), files.gitCmd, 0o644);
  writeAtomic(join(dir, "git"), files.git, 0o755);
  return dir;
}

/** A shim directory: its parent is named `gitwand-push-block-…`. */
const isShimDir = (dir) => basename(dirname(dir)).startsWith(SHIM_PARENT_PREFIX);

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
 * The shim layer: writes the shim for the block's `entries` and the real git
 * (`binary`, see `resolveRealGit`) under `temp`, and returns a new `env` with
 * its directory first on `PATH` (`env`'s own, else this process's). Throws
 * `NO_GIT_SENTENCE` or `SHIM_UNWRITABLE_SENTENCE`.
 */
export function applyPushShim(env, temp, binary, entries) {
  const key = pathKey(env);
  const path = key ? env[key] : process.env.PATH;
  const real = resolveRealGit(binary, path);
  if (real === null) throw new Error(NO_GIT_SENTENCE);
  const dir = writeShim(temp, real, shimParams(entries));
  const out = { ...env };
  out[key ?? "PATH"] = path ? `${dir}${delimiter}${path}` : dir;
  return out;
}
