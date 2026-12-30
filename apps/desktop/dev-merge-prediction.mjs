// v4 — dev-server mirror of `predict_merge` (`src-tauri/src/commands/merge_prediction.rs`):
// what merging one commit into another would leave in conflict, without touching the
// repository. Same limits, same environment, same answers; held to the Rust side by
// `tests/parity/predict-merge.test.mjs`.

import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveBin } from "./dev-bin.mjs";

const GIT = resolveBin("git");

/** Past one of these, a file is reported without its content. */
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 16 * 1024 * 1024;
const MAX_FILES_READ = 200;

const isFullOid = (s) => /^([0-9a-f]{40}|[0-9a-f]{64})$/i.test(s);

function git(root, args, { env = {}, input = "" } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(GIT, args, { cwd: root, env: { ...process.env, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    const out = [];
    const err = [];
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    child.stdin.on("error", () => {}); // git exited before reading its input: its message is the answer
    child.on("error", (e) => reject(new Error(`Failed to run git ${args[0]}: ${e.message}`)));
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString("utf-8") }));
    child.stdin.end(input);
  });
}

const failure = (what, r) => new Error(`git ${what} failed: ${r.stderr.trim()}`);

/** A `merge.<name>.driver` in any configuration file: `merge-tree` would run it. */
async function hasMergeDriver(root) {
  const r = await git(root, ["config", "--name-only", "--get-regexp", "^merge\\..*\\.driver$"]);
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw failure("config", r);
}

const splitNul = (buf) => {
  const parts = [];
  let from = 0;
  for (let at = buf.indexOf(0); at !== -1; at = buf.indexOf(0, from)) {
    if (at > from) parts.push(buf.subarray(from, at));
    from = at + 1;
  }
  if (from < buf.length) parts.push(buf.subarray(from));
  return parts;
};

const unexpected = (what) => new Error(`unexpected git ${what} output`);

/** `<tree>\0` then `<mode> <oid> <stage>\t<path>\0` per conflicted version; paths sorted by bytes. */
function parseMergeTree(out) {
  const [first, ...rest] = splitNul(out);
  const tree = (first ?? Buffer.alloc(0)).toString("utf-8").trim();
  if (!isFullOid(tree)) throw unexpected("merge-tree");
  const paths = new Map();
  for (const field of rest) {
    const tab = field.indexOf(9);
    if (tab === -1) throw unexpected("merge-tree");
    const [mode, , stage, extra] = field.subarray(0, tab).toString("utf-8").split(" ");
    if (!["1", "2", "3"].includes(stage) || extra !== undefined) throw unexpected("merge-tree");
    const raw = field.subarray(tab + 1);
    const key = raw.toString("latin1");
    if (!paths.has(key)) paths.set(key, { raw, ours: false, theirs: false });
    if (stage === "2") paths.get(key).ours = mode.startsWith("100");
    if (stage === "3") paths.get(key).theirs = mode.startsWith("100");
  }
  return { tree, paths: [...paths.values()].sort((a, b) => Buffer.compare(a.raw, b.raw)) };
}

/** A file that meets a folder is set aside as `<path>~<commit>`: its own name. */
function shownPath(raw, sides) {
  const path = raw.toString("utf-8");
  for (const oid of sides) if (path.endsWith(`~${oid}`)) return path.slice(0, -oid.length - 1);
  return path;
}

/** `[oid, size]` of `<oid> blob <size>`. */
function blobHeader(line) {
  const m = /^([0-9a-f]+) blob (\d+)$/.exec(line);
  if (!m) throw unexpected("cat-file");
  return [m[1], Number(m[2])];
}

