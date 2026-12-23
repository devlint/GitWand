//! libgit2 helpers — in-process replacements for `git CLI` invocations
//! on the workspace hot paths (§3.3a). The caller opens the repository once,
//! and says on that repository's row what could not be read.
//!
//! Used by `commands::workspace::*_all` Tauri commands. Deliberately
//! NOT used by the user-facing `git_status` command — that path keeps
//! a CLI implementation for parity-test compatibility.

use super::cmd::safe_repo_path;

/// Read branch name + ahead/behind via libgit2. Returns
/// `(branch, ahead, behind, has_no_upstream)`, with defaults where there is no
/// commit or no upstream.
pub(crate) fn libgit2_branch_ab(repo: &git2::Repository) -> (String, u32, u32, bool) {
    // Current branch — empty string for detached HEAD or unborn HEAD.
    let branch = match repo.head() {
        Ok(h) => h.shorthand().unwrap_or("").to_string(),
        Err(_) => String::new(),
    };

    // Ahead/behind vs upstream. We resolve HEAD → local branch → upstream
    // branch → graph_ahead_behind. Any step failing means "no upstream".
    let (ahead, behind, no_upstream) = (|| -> Option<(u32, u32, bool)> {
        let head = repo.head().ok()?;
        let local_oid = head.target()?;
        let local_branch = head.shorthand()?;
        let branch_ref = repo
            .find_branch(local_branch, git2::BranchType::Local)
            .ok()?;
        let upstream = match branch_ref.upstream() {
            Ok(u) => u,
            Err(_) => return Some((0, 0, true)), // valid local branch, just no upstream
        };
        let upstream_oid = upstream.get().target()?;
        let (a, b) = repo.graph_ahead_behind(local_oid, upstream_oid).ok()?;
        Some((a as u32, b as u32, false))
    })()
    .unwrap_or((0, 0, true));

    (branch, ahead, behind, no_upstream)
}

/// Fails as git does when HEAD names a commit that is not there: libgit2 would
/// compare with nothing, and give every file as staged. A branch without a
/// commit yet is fine.
pub(crate) fn libgit2_check_head(repo: &git2::Repository) -> Result<(), git2::Error> {
    let Some(oid) = repo.head().ok().and_then(|head| head.target()) else {
        return Ok(());
    };
    match repo.find_commit(oid) {
        Ok(_) => Ok(()),
        Err(_) => Err(git2::Error::from_str("fatal: bad object HEAD")),
    }
}

/// Count tracked files with worktree or index changes (excluding untracked
/// and ignored). Mirrors `git status --porcelain --untracked-files=no`.
pub(crate) fn libgit2_modified_count(repo: &git2::Repository) -> Result<u32, git2::Error> {
    let mut opts = git2::StatusOptions::new();
    opts.include_untracked(false).include_ignored(false);
    repo.statuses(Some(&mut opts)).map(|s| s.len() as u32)
}

/// Detailed WIP counts split between staged / unstaged / untracked, plus
/// the list of changed file paths (excluding untracked). Used by
/// workspace_wip_all.
pub(crate) fn libgit2_wip_status(
    repo: &git2::Repository,
) -> Result<(u32, u32, u32, Vec<String>), git2::Error> {
    let mut opts = git2::StatusOptions::new();
    opts.include_untracked(true).include_ignored(false);
    let statuses = repo.statuses(Some(&mut opts))?;

    let staged_mask = git2::Status::INDEX_NEW
        | git2::Status::INDEX_MODIFIED
        | git2::Status::INDEX_DELETED
        | git2::Status::INDEX_RENAMED
        | git2::Status::INDEX_TYPECHANGE;
    let unstaged_mask = git2::Status::WT_MODIFIED
        | git2::Status::WT_DELETED
        | git2::Status::WT_RENAMED
        | git2::Status::WT_TYPECHANGE;

    let mut staged_count = 0u32;
    let mut unstaged_count = 0u32;
    let mut untracked_count = 0u32;
    let mut changed_files = std::collections::HashSet::<String>::new();

    for entry in statuses.iter() {
        let status = entry.status();
        let path_str = entry.path().unwrap_or("").to_string();
        if status.contains(git2::Status::WT_NEW) {
            untracked_count += 1;
            continue; // don't list untracked in changed_files (parity with old behavior)
        }
        if status.intersects(staged_mask) {
            staged_count += 1;
        }
        if status.intersects(unstaged_mask) {
            unstaged_count += 1;
        }
        if status.intersects(staged_mask | unstaged_mask) && !path_str.is_empty() {
            changed_files.insert(path_str);
        }
    }

    let mut files: Vec<String> = changed_files.into_iter().collect();
    files.sort();
    Ok((staged_count, unstaged_count, untracked_count, files))
}

