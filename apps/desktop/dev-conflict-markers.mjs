/**
 * The dev-server's copy of `leftover_conflict_markers` (commands/ops.rs), apart
 * from dev-server.mjs so that tests can run it without a server.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The length of the markers git writes in `path`. Mirrors `conflict_marker_size`. */
function conflictMarkerSize(cwd, path, git) {
  const r = spawnSync(git, ["check-attr", "-z", "conflict-marker-size", "--", path], { cwd, encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git check-attr: ${(r.stderr || "").trim()}`);
  const size = Number(/^\d+/.exec(r.stdout.split("\0")[2] ?? "")?.[0] ?? 0);
  return size > 0 && size < 2 ** 31 ? size : 7;
}

/**
 * Whether a line of `bytes` opens or closes a conflict in a file whose markers
 * are `size` long now. Mirrors `has_marker_line`.
 */
export function hasMarkerLine(bytes, size) {
  // Without its NULs, UTF-16 reads like the rest.
  return bytes.toString("latin1").replaceAll("\0", "").split("\n").some((line) => {
    const c = line[0];
    if (c !== "<" && c !== ">") return false;
    let n = 1;
    while (line[n] === c) n++;
    return [7, 8, size, size + 1].includes(n) && (n === line.length || " \t\r".includes(line[n]));
  });
}

/**
 * Those of `paths`, named from the root `top` of the checkout, whose file still
 * holds conflict markers. `check` refuses a path (throws), `fileOf` gives the
 * file to read.
 */
export function leftoverConflictMarkers(top, paths, { git, check, fileOf }) {
  return paths.filter((path) => {
    check(path);
    let stat;
    try { stat = lstatSync(join(top, path)); } catch (e) {
      if (e.code === "ENOENT" || e.code === "ENOTDIR") return false;
      throw e;
    }
    // Neither a link nor a submodule holds markers of its own.
    return stat.isFile() && hasMarkerLine(readFileSync(fileOf(path)), conflictMarkerSize(top, path, git));
  });
}