/** The merged text of each path in `tree`, by entry. A path past a limit has none. */
async function mergedBlobs(root, env, tree, entries) {
  const found = new Map();
  entries = entries.slice(0, MAX_FILES_READ);
  if (entries.length === 0) return found;
  const names = Buffer.concat(entries.flatMap((e) => [Buffer.from(`${tree}:`), e.raw, Buffer.from([0])]));
  const checked = await git(root, ["cat-file", "--batch-check", "-z"], { env, input: names });
  if (checked.code !== 0) throw failure("cat-file", checked);
  const headers = checked.stdout.toString("utf-8").split("\n").slice(0, -1);
  if (headers.length !== entries.length) throw unexpected("cat-file");
  let total = 0;
  const wanted = [];
  entries.forEach((entry, i) => {
    const [oid, size] = blobHeader(headers[i]);
    if (size > MAX_FILE_BYTES || total + size > MAX_TOTAL_BYTES) return;
    total += size;
    wanted.push([entry, oid]);
  });
  if (wanted.length === 0) return found;
  const out = await git(root, ["cat-file", "--batch"], { env, input: wanted.map(([, oid]) => `${oid}\n`).join("") });
  if (out.code !== 0) throw failure("cat-file", out);
  let at = 0;
  for (const [entry] of wanted) {
    const end = out.stdout.indexOf(10, at);
    if (end === -1) throw new Error("truncated git cat-file output");
    const [, size] = blobHeader(out.stdout.subarray(at, end).toString("utf-8"));
    if (out.stdout.length < end + 2 + size) throw new Error("truncated git cat-file output");
    found.set(entry, out.stdout.subarray(end + 1, end + 1 + size));
    at = end + 2 + size;
  }
  return found;
}

/** The text of `bytes`, or null when it is not UTF-8 or holds a NUL. */
function textOf(bytes) {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

/** Mirror of `predict_merge`. `gitVersion` answers `[major, minor]` or null. */
export async function devPredictMerge(root, ours, theirs, { gitVersion }) {
  if (!isFullOid(ours) || !isFullOid(theirs)) {
    throw Object.assign(new Error("invalid commit id"), { status: 400 });
  }
  const version = await gitVersion();
  if (version === null || version[0] < 2 || (version[0] === 2 && version[1] < 38)) return { state: "git-too-old", files: [] };
  if (await hasMergeDriver(root)) return { state: "merge-driver", files: [] };
  const at = await git(root, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]);
  if (at.code !== 0) throw failure("rev-parse", at);
  const objects = at.stdout.toString("utf-8").replace(/[\r\n]+$/, "");
  const scratch = mkdtempSync(join(tmpdir(), "gitwand-predict-merge-"));
  try {
    const env = {
      GIT_OBJECT_DIRECTORY: scratch,
      // Quoted: a bare path would be split at the list separator.
      GIT_ALTERNATE_OBJECT_DIRECTORIES: `"${objects.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`,
      GIT_NO_LAZY_FETCH: "1",
      GIT_ALLOW_PROTOCOL: "none",
    };
    const merged = await git(
      root,
      ["-c", "merge.conflictStyle=diff3", "-c", "merge.renormalize=false", "merge-tree", "--write-tree", "--no-messages", "-z", ours, theirs],
      { env },
    );
    if (merged.code === 0) return { state: "ok", files: [] };
    if (merged.code !== 1) throw failure("merge-tree", merged);
    const { tree, paths } = parseMergeTree(merged.stdout);
    if (paths.length === 0) throw new Error("git merge-tree reported a conflict without a file");
    // A name with a line break cannot be told apart in cat-file's answers.
    const texts = paths.filter((p) => p.ours && p.theirs && !p.raw.includes(10));
    const blobs = await mergedBlobs(root, env, tree, texts);
    const files = paths.map((p) => {
      const path = shownPath(p.raw, [ours, theirs]);
      if (!texts.includes(p)) return { path, kind: "whole", content: "" };
      if (!blobs.has(p)) return { path, kind: "too-large", content: "" };
      const content = textOf(blobs.get(p));
      return content === null ? { path, kind: "whole", content: "" } : { path, kind: "text", content };
    });
    return { state: "ok", files };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