/// ISO 8601 committer date of HEAD (`%cI` equivalent). Empty string on
/// error or unborn HEAD.
pub(crate) fn libgit2_last_commit_at(repo: &git2::Repository) -> String {
    (|| -> Option<String> {
        let head = repo.head().ok()?;
        let oid = head.target()?;
        let commit = repo.find_commit(oid).ok()?;
        let time = commit.time();
        // git2 returns Time in seconds since epoch + offset minutes from UTC.
        // chrono would give us a clean ISO 8601, but the project doesn't depend
        // on chrono, so we format manually using the `time` crate's primitives
        // — except we don't have `time` either. Fall back to a simple offset
        // string compatible with %cI: "YYYY-MM-DDTHH:MM:SS+ZZ:ZZ".
        let secs = time.seconds();
        let offset_min = time.offset_minutes();
        // Use UTC base + offset in tag, like git's --date=iso-strict.
        let dt = format_iso8601(secs, offset_min);
        Some(dt)
    })()
    .unwrap_or_default()
}

/// Format Unix timestamp + UTC offset (in minutes) as ISO 8601 with offset.
/// Pure-stdlib so we don't pull a date crate just for one format string.
fn format_iso8601(secs: i64, offset_min: i32) -> String {
    // Apply offset to get local wall clock seconds, then break into Y-M-D h:m:s.
    let local_secs = secs + (offset_min as i64) * 60;
    let (y, mo, d, h, mi, s) = unix_to_ymdhms(local_secs);
    let sign = if offset_min >= 0 { '+' } else { '-' };
    let off_abs = offset_min.unsigned_abs();
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}{}{:02}:{:02}",
        y,
        mo,
        d,
        h,
        mi,
        s,
        sign,
        off_abs / 60,
        off_abs % 60
    )
}

/// Mirror the effective `git diff` configuration onto libgit2's
/// `DiffOptions`, or fail when libgit2 cannot express it.
///
/// Covered: `diff.context` (git default 3), `diff.interHunkContext` (0),
/// `diff.algorithm` (`myers`/`default` → libgit2's bundled xdiff default,
/// `patience`, `minimal`) and `diff.indentHeuristic`, which git enables by
/// default since 2.14 while libgit2 leaves it off, so it has to be set
/// explicitly rather than left at the library default.
///
/// Not covered: `diff.algorithm = histogram`. libgit2 exposes no histogram
/// flag, and the difference is not cosmetic, it reshapes hunks around moved
/// blocks with repeated lines. An unknown value is treated the same way: fail
/// loudly here rather than render a diff that disagrees with the user's git.
fn apply_diff_config(repo: &git2::Repository, opts: &mut git2::DiffOptions) -> Result<(), String> {
    let cfg = repo
        .config()
        .map_err(|e| format!("git2 config: {e}"))?
        .snapshot()
        .map_err(|e| format!("git2 config snapshot: {e}"))?;

    let context = cfg.get_i32("diff.context").unwrap_or(3);
    let interhunk = cfg.get_i32("diff.interhunkcontext").unwrap_or(0);
    if context < 0 || interhunk < 0 {
        return Err("negative diff.context / diff.interHunkContext".to_string());
    }
    opts.context_lines(context as u32);
    opts.interhunk_lines(interhunk as u32);

    // git: on by default since 2.14. libgit2: off by default.
    opts.indent_heuristic(cfg.get_bool("diff.indentheuristic").unwrap_or(true));

    match cfg
        .get_str("diff.algorithm")
        .unwrap_or("default")
        .trim()
        .to_ascii_lowercase()
        .as_str()
    {
        "" | "default" | "myers" => {}
        "patience" => {
            opts.patience(true);
        }
        "minimal" => {
            opts.minimal(true);
        }
        other => {
            return Err(format!(
                "diff.algorithm = {other} is not expressible with libgit2; use the CLI"
            ));
        }
    }
    Ok(())
}

