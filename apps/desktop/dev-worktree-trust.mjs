// v3.13 — Dev-server mirror of `src-tauri/src/commands/worktree_trust.rs`.
//
// Same rules as the Rust backend: hooks are read from the MAIN worktree's
// config, hashed as the canonical JSON {setup, teardown, url}, and trusted
// per canonical repo root in the same store file. Kept in its own module so
// tests can import it without starting the dev-server.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { resolveBin } from "./dev-bin.mjs";
import { safeRepoPath } from "./dev-safe-path.mjs";
import { UNTRACKED, fileOfMainWorktree } from "./devRepoRegistry.mjs";

const GIT = resolveBin("git");

export const STALE_HOOKS = "The worktree hooks changed since you reviewed them. Review them again.";

const nonBlank = (v) => (typeof v === "string" && v.trim() !== "" ? v : null);

/** Hooks from a `.gitwandrc` text; invalid JSON yields no hooks. */
export function devHooksFromRcText(text) {
  let wt;
  try {
    wt = JSON.parse(text)?.worktree;
  } catch {
    wt = undefined;
  }
  return {
    setup: nonBlank(wt?.setup),
    teardown: nonBlank(wt?.teardown),
    url: nonBlank(wt?.url),
  };
}

/** Lowercase hex SHA-256 of the canonical JSON, or null when nothing runs. */
export function devHooksHash(h) {
  if (h.setup == null && h.teardown == null && h.url == null) return null;
  const canonical = JSON.stringify({ setup: h.setup ?? null, teardown: h.teardown ?? null, url: h.url ?? null });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** Same location as Rust's `dirs::data_local_dir()/gitwand/hook-trust.json`. */
export function devTrustStorePath() {
  let base;
  if (process.platform === "darwin") base = join(homedir(), "Library", "Application Support");
  else if (process.platform === "win32") base = process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local");
  else base = process.env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  return join(base, "gitwand", "hook-trust.json");
}

function loadStore(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf-8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function saveStore(path, store) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, JSON.stringify(store, null, 2));
  renameSync(tmp, path);
}

/** First entry of `git worktree list --porcelain` is the main worktree. */
export function mainWorktreeRoot(cwd) {
  const out = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd, encoding: "utf-8" });
  const first = out.split("\n\n")[0].split("\n");
  if (first.includes("bare")) throw new Error("This repository is bare: it has no main worktree.");
  const line = first.find((l) => l.startsWith("worktree "));
  if (!line) throw new Error("git worktree list returned no worktree");
  // `.native`, as in `safeRepoPath`: a link may spell the path in another case.
  return realpathSync.native(line.slice("worktree ".length));
}

/**
 * `gitwandrcText` of a main worktree, where a config that cannot be read, or
 * that `/api/read-gitwandrc` refuses, counts as none. Mirror of Rust's
 * `read_gitwandrc_text`.
 */
export function readRcText(root) {
  try {
    return gitwandrcText(root, (name) => fileOfMainWorktree(root, name, { safeRepoPath, git: GIT }));
  } catch {
    return "";
  }
}

/**
 * The config of a main worktree that is there and that `readRcText` does not
 * use, with why; null otherwise. Mirror of Rust's `refused_gitwandrc`.
 */
export function refusedRc(root) {
  const file = [".gitwandrc", ".gitwandrc.json"].find((name) => lstatSync(join(root, name), { throwIfNoEntry: false }));
  if (!file) return null;
  try {
    readRc(file, fileOfMainWorktree(root, file, { safeRepoPath, git: GIT }));
    return null;
  } catch (e) {
    const reason = e.message.startsWith(UNTRACKED) ? "untracked" : e.message.startsWith("path escapes cwd") ? "outside" : "unreadable";
    return { file, reason };
  }
}

/** The text of the config `name`, at `path`; throws when it cannot be read. */
function readRc(name, path) {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
  } catch (e) {
    throw new Error(`Failed to read ${name}: ${e.message}`);
  }
}

/**
 * `.gitwandrc` → `.gitwandrc.json` → package.json#gitwand, "" when there is
 * none; throws when one is there but cannot be read. `open` gives the path of
 * one that is there, or null to pass it over. Mirror of Rust's
 * `gitwandrc_text` (commands/ops.rs).
 */
export function gitwandrcText(dir, open) {
  for (const name of [".gitwandrc", ".gitwandrc.json", "package.json"]) {
    // The link itself: one that leads nowhere is there.
    if (!lstatSync(join(dir, name), { throwIfNoEntry: false })) continue;
    const path = open(name);
    if (path === null) continue;
    const text = readRc(name, path);
    if (name !== "package.json") return text;
    let config;
    try {
      config = JSON.parse(text).gitwand;
    } catch {
      /* not JSON: it configures nothing */
    }
    if (config) return JSON.stringify(config);
  }
  return "";
}

export function devTrustStatus(cwd, storePath = devTrustStorePath()) {
  const repoRoot = mainWorktreeRoot(cwd);
  const hooks = devHooksFromRcText(readRcText(repoRoot));
  const hash = devHooksHash(hooks);
  const trusted = hash === null || loadStore(storePath)[repoRoot] === hash;
  return { hooks, hash, trusted, repoRoot, refusedConfig: refusedRc(repoRoot) };
}

/** Throws `STALE_HOOKS` (and stores nothing) when the hooks changed. */
export function devTrustSet(cwd, hash, storePath = devTrustStorePath()) {
  const repoRoot = mainWorktreeRoot(cwd);
  const current = devHooksHash(devHooksFromRcText(readRcText(repoRoot)));
  if (current === null || current !== hash) {
    const err = new Error(STALE_HOOKS);
    err.stale = true;
    throw err;
  }
  const store = loadStore(storePath);
  store[repoRoot] = hash;
  saveStore(storePath, store);
}

/**
 * Mirror of Rust's `assert_hooks_trusted_at`: the hooks, re-read now, only if
 * they still hash to `hash` and that hash is trusted for the repo.
 */
export function devAssertTrusted(cwd, hash, storePath = devTrustStorePath()) {
  const repoRoot = mainWorktreeRoot(cwd);
  const hooks = devHooksFromRcText(readRcText(repoRoot));
  if (devHooksHash(hooks) !== hash) throw new Error(STALE_HOOKS);
  if (loadStore(storePath)[repoRoot] !== hash) {
    throw new Error("These worktree hooks are not trusted for this repository.");
  }
  return hooks;
}
