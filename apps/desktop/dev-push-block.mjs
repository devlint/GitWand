/**
 * The push block of a background run, for the dev-server: the mirror of
 * `src-tauri/src/commands/run_push_block.rs` (parity: `runs` actions
 * `push-block-env`, `inherited-config`, `git-version` and `apply-push-block`,
 * in `tests/parity/run-push-block.test.mjs`).
 *
 * Every run gets config entries through its environment only, in
 * `GIT_CONFIG_PARAMETERS` (the env form of `git -c`), after any inherited
 * value so ours come last and win. Any `git push` the run or its children
 * start then fails before any network access; commits, hooks and fetches are
 * untouched, and nothing is written on disk.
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
 * Known limits: `gh` or a forge API called directly; `git send-pack <url>`
 * (reads neither `insteadOf` nor `pushInsteadOf`); `-c` on the command line, or
 * an agent that clears its environment; another, older `git` on the agent's
 * PATH (below 2.46, a remote's own push URL); a user `pushInsteadOf` rule
 * longer than the empty prefix, or a `pushurl` added during the run.
 */
import { spawnSync } from "node:child_process";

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
 * `version` (`[maj, min]` or null) overrides asking `git`.
 */
export function devApplyPushBlock(baseEnv, cwd, { git = "git", version } = {}) {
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
  out.GIT_CONFIG_PARAMETERS = pushBlockEnv(inherited.params, pushBlockEntries(remotes))[0][1];
  return out;
}