/// Render `git diff [--cached] -- <path>` as unified-diff text, in process.
///
/// Deliberately produces *text* rather than `DiffHunk`s: the caller feeds it to
/// the same `parse_diff_hunks` the CLI output goes through, so the two paths
/// cannot drift in hunk shaping, line classification, or the leading-space
/// context-line rule (AGENTS.md "Diff Parsing").
pub(crate) fn libgit2_diff_patch(cwd: &str, path: &str, staged: bool) -> Result<String, String> {
    let repo = git2::Repository::open(cwd).map_err(|e| format!("git2 open: {e}"))?;

    // A path with an unmerged (conflicted) index entry has no single "index"
    // version to diff against: `diff_index_to_workdir`/`diff_tree_to_index`
    // silently produce a useless patch (or none at all) for it, while the CLI
    // renders the real combined `diff --cc` conflict-marker diff. Bail out so
    // the caller (`git_diff`) falls back to the CLI, which is what the
    // conflict-resolution UI needs to render.
    let index = repo.index().map_err(|e| format!("git2 index: {e}"))?;
    let has_conflict = [1, 2, 3]
        .iter()
        .any(|stage| index.get_path(std::path::Path::new(path), *stage).is_some());
    if has_conflict {
        return Err(format!("{path} has an unmerged conflict"));
    }

    let mut opts = git2::DiffOptions::new();
    opts.pathspec(path);
    opts.include_untracked(false);
    // Honour the user's diff configuration, or bail so `git_diff` falls back
    // to the CLI. Hardcoding libgit2's defaults here made the displayed diff
    // silently disagree with `git diff` for anyone who sets `diff.algorithm`
    // or `diff.context`: `libgit2_diff_patch` returning `Ok` means the CLI
    // fallback never runs, so the divergence has nothing to correct it. This
    // is the same class of mismatch that disqualified the libgit2 blame fast
    // path (see `libgit2_blame` below).
    apply_diff_config(&repo, &mut opts)?;

    let diff = if staged {
        // HEAD tree to index. An unborn HEAD has no tree: diff against nothing.
        let head_tree = repo.head().ok().and_then(|h| h.peel_to_tree().ok());
        repo.diff_tree_to_index(head_tree.as_ref(), None, Some(&mut opts))
            .map_err(|e| format!("git2 diff_tree_to_index: {e}"))?
    } else {
        repo.diff_index_to_workdir(None, Some(&mut opts))
            .map_err(|e| format!("git2 diff_index_to_workdir: {e}"))?
    };

    let mut out = String::new();
    diff.print(git2::DiffFormat::Patch, |_delta, _hunk, line| {
        match line.origin() {
            // Content lines carry their origin char separately from the text.
            '+' | '-' | ' ' => out.push(line.origin()),
            _ => {}
        }
        out.push_str(&String::from_utf8_lossy(line.content()));
        true
    })
    .map_err(|e| format!("git2 diff print: {e}"))?;

    Ok(out)
}

/// In-process `git blame --porcelain`. Uses libgit2's default diff algorithm
/// (`git2::BlameOptions` exposes no `--diff-algorithm` knob: internally it's
/// bundled libgit2's `xdiff`, unconfigured, i.e. Myers), which has no
/// `--diff-algorithm` equivalent: the caller must only use this for the
/// default (`histogram`) setting and fall back to the CLI otherwise.
///
/// Accuracy note (adversarial review of PR #178, Priority 5, confirmed by a
/// real CI failure the same PR): a plain diff between Myers and histogram
/// *can* produce differently-shaped hunks around a moved block with
/// duplicate separator lines nearby, and — contrary to this function's
/// original expectation that blame attribution would hold up regardless of
/// hunk shape — `blame_attribution_can_diverge_from_the_cli_on_a_moved_block`
/// below did diverge in CI (git 2.55.0, macOS runner) while passing locally
/// against git 2.50.1: the CLI's histogram blame and libgit2's bundled
/// xdiff (Myers) attributed several lines of the moved block to different
/// commits. This is real and git-version-dependent, not flaky. Per the
/// plan's original fallback, `git_blame` (`commands/read.rs`) no longer
/// calls this function — it is CLI-only for blame (independent of
/// `git_diff`'s libgit2 path, which stays put and is unaffected: diffing
/// doesn't need attribution agreement). This function and its tests remain
/// as a regression guard against re-enabling the fast path without
/// re-verifying the divergence is gone; with no production caller left,
/// it's dead code outside `#[cfg(test)]` — hence the `allow` below.
#[allow(dead_code)]
pub(crate) fn libgit2_blame(
    cwd: &str,
    path: &str,
    max_entries: usize,
) -> Result<Vec<crate::types::BlameLine>, String> {
    let repo = git2::Repository::open(cwd).map_err(|e| format!("git2 open: {e}"))?;
    let committed_blame = repo
        .blame_file(std::path::Path::new(path), None)
        .map_err(|e| format!("git2 blame: {e}"))?;

    let safe_path = safe_repo_path(cwd, path)?;
    let content =
        std::fs::read_to_string(&safe_path).map_err(|e| format!("failed to read {path}: {e}"))?;
    let file_lines: Vec<&str> = content.split('\n').collect();

    // Re-blame against the actual working-tree buffer. `blame_file` alone only
    // knows about the committed content: on a dirty file its hunks are shaped
    // for the committed line count, so reading `content` (the on-disk buffer)
    // by those line numbers either drifts onto the wrong commit or silently
    // drops uncommitted lines entirely. `blame_buffer` re-diffs against the
    // buffer and marks changed lines with the zero OID, matching what
    // `git blame --porcelain` reports as "Not Committed Yet".
    //
    // Never read a hunk's `final_signature()` / `orig_signature()` here:
    // on a buffer blame they can be built from null pointers (RUSTSEC-2026-0184,
    // ignored in deny.toml only because nothing reads them).
    let blame = committed_blame
        .blame_buffer(content.as_bytes())
        .map_err(|e| format!("git2 blame_buffer: {e}"))?;

    // One commit lookup per distinct OID, not per line.
    let mut meta: std::collections::HashMap<git2::Oid, (String, String, String)> =
        std::collections::HashMap::new();

    let mut out: Vec<crate::types::BlameLine> = Vec::new();
    for hunk in blame.iter() {
        let oid = hunk.final_commit_id();
        let (author, author_date, summary) = if oid.is_zero() {
            // Matches the CLI porcelain convention for uncommitted lines:
            // `author Not Committed Yet`, current time, and a synthesized
            // summary of `Version of <path> from <path>` (verified against
            // real `git blame --porcelain` output on a dirty file).
            (
                "Not Committed Yet".to_string(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_secs().to_string())
                    .unwrap_or_default(),
                format!("Version of {path} from {path}"),
            )
        } else {
            meta.entry(oid)
                .or_insert_with(|| match repo.find_commit(oid) {
                    Ok(c) => (
                        c.author().name().unwrap_or("").to_string(),
                        // The CLI path stores git's raw `author-time` epoch
                        // seconds as a string (commands/read.rs). Match it
                        // exactly.
                        c.author().when().seconds().to_string(),
                        c.summary().unwrap_or("").to_string(),
                    ),
                    Err(_) => (String::new(), String::new(), String::new()),
                })
                .clone()
        };

        let hash_full = oid.to_string();
        let hash = hash_full[..7].to_string();
        let start = hunk.final_start_line();
        let orig_start = hunk.orig_start_line();
        for i in 0..hunk.lines_in_hunk() {
            if out.len() >= max_entries {
                return Ok(out);
            }
            let final_line = (start + i) as u32;
            // `orig_start_line()` is 0 for a zero-OID (uncommitted) hunk, so
            // `orig_start + i` would collide with real line numbers starting
            // at 0/1/2... The CLI porcelain output sets `orig_line ==
            // final_line` for uncommitted lines (verified against real
            // `git blame --porcelain` output); match that.
            let orig_line = if oid.is_zero() {
                final_line
            } else {
                (orig_start + i) as u32
            };
            out.push(crate::types::BlameLine {
                hash: hash.clone(),
                hash_full: hash_full.clone(),
                final_line,
                orig_line,
                author: author.clone(),
                author_date: author_date.clone(),
                summary: summary.clone(),
                content: file_lines
                    .get(final_line as usize - 1)
                    .map(|s| s.to_string())
                    .unwrap_or_default(),
            });
        }
    }
    Ok(out)
}

/// Decompose Unix timestamp into (Y, M, D, h, m, s). Algorithm from Howard
/// Hinnant's "date algorithms" — works for any reasonable epoch and handles
/// leap years correctly. Range: years 1970-9999, ample for git timestamps.
fn unix_to_ymdhms(t: i64) -> (i32, u32, u32, u32, u32, u32) {
    let days = t.div_euclid(86_400);
    let time_of_day = t.rem_euclid(86_400);
    let h = (time_of_day / 3600) as u32;
    let mi = ((time_of_day % 3600) / 60) as u32;
    let s = (time_of_day % 60) as u32;
    // Days since 1970-01-01, shifted to 0000-03-01-based era.
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    let y = if m <= 2 { y + 1 } else { y };
    (y as i32, m, d, h, mi, s)
}

/// Every ref with what it points at, sorted, read in process (no `git`
/// spawn). Comparing two of these tells whether a fetch moved anything.
/// `None` when the repository cannot be read.
pub(crate) fn ref_fingerprint(path: &str) -> Option<Vec<(String, String)>> {
    let repo = git2::Repository::open(path).ok()?;
    let mut refs: Vec<(String, String)> = Vec::new();
    for r in repo.references().ok()? {
        let r = r.ok()?;
        let name = r.name()?.to_string();
        let target = match r.target() {
            Some(oid) => oid.to_string(),
            None => r.symbolic_target().unwrap_or_default().to_string(),
        };
        refs.push((name, target));
    }
    refs.sort();
    Some(refs)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn temp_repo(label: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("gw-lg2-{}-{}", label, std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .output()
                .unwrap();
        };
        run(&["init", "-q"]);
        run(&["config", "user.email", "t@example.com"]);
        run(&["config", "user.name", "T"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\nthree\n").unwrap();
        run(&["add", "."]);
        run(&["commit", "-qm", "init"]);
        dir
    }

    fn cli_diff(dir: &std::path::Path, path: &str, staged: bool) -> String {
        let mut args = vec!["diff"];
        if staged {
            args.push("--cached");
        }
        args.push("--");
        args.push(path);
        let out = Command::new("git")
            .args(&args)
            .current_dir(dir)
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stdout).to_string()
    }

    /// Git says "bad object HEAD"; without the check every file is staged.
    #[test]
    fn a_head_on_a_missing_commit_is_an_error_an_unborn_branch_is_not() {
        let dir = temp_repo("bad-head");
        let check = || libgit2_check_head(&git2::Repository::open(&dir).unwrap());
        check().unwrap();
        let head = std::fs::read_to_string(dir.join(".git/HEAD")).unwrap();
        let branch = dir
            .join(".git")
            .join(head.trim().trim_start_matches("ref: "));
        std::fs::write(&branch, format!("{}\n", "12".repeat(20))).unwrap();
        assert_eq!(check().unwrap_err().message(), "fatal: bad object HEAD");
        std::fs::remove_file(&branch).unwrap();
        check().unwrap();
        std::fs::write(dir.join(".git/HEAD"), format!("{}\n", "12".repeat(20))).unwrap();
        assert!(check().is_err(), "detached");
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// The libgit2 patch must parse into the same hunks the CLI patch does.
    #[test]
    fn unstaged_patch_matches_the_cli_hunks() {
        let dir = temp_repo("unstaged");
        std::fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();

        let lg2 = libgit2_diff_patch(dir.to_str().unwrap(), "a.txt", false).unwrap();
        let cli = cli_diff(&dir, "a.txt", false);

        let (lg2_hunks, _) = crate::git::parse::parse_diff_hunks(&lg2);
        let (cli_hunks, _) = crate::git::parse::parse_diff_hunks(&cli);
        assert_eq!(lg2_hunks.len(), cli_hunks.len());
        assert_eq!(lg2_hunks[0].old_start, cli_hunks[0].old_start);
        assert_eq!(lg2_hunks[0].new_start, cli_hunks[0].new_start);
        assert_eq!(
            lg2_hunks[0]
                .lines
                .iter()
                .map(|l| (l.r#type.clone(), l.content.clone()))
                .collect::<Vec<_>>(),
            cli_hunks[0]
                .lines
                .iter()
                .map(|l| (l.r#type.clone(), l.content.clone()))
                .collect::<Vec<_>>(),
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn staged_patch_matches_the_cli_hunks() {
        let dir = temp_repo("staged");
        std::fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        Command::new("git")
            .args(["add", "a.txt"])
            .current_dir(&dir)
            .output()
            .unwrap();

        let lg2 = libgit2_diff_patch(dir.to_str().unwrap(), "a.txt", true).unwrap();
        let cli = cli_diff(&dir, "a.txt", true);
        let (lg2_hunks, _) = crate::git::parse::parse_diff_hunks(&lg2);
        let (cli_hunks, _) = crate::git::parse::parse_diff_hunks(&cli);
        assert_eq!(lg2_hunks.len(), cli_hunks.len());
        assert!(!lg2_hunks.is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A repo with `diff.algorithm = histogram` must fall back to the CLI:
    /// libgit2 has no histogram flag, and on a moved block with repeated lines
    /// histogram and myers produce genuinely different hunks. Because
    /// `libgit2_diff_patch` returning `Ok` means `git_diff` never runs the
    /// CLI, silently shipping the myers shaping would leave the UI disagreeing
    /// with the user's own `git diff` with nothing to correct it.
    #[test]
    fn histogram_algorithm_falls_back_to_the_cli() {
        let dir = temp_repo("histogram");
        Command::new("git")
            .args(["config", "diff.algorithm", "histogram"])
            .current_dir(&dir)
            .output()
            .unwrap();
        std::fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();

        let result = libgit2_diff_patch(dir.to_str().unwrap(), "a.txt", false);
        assert!(
            result.is_err(),
            "diff.algorithm = histogram must bail to the CLI, got: {result:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn unknown_algorithm_falls_back_to_the_cli() {
        let dir = temp_repo("unknown-algo");
        Command::new("git")
            .args(["config", "diff.algorithm", "some-future-algorithm"])
            .current_dir(&dir)
            .output()
            .unwrap();
        std::fs::write(dir.join("a.txt"), "one\nTWO\nthree\n").unwrap();
        assert!(libgit2_diff_patch(dir.to_str().unwrap(), "a.txt", false).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// `diff.context` and `diff.algorithm = patience` are both expressible
    /// with libgit2, so the fast path must *honour* them rather than bail, and
    /// match the CLI hunk for hunk while doing so.
    #[test]
    fn honours_diff_context_and_patience_like_the_cli() {
        for (key, value) in [("diff.context", "1"), ("diff.algorithm", "patience")] {
            let dir = temp_repo(&format!("cfg-{}", key.replace('.', "-")));
            Command::new("git")
                .args(["config", key, value])
                .current_dir(&dir)
                .output()
                .unwrap();
            // A file long enough for the context setting to change the hunk
            // shape: with 3 lines of content, 1 and 3 lines of context both
            // cover the whole file and the test would prove nothing.
            let base: String = (1..=12).map(|i| format!("line {i}\n")).collect();
            std::fs::write(dir.join("a.txt"), &base).unwrap();
            for args in [vec!["add", "a.txt"], vec!["commit", "-qm", "long file"]] {
                let out = Command::new("git")
                    .args(&args)
                    .current_dir(&dir)
                    .output()
                    .unwrap();
                assert!(out.status.success(), "git {args:?} failed");
            }
            std::fs::write(dir.join("a.txt"), base.replace("line 6\n", "LINE SIX\n")).unwrap();

            let lg2 = libgit2_diff_patch(dir.to_str().unwrap(), "a.txt", false)
                .unwrap_or_else(|e| panic!("{key}={value} must stay on the fast path: {e}"));
            let cli = cli_diff(&dir, "a.txt", false);
            let (lg2_hunks, _) = crate::git::parse::parse_diff_hunks(&lg2);
            let (cli_hunks, _) = crate::git::parse::parse_diff_hunks(&cli);
            assert_eq!(
                lg2_hunks.len(),
                cli_hunks.len(),
                "{key}={value}: hunk count diverged"
            );
            assert_eq!(
                lg2_hunks[0]
                    .lines
                    .iter()
                    .map(|l| (l.r#type.clone(), l.content.clone()))
                    .collect::<Vec<_>>(),
                cli_hunks[0]
                    .lines
                    .iter()
                    .map(|l| (l.r#type.clone(), l.content.clone()))
                    .collect::<Vec<_>>(),
                "{key}={value}: hunk contents diverged"
            );
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn clean_file_yields_an_empty_patch() {
        let dir = temp_repo("clean");
        let lg2 = libgit2_diff_patch(dir.to_str().unwrap(), "a.txt", false).unwrap();
        assert!(lg2.trim().is_empty(), "expected empty patch, got: {lg2}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn untracked_file_yields_an_empty_patch_like_the_cli() {
        let dir = temp_repo("untracked");
        std::fs::write(dir.join("new.txt"), "hello\n").unwrap();
        let lg2 = libgit2_diff_patch(dir.to_str().unwrap(), "new.txt", false).unwrap();
        assert!(lg2.trim().is_empty());
        assert!(cli_diff(&dir, "new.txt", false).trim().is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Regression test: a path with an unmerged (conflicted) index entry must
    /// NOT be diffed via libgit2: `diff_index_to_workdir` silently emits no
    /// patch at all for such a path, while the CLI's `git diff` renders the
    /// real combined `diff --cc` conflict-marker diff. `git_diff` must fall
    /// back to the CLI here, so `libgit2_diff_patch` must return an `Err`.
    #[test]
    fn conflicted_path_falls_back_to_cli() {
        let dir = temp_repo("conflict");
        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .output()
                .unwrap()
        };
        let base_branch_out = Command::new("git")
            .args(["symbolic-ref", "--short", "HEAD"])
            .current_dir(&dir)
            .output()
            .unwrap();
        let base_branch = String::from_utf8_lossy(&base_branch_out.stdout)
            .trim()
            .to_string();
        run(&["checkout", "-qb", "feat"]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\nFEAT\n").unwrap();
        run(&["commit", "-qam", "feat change"]);
        run(&["checkout", "-q", &base_branch]);
        std::fs::write(dir.join("a.txt"), "one\ntwo\nMAIN\n").unwrap();
        run(&["commit", "-qam", "main change"]);
        // Expected to exit non-zero (conflict), that's the point.
        let _ = run(&["merge", "feat", "-q", "--no-edit"]);

        let cli = cli_diff(&dir, "a.txt", false);
        assert!(
            cli.contains("<<<<<<<"),
            "fixture must actually be conflicted, got: {cli}"
        );

        let result = libgit2_diff_patch(dir.to_str().unwrap(), "a.txt", false);
        assert!(
            result.is_err(),
            "expected an Err (triggering the CLI fallback) for a conflicted path, got: {result:?}"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Regression test for the dirty-file blame misattribution bug: without
    /// re-blaming against the actual working-tree buffer, `blame_file` only
    /// knows about the committed content, so uncommitted lines either get
    /// mapped to the wrong commit (line-number drift) or are silently
    /// dropped. The CLI's `git blame --porcelain` marks such lines with the
    /// zero OID and `author = "Not Committed Yet"`; libgit2_blame must match.
    #[test]
    fn dirty_lines_are_attributed_to_not_committed_yet() {
        let dir = temp_repo("dirty");
        // Prepend a new line and edit an existing one, without committing.
        std::fs::write(dir.join("a.txt"), "ZERO\none\ntwo\nTHREE\n").unwrap();

        let lg2 = libgit2_blame(dir.to_str().unwrap(), "a.txt", 10_000).unwrap();
        assert_eq!(
            lg2.len(),
            4,
            "expected all 4 working-tree lines, got: {lg2:?}"
        );

        assert_eq!(lg2[0].content, "ZERO");
        assert!(
            lg2[0].hash_full.chars().all(|c| c == '0'),
            "uncommitted line must carry the zero OID, got {}",
            lg2[0].hash_full
        );
        assert_eq!(lg2[0].author, "Not Committed Yet");
        assert_eq!(lg2[0].summary, "Version of a.txt from a.txt");
        // orig_start_line() is 0 for a zero-OID hunk; must not collide with
        // real line numbers, so it must mirror final_line instead.
        assert_eq!(lg2[0].orig_line, lg2[0].final_line);

        // Untouched lines still resolve to the real commit.
        assert_eq!(lg2[1].content, "one");
        assert!(!lg2[1].hash_full.chars().all(|c| c == '0'));
        assert_ne!(lg2[1].author, "Not Committed Yet");

        assert_eq!(lg2[3].content, "THREE");
        assert!(
            lg2[3].hash_full.chars().all(|c| c == '0'),
            "edited line must carry the zero OID, got {}",
            lg2[3].hash_full
        );
        assert_eq!(lg2[3].author, "Not Committed Yet");
        assert_eq!(lg2[3].summary, "Version of a.txt from a.txt");
        assert_eq!(lg2[3].orig_line, lg2[3].final_line);

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Go/no-go gate for the blame fast path: libgit2's attribution must match
    /// `git blame --porcelain --diff-algorithm=histogram` line for line on a
    /// multi-commit file. If this fails, blame stays on the CLI (see the plan's
    /// Open Decisions).
    #[test]
    fn blame_attribution_matches_the_cli_on_a_multi_commit_file() {
        use std::process::Command;
        let dir = temp_repo("blame");
        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .output()
                .unwrap();
        };
        std::fs::write(dir.join("a.txt"), "one\ntwo\nTHREE\n").unwrap();
        run(&["config", "user.name", "Second"]);
        run(&["commit", "-qam", "change three"]);
        std::fs::write(dir.join("a.txt"), "one\nTWO\nTHREE\nfour\n").unwrap();
        run(&["config", "user.name", "Third"]);
        run(&["commit", "-qam", "change two, add four"]);

        let lg2 = libgit2_blame(dir.to_str().unwrap(), "a.txt", 10_000).unwrap();

        let out = Command::new("git")
            .args([
                "blame",
                "--porcelain",
                "--diff-algorithm=histogram",
                "--",
                "a.txt",
            ])
            .current_dir(&dir)
            .output()
            .unwrap();
        let raw = String::from_utf8_lossy(&out.stdout);
        let cli_shas: Vec<String> = raw
            .lines()
            .filter_map(|l| {
                let parts: Vec<&str> = l.split_whitespace().collect();
                if parts.len() >= 3 && parts[0].len() == 40 {
                    Some(parts[0].to_string())
                } else {
                    None
                }
            })
            .collect();

        assert_eq!(lg2.len(), cli_shas.len(), "line count differs");
        for (i, line) in lg2.iter().enumerate() {
            assert_eq!(
                line.hash_full,
                cli_shas[i],
                "attribution differs at line {}",
                i + 1
            );
        }
        assert_eq!(lg2[0].content, "one");
        assert_eq!(lg2[3].content, "four");
        assert_eq!(lg2[0].hash.len(), 7);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Documents a confirmed, git-version-dependent attribution divergence
    /// (adversarial review of PR #178, Priority 5): this fixture reorders a
    /// block *and* edits another line in the same commit, with duplicate `X`
    /// separator lines around each block — confirmed (via `git diff
    /// --diff-algorithm=myers` vs `=histogram` on this exact content) to
    /// produce differently shaped hunks between the two algorithms. It
    /// originally asserted full attribution equality on the theory that
    /// blame doesn't need hunk-shape agreement to agree on attribution — that
    /// held locally against git 2.50.1, but CI (macOS runner, git 2.55.0)
    /// caught a real divergence: several moved-block lines got attributed to
    /// different commits. `commands/read.rs::git_blame` no longer calls
    /// `libgit2_blame` because of this (see its doc comment above), so this
    /// no longer needs to be a hard equality gate — it stays as a visible,
    /// non-panicking record of the divergence so it's never silently lost if
    /// someone considers re-enabling the fast path.
    #[test]
    fn blame_attribution_can_diverge_from_the_cli_on_a_moved_block() {
        use std::process::Command;
        let dir = temp_repo("blame-moved-block");
        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .output()
                .unwrap();
        };

        std::fs::write(dir.join("a.txt"), "X\nA1\nA2\nX\nB1\nB2\nX\nC1\nC2\nX\n").unwrap();
        run(&["config", "user.name", "Blocks"]);
        run(&["commit", "-qam", "three blocks: A B C"]);

        // Move block C to the front AND edit A2 in the same commit — this
        // combination is what makes Myers and histogram pick genuinely
        // different hunk boundaries (verified by hand against plain `git
        // diff` on this content), unlike an isolated pure reorder.
        std::fs::write(dir.join("a.txt"), "X\nC1\nC2\nX\nAA2\nX\nB1\nB2\nX\n").unwrap();
        run(&["config", "user.name", "Mover"]);
        run(&[
            "commit",
            "-qam",
            "move block C to the front, edit A2 -> AA2",
        ]);

        let lg2 = libgit2_blame(dir.to_str().unwrap(), "a.txt", 10_000).unwrap();

        let out = Command::new("git")
            .args([
                "blame",
                "--porcelain",
                "--diff-algorithm=histogram",
                "--",
                "a.txt",
            ])
            .current_dir(&dir)
            .output()
            .unwrap();
        let raw = String::from_utf8_lossy(&out.stdout);
        let cli_shas: Vec<String> = raw
            .lines()
            .filter_map(|l| {
                let parts: Vec<&str> = l.split_whitespace().collect();
                if parts.len() >= 3 && parts[0].len() == 40 {
                    Some(parts[0].to_string())
                } else {
                    None
                }
            })
            .collect();

        // Line count/content always agrees — only attribution can diverge,
        // and only libgit2_blame's own consistency (not a live CLI match)
        // is a real invariant now that read.rs never calls this path.
        assert_eq!(lg2.len(), cli_shas.len(), "line count differs");
        let mismatches: Vec<usize> = (0..lg2.len())
            .filter(|&i| lg2[i].hash_full != cli_shas[i])
            .collect();
        if !mismatches.is_empty() {
            eprintln!(
                "[known divergence] attribution differs at lines {mismatches:?} (0-indexed) \
                 against this machine's git ({}); lg2={:?} cli={:?}",
                String::from_utf8_lossy(
                    &Command::new("git")
                        .arg("--version")
                        .output()
                        .unwrap()
                        .stdout
                )
                .trim(),
                lg2.iter().map(|l| &l.hash).collect::<Vec<_>>(),
                cli_shas.iter().map(|s| &s[..7]).collect::<Vec<_>>(),
            );
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// Security regression: `libgit2_blame` must route its working-tree read
    /// through `safe_repo_path()` like every other filesystem call site. A
    /// symlink committed inside the tracked tree that points outside the
    /// workdir must not be followed to read arbitrary files on disk.
    #[test]
    fn blame_on_a_symlink_escaping_the_workdir_is_rejected() {
        use std::process::Command;
        let dir = temp_repo("blame-symlink-escape");
        let run = |args: &[&str]| {
            Command::new("git")
                .args(args)
                .current_dir(&dir)
                .output()
                .unwrap();
        };

        let secret_dir =
            std::env::temp_dir().join(format!("gw-lg2-blame-secret-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&secret_dir);
        std::fs::create_dir_all(&secret_dir).unwrap();
        let secret_file = secret_dir.join("secret.txt");
        std::fs::write(&secret_file, "top-secret-contents\n").unwrap();

        #[cfg(unix)]
        std::os::unix::fs::symlink(&secret_file, dir.join("link.txt")).unwrap();
        #[cfg(windows)]
        std::os::windows::fs::symlink_file(&secret_file, dir.join("link.txt")).unwrap();

        run(&["add", "link.txt"]);
        run(&["commit", "-qm", "add escaping symlink"]);

        let result = libgit2_blame(dir.to_str().unwrap(), "link.txt", 10_000);
        assert!(
            result.is_err(),
            "expected an Err for a symlink escaping the workdir, got: {result:?}"
        );

        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&secret_dir);
    }
}
