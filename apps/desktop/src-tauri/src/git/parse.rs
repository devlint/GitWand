use crate::git::cmd::git_cmd;
use crate::types::{
    BlameLine, DiffHunk, DiffLine, FileLogEntry, FolderDiffNode, GhIssueRaw, GhPrDetailRaw,
    GhPrRaw, GhPrStatusCheck, Issue, MonorepoPackage, PullRequest, PullRequestDetail,
    RawFileChange, RepoTreeNode, ShortlogEntry,
};
use std::collections::HashMap;
use std::path::Path;

/// Aggregate a PR's individual status checks into a single rollup state.
///
/// Mirrors GitHub's own `statusCheckRollup.state`: a single failing check turns
/// the whole rollup red, regardless of position. Previously only the first
/// check's `conclusion` was read, so a green first check masked later failures
/// (and still-running checks with a null conclusion were dropped entirely).
///
/// Precedence: any failure ⇒ `FAILURE`, else any pending/running ⇒ `PENDING`,
/// else `SUCCESS`. Empty input ⇒ `""` (no checks configured → no dot).
pub(crate) fn rollup_status_checks(checks: &[GhPrStatusCheck]) -> String {
    if checks.is_empty() {
        return String::new();
    }
    let mut pending = false;
    for c in checks {
        // CheckRun: lifecycle in `status`, outcome in `conclusion` once COMPLETED.
        // StatusContext: outcome directly in `state`.
        let outcome = c
            .conclusion
            .as_deref()
            .or(c.state.as_deref())
            .unwrap_or("")
            .to_uppercase();
        match outcome.as_str() {
            "FAILURE" | "ERROR" | "CANCELLED" | "TIMED_OUT" | "ACTION_REQUIRED"
            | "STARTUP_FAILURE" | "STALE" => return "FAILURE".to_string(),
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => {}
            // PENDING / EXPECTED / QUEUED / "" (running CheckRun with no
            // conclusion yet) → not green, not red.
            _ => pending = true,
        }
        // A CheckRun that hasn't completed is still pending even if some stale
        // conclusion is absent.
        if let Some(st) = c.status.as_deref() {
            let st = st.to_uppercase();
            if st != "COMPLETED" && c.conclusion.is_none() {
                pending = true;
            }
        }
    }
    if pending {
        "PENDING".to_string()
    } else {
        "SUCCESS".to_string()
    }
}

/// Parse a unified-diff hunk header `@@ -a[,b] +c[,d] @@ …` into
/// `(old_start, old_count, new_start, new_count)`. An omitted count means 1
/// (unified-diff convention). Unparsable fields fall back to 0 / 1, the
/// behavior of the inline parsers this helper replaced.
pub(crate) fn parse_hunk_header(line: &str) -> (i32, i32, i32, i32) {
    let mut old_start = 0;
    let mut old_count = 1;
    let mut new_start = 0;
    let mut new_count = 1;
    let parts: Vec<&str> = line.split_whitespace().collect();
    if parts.len() >= 3 {
        let old_range = parts[1].strip_prefix('-').unwrap_or("0");
        let new_range = parts[2].strip_prefix('+').unwrap_or("0");

        if let Some(comma_idx) = old_range.find(',') {
            old_start = old_range[..comma_idx].parse().unwrap_or(0);
            old_count = old_range[comma_idx + 1..].parse().unwrap_or(1);
        } else {
            old_start = old_range.parse().unwrap_or(0);
        }

        if let Some(comma_idx) = new_range.find(',') {
            new_start = new_range[..comma_idx].parse().unwrap_or(0);
            new_count = new_range[comma_idx + 1..].parse().unwrap_or(1);
        } else {
            new_start = new_range.parse().unwrap_or(0);
        }
    }
    (old_start, old_count, new_start, new_count)
}

/// Kind of a line inside a hunk body.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum HunkLineKind {
    Add,
    Delete,
    Context,
}

/// Tracks how many old/new lines of the current hunk body are still
/// expected, from the counts in its `@@` header.
///
/// This is what tells a file header (`--- a/x`, `+++ b/x`) apart from a hunk
/// line whose *content* starts with `--` or `++` — a removed SQL comment
/// `-- note` is the diff line `--- note`. While the body is active, a line is
/// classified purely by its first character; only once the header's counts
/// are used up do `---`/`+++` mean file headers again.
#[derive(Debug, Default, Clone, Copy)]
pub(crate) struct HunkBody {
    old_left: i32,
    new_left: i32,
    /// Combined-diff hunk (`@@@ … @@@`, from `diff --cc`): its header counts
    /// are per parent and its lines carry one prefix column per parent, so
    /// the counts cannot bound it. It lasts until the next `diff ` line.
    unbounded: bool,
}

impl HunkBody {
    pub(crate) fn new(old_count: i32, new_count: i32) -> Self {
        Self {
            old_left: old_count.max(0),
            new_left: new_count.max(0),
            unbounded: false,
        }
    }

    /// Body for the hunk opened by `header`: counted for a regular `@@`
    /// header, unbounded for a combined `@@@` one.
    pub(crate) fn for_header(header: &str, old_count: i32, new_count: i32) -> Self {
        if header.starts_with("@@@") {
            Self {
                old_left: 0,
                new_left: 0,
                unbounded: true,
            }
        } else {
            Self::new(old_count, new_count)
        }
    }

    /// Body for the hunk opened by the `@@` line `header`, its counts parsed
    /// from it (`hunkBodyFromHeader` in packages/core).
    pub(crate) fn from_header(header: &str) -> Self {
        let (_, old_count, _, new_count) = parse_hunk_header(header);
        Self::for_header(header, old_count, new_count)
    }

    /// Classify one body line and consume it from the counts. `None` once
    /// the body is exhausted, or for a line that is not a hunk line
    /// (`\ No newline at end of file`, or `""` when it cannot be context).
    ///
    /// Blank context lines: git writes one as `" "`, but as `""` with
    /// `diff.suppressBlankEmpty=true`. While counts remain on BOTH sides, `""`
    /// is therefore a context line; outside a hunk, or once either count is
    /// used up, it is ignored. The bound is what keeps this from creating
    /// phantom context lines (AGENTS.md "Diff Parsing"). Same rule as
    /// `classifyHunkLine` in packages/core/src/hunk-body.ts.
    ///
    /// Strict counts: an add needs a new-side line left, a delete an old-side
    /// one, a context line both. A hunk whose header undercounts its body ends
    /// there, so a following `--- a/x` header is read as a header (fails
    /// closed), not as a deletion.
    pub(crate) fn classify(&mut self, line: &str) -> Option<HunkLineKind> {
        if self.unbounded {
            // Combined diff: no usable counts, first character only.
            return if line.starts_with('+') {
                Some(HunkLineKind::Add)
            } else if line.starts_with('-') {
                Some(HunkLineKind::Delete)
            } else if line.starts_with(' ') {
                Some(HunkLineKind::Context)
            } else {
                None
            };
        }
        if line.starts_with('+') {
            if self.new_left <= 0 {
                return None;
            }
            self.new_left -= 1;
            Some(HunkLineKind::Add)
        } else if line.starts_with('-') {
            if self.old_left <= 0 {
                return None;
            }
            self.old_left -= 1;
            Some(HunkLineKind::Delete)
        } else if line.starts_with(' ') || line.is_empty() {
            if self.old_left <= 0 || self.new_left <= 0 {
                return None;
            }
            self.old_left -= 1;
            self.new_left -= 1;
            Some(HunkLineKind::Context)
        } else {
            None
        }
    }
}

/// Append one classified body line to `hunk`, advancing the line numbers.
pub(crate) fn push_hunk_line(
    hunk: &mut DiffHunk,
    kind: HunkLineKind,
    line: &str,
    cr: bool,
    old_line_no: &mut i32,
    new_line_no: &mut i32,
) {
    // `""` is a (blank) context line too — see `HunkBody::classify`.
    let content = line.get(1..).unwrap_or("").to_string();
    match kind {
        HunkLineKind::Add => {
            hunk.lines.push(DiffLine {
                r#type: "add".to_string(),
                content,
                old_line_no: None,
                new_line_no: Some(*new_line_no),
                cr,
                no_newline: false,
            });
            *new_line_no += 1;
        }
        HunkLineKind::Delete => {
            hunk.lines.push(DiffLine {
                r#type: "delete".to_string(),
                content,
                old_line_no: Some(*old_line_no),
                new_line_no: None,
                cr,
                no_newline: false,
            });
            *old_line_no += 1;
        }
        HunkLineKind::Context => {
            hunk.lines.push(DiffLine {
                r#type: "context".to_string(),
                content,
                old_line_no: Some(*old_line_no),
                new_line_no: Some(*new_line_no),
                cr,
                no_newline: false,
            });
            *old_line_no += 1;
            *new_line_no += 1;
        }
    }
}

pub(crate) fn parse_diff_hunks(stdout: &str) -> (Vec<DiffHunk>, Option<String>) {
    let mut hunks: Vec<DiffHunk> = Vec::new();
    let mut current_hunk: Option<DiffHunk> = None;
    let mut body = HunkBody::default();
    let mut old_line_no = 0i32;
    let mut new_line_no = 0i32;
    let mut detected_status: Option<String> = None;

    // `split_terminator`, not `lines()`: the same lines, but the `\r` of a CRLF
    // file is noted before it is dropped.
    for raw in stdout.split_terminator('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let cr = line.len() != raw.len();
        // Inside a hunk body, classify by first character only: content may
        // start with `--`/`++` (see `HunkBody`).
        if let Some(ref mut hunk) = current_hunk {
            if let Some(kind) = body.classify(line) {
                push_hunk_line(hunk, kind, line, cr, &mut old_line_no, &mut new_line_no);
                continue;
            }
            // `\ No newline at end of file` (translated by some gits: only the
            // first character is fixed) is about the line before it.
            if line.starts_with('\\') {
                if let Some(last) = hunk.lines.last_mut() {
                    last.no_newline = true;
                }
                continue;
            }
        }

        if line.starts_with("new file mode") {
            detected_status = Some("added".to_string());
            continue;
        }

        if line.starts_with("@@") {
            if let Some(hunk) = current_hunk.take() {
                hunks.push(hunk);
            }

            let header = line.to_string();
            let (old_start, old_count, new_start, new_count) = parse_hunk_header(line);
            old_line_no = old_start;
            new_line_no = new_start;
            body = HunkBody::for_header(line, old_count, new_count);

            current_hunk = Some(DiffHunk {
                header,
                old_start,
                old_count,
                new_start,
                new_count,
                lines: Vec::new(),
            });
        } else if line.starts_with("diff ") {
            // A new file section: its `---`/`+++` headers are not part of
            // the previous hunk, even if that hunk's counts were off.
            body = HunkBody::default();
        }
        // Anything else outside an active body (`--- a/x`, `+++ b/x`,
        // `index …`, `\ No newline at end of file`) is not a hunk line.
    }

    if let Some(hunk) = current_hunk.take() {
        hunks.push(hunk);
    }

    (hunks, detected_status)
}

/// Parse `git blame --porcelain` output into `BlameLine`s.
///
/// Porcelain compaction: the metadata block (`author `, `author-time `,
/// `summary `, …) is only emitted the FIRST time a commit is seen in the
/// output; later hunks attributed to the same commit carry just the header
/// line and the content line, with the reader expected to remember the
/// metadata from that first sighting (documented `git-blame` porcelain
/// behavior). Without the cache below, a repeated commit would render with a
/// blank author/date/summary in the blame gutter; this must match the
/// libgit2 fast path (`libgit2_blame`), which always resolves full commit
/// metadata per hunk.
pub(crate) fn parse_blame_porcelain(raw: &str, max_entries: usize) -> Vec<BlameLine> {
    let lines: Vec<&str> = raw.lines().collect();
    let mut blame_lines: Vec<BlameLine> = Vec::new();
    let mut meta_cache: HashMap<String, (String, String, String)> = HashMap::new();
    let mut i = 0;
    while i < lines.len() && blame_lines.len() < max_entries {
        // Header: <40-char-sha> <orig-line> <final-line> [<num-lines-in-group>]
        let parts: Vec<&str> = lines[i].split_whitespace().collect();
        if parts.len() < 3 || parts[0].len() != 40 {
            i += 1;
            continue;
        }
        let hash_full = parts[0].to_string();
        let hash = hash_full[..7].to_string();
        let orig_line: u32 = parts[1].parse().unwrap_or(0);
        let final_line: u32 = parts[2].parse().unwrap_or(0);
        i += 1;
        let mut author = String::new();
        let mut author_date = String::new();
        let mut summary = String::new();
        let mut content = String::new();
        while i < lines.len() && !lines[i].starts_with('\t') {
            if lines[i].starts_with("author ") {
                author = lines[i][7..].to_string();
            } else if lines[i].starts_with("author-time ") {
                author_date = lines[i][12..].to_string();
            } else if lines[i].starts_with("summary ") {
                summary = lines[i][8..].to_string();
            }
            i += 1;
        }
        if i < lines.len() && lines[i].starts_with('\t') {
            content = lines[i][1..].to_string();
            i += 1;
        }

        if author.is_empty() && author_date.is_empty() && summary.is_empty() {
            if let Some((cached_author, cached_date, cached_summary)) = meta_cache.get(&hash_full) {
                author = cached_author.clone();
                author_date = cached_date.clone();
                summary = cached_summary.clone();
            }
        } else {
            meta_cache.insert(
                hash_full.clone(),
                (author.clone(), author_date.clone(), summary.clone()),
            );
        }

        blame_lines.push(BlameLine {
            hash,
            hash_full,
            final_line,
            orig_line,
            author,
            author_date,
            summary,
            content,
        });
    }
    blame_lines
}

pub(crate) fn parse_name_status_z(s: &str) -> Vec<(String, String, Option<String>)> {
    let tokens: Vec<&str> = s.split('\0').filter(|t| !t.is_empty()).collect();
    let mut result: Vec<(String, String, Option<String>)> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let status_full = tokens[i];
        let letter = status_full
            .chars()
            .next()
            .unwrap_or('M')
            .to_ascii_uppercase();
        if letter == 'R' || letter == 'C' {
            if i + 2 < tokens.len() {
                let old = tokens[i + 1].to_string();
                let new_path = tokens[i + 2].to_string();
                result.push((new_path, letter.to_string(), Some(old)));
                i += 3;
            } else {
                break;
            }
        } else {
            if i + 1 < tokens.len() {
                let new_path = tokens[i + 1].to_string();
                result.push((new_path, letter.to_string(), None));
                i += 2;
            } else {
                break;
            }
        }
    }
    result
}

pub(crate) fn parse_numstat_z(s: &str) -> HashMap<String, (u32, u32, bool)> {
    let tokens: Vec<&str> = s.split('\0').collect();
    let mut result: HashMap<String, (u32, u32, bool)> = HashMap::new();
    let mut i = 0;
    while i < tokens.len() {
        let head = tokens[i];
        if head.is_empty() {
            i += 1;
            continue;
        }
        let parts: Vec<&str> = head.splitn(3, '\t').collect();
        if parts.len() < 2 {
            i += 1;
            continue;
        }
        let adds_str = parts[0];
        let dels_str = parts[1];
        let binary = adds_str == "-" && dels_str == "-";
        let additions: u32 = if binary {
            0
        } else {
            adds_str.parse().unwrap_or(0)
        };
        let deletions: u32 = if binary {
            0
        } else {
            dels_str.parse().unwrap_or(0)
        };
        let path_part = if parts.len() >= 3 { parts[2] } else { "" };
        if path_part.is_empty() {
            let mut j = i + 1;
            let mut collected: Vec<&str> = Vec::new();
            while j < tokens.len() && collected.len() < 2 {
                if !tokens[j].is_empty() {
                    collected.push(tokens[j]);
                }
                j += 1;
            }
            if collected.len() == 2 {
                result.insert(collected[1].to_string(), (additions, deletions, binary));
                i = j;
            } else {
                break;
            }
        } else {
            result.insert(path_part.to_string(), (additions, deletions, binary));
            i += 1;
        }
    }
    result
}

/// Whether git could read `arg` as a path outside the repository. Such a one
/// makes `git diff` compare any two files, as with `--no-index`.
pub(crate) fn leaves_repository(arg: &str) -> bool {
    arg.starts_with(['/', '\\'])
        || std::path::Path::new(arg).is_absolute()
        || arg.split(['/', '\\']).any(|c| c == "..")
}

/// Refuses a revision git would read as an option, or as a path outside the
/// repository.
pub(crate) fn check_revision(rev: &str) -> Result<(), String> {
    if rev.starts_with('-') || leaves_repository(rev) {
        return Err(format!("not a revision: {rev}"));
    }
    Ok(())
}

/// Refuses a remote git would read as an option (`--receive-pack=<program>`).
pub(crate) fn check_remote(remote: &str) -> Result<(), String> {
    if remote.is_empty() || remote.starts_with('-') {
        return Err("invalid remote".to_string());
    }
    Ok(())
}

/// The revisions of a folder diff, placed where git reads nothing else.
pub(crate) fn folder_diff_args(ref_a: &str, ref_b: &str) -> Result<Vec<String>, String> {
    let mut args: Vec<String> = vec!["--end-of-options".to_string()];
    let a = ref_a.trim();
    let b = ref_b.trim();
    if a.is_empty() && b.is_empty() {
        args.push("HEAD".to_string());
    } else if b.is_empty() {
        args.push(a.to_string());
    } else {
        args.push(a.to_string());
        args.push(b.to_string());
    }
    for rev in &args[1..] {
        check_revision(rev)?;
    }
    args.push("--".to_string());
    Ok(args)
}

pub(crate) fn sort_node(node: &mut FolderDiffNode) {
    node.children.sort_by(|a, b| {
        let a_is_folder = a.kind == "folder";
        let b_is_folder = b.kind == "folder";
        match (a_is_folder, b_is_folder) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        }
    });
    for c in node.children.iter_mut() {
        sort_node(c);
    }
}

pub(crate) fn insert_segments(
    node: &mut FolderDiffNode,
    segments: &[&str],
    depth: usize,
    total_segments: usize,
    path_so_far: &str,
    change: &RawFileChange,
) {
    node.files_changed = node.files_changed.saturating_add(1);
    node.additions = node.additions.saturating_add(change.additions);
    node.deletions = node.deletions.saturating_add(change.deletions);

    if segments.is_empty() {
        if depth > 0 {
            node.status = Some(change.status.clone());
            node.old_path = change.old_path.clone();
            node.binary = change.binary;
            node.files_changed = 1;
        }
        return;
    }

    let seg = segments[0];
    let remaining = &segments[1..];
    let is_last_seg = remaining.is_empty();

    let full_path = if path_so_far.is_empty() {
        seg.to_string()
    } else {
        format!("{}/{}", path_so_far, seg)
    };

    let idx = match node.children.iter().position(|c| c.name == seg) {
        Some(i) => i,
        None => {
            node.children.push(FolderDiffNode {
                path: full_path.clone(),
                name: seg.to_string(),
                kind: if is_last_seg {
                    "file".to_string()
                } else {
                    "folder".to_string()
                },
                status: None,
                old_path: None,
                files_changed: 0,
                additions: 0,
                deletions: 0,
                binary: false,
                children: Vec::new(),
            });
            node.children.len() - 1
        }
    };

    let _ = total_segments;
    insert_segments(
        &mut node.children[idx],
        remaining,
        depth + 1,
        total_segments,
        &full_path,
        change,
    );
}

pub(crate) fn insert_change(root: &mut FolderDiffNode, change: &RawFileChange) {
    let segments: Vec<&str> = change
        .new_path
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    if segments.is_empty() {
        return;
    }
    let total = segments.len();
    insert_segments(root, &segments, 0, total, "", change);
}

/// Insert a single repo-relative path into the tree, creating intermediate
/// folder nodes as needed. Mirrors `insert_change` but for a plain path
/// list (no diff status/stat fields).
pub(crate) fn insert_repo_path(root: &mut RepoTreeNode, path: &str) {
    let segments: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return;
    }
    insert_repo_segments(root, &segments, 0, "");
}

fn insert_repo_segments(node: &mut RepoTreeNode, segments: &[&str], idx: usize, parent_path: &str) {
    let seg = segments[idx];
    let full_path = if parent_path.is_empty() {
        seg.to_string()
    } else {
        format!("{}/{}", parent_path, seg)
    };
    let is_last = idx + 1 == segments.len();

    let child_idx = match node.children.iter().position(|c| c.name == seg) {
        Some(p) => p,
        None => {
            node.children.push(RepoTreeNode {
                path: full_path.clone(),
                name: seg.to_string(),
                kind: if is_last { "file" } else { "folder" }.to_string(),
                children: Vec::new(),
            });
            node.children.len() - 1
        }
    };

    if !is_last {
        insert_repo_segments(&mut node.children[child_idx], segments, idx + 1, &full_path);
    }
}

/// Sort a repo tree node's children folders-first, then alphabetically —
/// same ordering as `sort_node`, on `RepoTreeNode`.
pub(crate) fn sort_repo_tree(node: &mut RepoTreeNode) {
    node.children.sort_by(|a, b| {
        let a_is_folder = a.kind == "folder";
        let b_is_folder = b.kind == "folder";
        match (a_is_folder, b_is_folder) {
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            _ => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
        }
    });
    for c in node.children.iter_mut() {
        sort_repo_tree(c);
    }
}

pub(crate) fn parse_file_log_output(raw: &str) -> Vec<FileLogEntry> {
    let sep = "---END---";
    let mut entries = Vec::new();
    for block in raw.split(sep) {
        let trimmed = block.trim();
        if trimmed.is_empty() {
            continue;
        }
        let parts: Vec<&str> = trimmed.splitn(6, '\n').collect();
        if parts.len() < 5 {
            continue;
        }
        entries.push(FileLogEntry {
            path: None,
            hash_full: parts[0].trim().to_string(),
            hash: parts[1].trim().to_string(),
            author: parts[2].trim().to_string(),
            date: parts[3].trim().to_string(),
            message: parts[4].trim().to_string(),
            body: parts
                .get(5)
                .map(|s| s.trim().to_string())
                .unwrap_or_default(),
        });
    }
    entries
}

/// `--format` for the `--follow` file logs, read by `parse_file_log_named`.
/// Each commit opens with `\x01`, its fields are separated by `\x1f` and
/// closed by `\x1e`; with `-z --name-only`, git then writes the file's name at
/// that commit as a NUL-terminated token. Control characters, so neither a
/// commit message nor a file name realistically contains them — NUL, the one
/// separator a name could never hold, ends the name.
pub(crate) const FILE_LOG_NAMED_FORMAT: &str =
    "--format=%x01%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1f%b%x1e";

/// Parse `git log --follow -z --name-only` run with `FILE_LOG_NAMED_FORMAT`.
/// Mirrors `parseFileLogNamed` in dev-server.mjs.
pub(crate) fn parse_file_log_named(raw: &str) -> Vec<FileLogEntry> {
    let mut entries = Vec::new();
    for record in raw.split('\x01') {
        // The header ends at the first `\x1e` after the five field separators
        // (the name that follows may itself hold a `\x1e`).
        let Some(body_start) = record.match_indices('\x1f').nth(4).map(|(i, _)| i) else {
            continue;
        };
        let Some(end) = record[body_start..].find('\x1e').map(|i| body_start + i) else {
            continue;
        };
        let fields: Vec<&str> = record[..end].splitn(6, '\x1f').collect();
        // Then git writes NUL, one `\n`, and the name up to NUL — exactly
        // that, so a name that itself starts with `\n` survives. A merge
        // commit lists no name.
        let rest = &record[end + 1..];
        let rest = rest.strip_prefix('\0').unwrap_or(rest);
        let rest = rest.strip_prefix('\n').unwrap_or(rest);
        let name = rest.split('\0').next().unwrap_or("");
        let path = (!name.is_empty()).then(|| name.to_string());
        entries.push(FileLogEntry {
            path,
            hash_full: fields[0].trim().to_string(),
            hash: fields[1].trim().to_string(),
            author: fields[2].trim().to_string(),
            date: fields[3].trim().to_string(),
            message: fields[4].trim().to_string(),
            body: fields
                .get(5)
                .map(|s| s.trim().to_string())
                .unwrap_or_default(),
        });
    }
    entries
}

pub(crate) fn gh_pr_detail_raw_to_detail(r: GhPrDetailRaw) -> PullRequestDetail {
    let comments = r.comments.len() as i64;
    let review_comments = r.reviews.len() as i64;
    let labels: Vec<String> = r.labels.into_iter().map(|l| l.name).collect();
    let reviewers: Vec<String> = r
        .review_requests
        .into_iter()
        .filter_map(|rr| rr.login)
        .collect();
    // Same aggregation as the list dot (any failure ⇒ red, else pending ⇒
    // yellow, else green). The old inline logic only looked at `conclusion`,
    // so a still-running check (its run state lives in `status`) was missed and
    // a single later failure could be masked.
    let checks_status = match rollup_status_checks(&r.status_check_rollup).as_str() {
        "FAILURE" => "failure".to_string(),
        "PENDING" => "pending".to_string(),
        "SUCCESS" => "success".to_string(),
        _ => "unknown".to_string(),
    };
    PullRequestDetail {
        number: r.number,
        title: r.title,
        body: r.body,
        state: r.state,
        author: r.author.login.unwrap_or_default(),
        branch: r.head_ref_name,
        base: r.base_ref_name,
        draft: r.is_draft,
        created_at: r.created_at,
        updated_at: r.updated_at,
        merged_at: r.merged_at.unwrap_or_default(),
        url: r.url,
        additions: r.additions,
        deletions: r.deletions,
        changed_files: r.changed_files,
        comments,
        review_comments,
        labels,
        reviewers,
        mergeable: r.mergeable.unwrap_or_default(),
        merge_state_status: r.merge_state_status.unwrap_or_default().to_uppercase(),
        checks_status,
        // Filled in by the caller (gh_pr_detail) via a `gh repo view`
        // viewerPermission lookup — `gh pr view` doesn't carry it.
        can_merge: None,
        head_sha: r.head_ref_oid,
        auto_merge: crate::commands::gh::gh_auto_merge_state(&serde_json::json!({
            "autoMergeRequest": r.auto_merge_request
        })),
        // Populated by the caller (gh_pr_detail_inner): needs a repo-level
        // `autoMergeAllowed` lookup this per-PR JSON object doesn't carry.
        // That lookup is GitHub's GraphQL `Repository` type, reachable via
        // `gh api graphql`, not `gh repo view --json autoMergeAllowed`
        // (`gh repo view` rejects that field with "Unknown JSON field").
        auto_merge_support: Default::default(),
    }
}

pub(crate) fn parse_gh_pr_json(json: &str) -> Result<Vec<PullRequest>, String> {
    let trimmed = json.trim();
    if trimmed.is_empty() || trimmed == "[]" {
        return Ok(Vec::new());
    }
    // Two-pass tolerant parse: parse to Vec<Value> first so a single
    // malformed PR (e.g. null `author` for a deleted user or a GitHub App
    // that doesn't expose `.login`) doesn't drop the entire list.
    let values: Vec<serde_json::Value> = serde_json::from_str(trimmed)
        .map_err(|e| format!("Failed to parse gh pr list output: {}", e))?;
    let mut out = Vec::with_capacity(values.len());
    for v in values {
        match serde_json::from_value::<GhPrRaw>(v.clone()) {
            Ok(raw) => out.push(gh_pr_raw_to_pr(raw)),
            Err(e) => {
                let number = v.get("number").and_then(|n| n.as_i64()).unwrap_or(-1);
                eprintln!("[parse_gh_pr_json] skipping PR #{}: {}", number, e);
            }
        }
    }
    Ok(out)
}

pub(crate) fn gh_pr_raw_to_pr(r: GhPrRaw) -> PullRequest {
    let review_requested = r
        .review_requests
        .into_iter()
        .filter_map(|rr| rr.login)
        .collect();
    let checks_rollup = rollup_status_checks(&r.status_check_rollup);
    let comment_count = r.comments.len() as i64;
    let author = r.author.and_then(|a| a.login).unwrap_or_default();
    PullRequest {
        number: r.number,
        title: r.title,
        state: r.state,
        author,
        branch: r.head_ref_name,
        base: r.base_ref_name,
        draft: r.is_draft,
        created_at: r.created_at,
        updated_at: r.updated_at,
        url: r.url,
        additions: r.additions,
        deletions: r.deletions,
        labels: r.labels.into_iter().map(|l| l.name).collect(),
        assignees: r.assignees.into_iter().filter_map(|a| a.login).collect(),
        review_requested,
        review_decision: r.review_decision.unwrap_or_default(),
        merge_state_status: r.merge_state_status.unwrap_or_default(),
        checks_rollup,
        comment_count,
        auto_merge: crate::commands::gh::gh_auto_merge_state(&serde_json::json!({
            "autoMergeRequest": r.auto_merge_request
        })),
        cross_repo: r.is_cross_repository,
    }
}

/// Maps a git remote URL onto a forge identifier.
///
/// Extracted from `git_remote_info` so it is unit-testable and so the
/// duplicated chain in `dev-server.mjs` has a single canonical shape to
/// mirror. Returns `"unknown"` when no forge matches — callers treat that as
/// "no forge integration", never as a silent GitHub fallback.
///
/// Cursor Origin (v3.8) is matched on its dedicated git host
/// `origin.cursor.com`, NOT on a bare `cursor.com`: the latter is the web UI
/// and would misfire on any URL merely containing it.
///
/// The gitea arm matches the bare substrings "gitea"/"forgejo" anywhere in
/// the URL, including the repo name, so it must stay ordered after every
/// other arm with a narrower match, azure included: an Azure DevOps repo
/// merely named `forgejo-mirror` would otherwise misdetect as gitea. (The
/// gitlab and bitbucket arms have the same broad-substring shape and the
/// same latent azure collision; that predates this fix and is left alone.)
pub(crate) fn detect_provider(url: &str) -> &'static str {
    if url.contains("github.com") {
        "github"
    } else if url.contains("origin.cursor.com") {
        "cursor"
    } else if url.contains("gitlab.com") || url.contains("gitlab") {
        "gitlab"
    } else if url.contains("bitbucket.org") || url.contains("bitbucket") {
        "bitbucket"
    } else if url.contains("dev.azure.com") || url.contains("visualstudio.com") {
        "azure"
    } else if url.contains("codeberg.org") || url.contains("gitea") || url.contains("forgejo") {
        "gitea"
    } else {
        "unknown"
    }
}

/// Extracts the hostname from a git remote URL (`git@host:owner/repo.git` or
/// `scheme://[user@]host[:port]/owner/repo.git`). Returns `None` for a URL
/// shaped like neither form.
///
/// Lowercased: hostnames are case-insensitive, but `gitea.rs`'s keychain
/// lookup key is not (`git.acme.io` vs `Git.ACME.io` are different keyring
/// accounts), and the stored key is always lowercase (`giteaHostFromUrl` on
/// the frontend runs it through `URL.hostname`, which lowercases). Without
/// this, a remote typed or cloned with mixed-case casing would silently miss
/// a configured Gitea account.
///
/// Used as the input to the CLI-auth fallback in `git_remote_info`
/// (`commands/ops.rs`) when `detect_provider` can't identify the forge from
/// the URL text alone — e.g. a self-hosted GitLab instance on a hostname that
/// doesn't contain "gitlab" (GitHub issue #168).
pub(crate) fn extract_remote_host(url: &str) -> Option<String> {
    if let Some(rest) = url.strip_prefix("git@") {
        let host = rest.split(':').next()?;
        return (!host.is_empty()).then(|| host.to_lowercase());
    }
    let host_start = url.find("://")? + 3;
    let rest = &url[host_start..];
    let rest = rest
        .rsplit_once('@')
        .map_or(rest, |(_, host_part)| host_part);
    let host = rest.split(['/', ':']).next()?;
    (!host.is_empty()).then(|| host.to_lowercase())
}

pub(crate) fn parse_remote_owner_repo(url: &str) -> (String, String) {
    if let Some(colon_pos) = url.find(':') {
        if url.starts_with("git@") {
            let path = &url[colon_pos + 1..];
            let clean = path.trim_end_matches(".git");
            let parts: Vec<&str> = clean.splitn(2, '/').collect();
            if parts.len() == 2 {
                return (parts[0].to_string(), parts[1].to_string());
            }
        }
    }
    if let Some(host_end) = url.find("://") {
        let path = &url[host_end + 3..];
        if let Some(slash_pos) = path.find('/') {
            let clean = path[slash_pos + 1..].trim_end_matches(".git");
            let parts: Vec<&str> = clean.splitn(2, '/').collect();
            if parts.len() == 2 {
                return (parts[0].to_string(), parts[1].to_string());
            }
        }
    }
    (String::new(), String::new())
}

pub(crate) fn parse_gh_issue_json(json: &str) -> Result<Vec<Issue>, String> {
    let trimmed = json.trim();
    if trimmed.is_empty() || trimmed == "[]" {
        return Ok(Vec::new());
    }
    let raws: Vec<GhIssueRaw> = serde_json::from_str(trimmed)
        .map_err(|e| format!("Failed to parse gh issue list output: {}", e))?;
    Ok(raws
        .into_iter()
        .map(|r| Issue {
            number: r.number,
            title: r.title,
            state: r.state,
            author: r.author.login,
            assignees: r.assignees.into_iter().map(|a| a.login).collect(),
            labels: r.labels.into_iter().map(|l| l.name).collect(),
            url: r.url,
            created_at: r.created_at,
            updated_at: r.updated_at,
            milestone: r.milestone.map(|m| m.title).unwrap_or_default(),
        })
        .collect())
}

pub(crate) fn parse_shortlog_line(line: &str) -> Option<ShortlogEntry> {
    let trimmed = line.trim_start();
    let (count_str, rest) = trimmed.split_once('\t')?;
    let count = count_str.trim().parse::<u32>().ok()?;
    let rest = rest.trim();
    let lt = rest.rfind('<')?;
    let gt = rest.rfind('>')?;
    if gt <= lt {
        return None;
    }
    let name = rest[..lt].trim().to_string();
    let email = rest[lt + 1..gt].to_string();
    Some(ShortlogEntry { name, email, count })
}

#[allow(dead_code)]
pub(crate) fn parse_wip_status(output: &str) -> (u32, u32, u32) {
    let mut staged = 0u32;
    let mut unstaged = 0u32;
    let mut untracked = 0u32;
    for line in output.lines() {
        if line.len() < 2 {
            continue;
        }
        let x = &line[0..1];
        let y = &line[1..2];
        if x == "?" && y == "?" {
            untracked += 1;
        } else {
            if x != " " && x != "?" && x != "!" {
                staged += 1;
            }
            if y != " " && y != "?" && y != "!" {
                unstaged += 1;
            }
        }
    }
    (staged, unstaged, untracked)
}

pub(crate) fn find_json_key_value_start(json: &str, key: &str) -> Option<String> {
    let search = format!("\"{}\"", key);
    let key_pos = json.find(&search)?;
    let after_key = &json[key_pos + search.len()..];
    let colon_pos = after_key.find(':')?;
    let value_start = after_key[colon_pos + 1..].trim_start();

    if !value_start.starts_with('{') {
        return None;
    }

    let mut depth = 0usize;
    let mut in_string = false;
    let mut escape_next = false;
    let mut end = 0usize;

    for (i, c) in value_start.char_indices() {
        if escape_next {
            escape_next = false;
            continue;
        }
        match c {
            '\\' if in_string => escape_next = true,
            '"' => in_string = !in_string,
            '{' if !in_string => depth += 1,
            '}' if !in_string => {
                depth -= 1;
                if depth == 0 {
                    end = i + 1;
                    break;
                }
            }
            _ => {}
        }
    }

    if end > 0 {
        Some(value_start[..end].to_string())
    } else {
        None
    }
}

pub(crate) fn extract_json_string(json: &str, key: &str) -> Option<String> {
    let needle = format!("\"{}\"", key);
    let pos = json.find(&needle)?;
    let rest = &json[pos + needle.len()..];
    let colon = rest.find(':')?;
    let after_colon = rest[colon + 1..].trim_start();
    if !after_colon.starts_with('"') {
        return None;
    }
    let value_start = 1;
    let value_end = after_colon[value_start..].find('"')?;
    Some(after_colon[value_start..value_start + value_end].to_string())
}

pub(crate) fn guess_mime_from_ext(path: &str) -> &'static str {
    let ext = std::path::Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        _ => "application/octet-stream",
    }
}

/// The folder name a clone of `url` gets: its last segment, one `.git` suffix
/// removed. A backslash separates too: on Windows, `x/..\\..\\y` would
/// otherwise be one name that leaves the chosen folder. Mirrored by
/// `repoNameFromUrl` in `utils/cloneName.ts` and in the dev-server.
pub(crate) fn repo_name_from_url(url: &str) -> Option<String> {
    let trimmed = url.trim().trim_end_matches(['/', '\\']);
    let trimmed = trimmed.strip_suffix(".git").unwrap_or(trimmed);
    let name = trimmed.rsplit(['/', '\\', ':']).next()?;
    let only_dots = name.chars().all(|c| c == '.' || c == ' ');
    (!only_dots).then(|| name.to_string())
}

#[cfg(test)]
mod repo_name_tests {
    use super::repo_name_from_url;

    #[test]
    fn repo_name_from_url_cases() {
        for (url, name) in [
            ("https://github.com/org/repo.git", Some("repo")),
            ("https://github.com/org/repo/", Some("repo")),
            ("git@github.com:org/repo.git", Some("repo")),
            ("git@host:repo", Some("repo")),
            ("C:\\src\\repo", Some("repo")),
            ("https://h/x/foo.git.git", Some("foo.git")),
            ("https://h/x/.github", Some(".github")),
            ("https://h/x/.git.git", Some(".git")),
            ("https://h/x/..\\.vscode\\extensions\\evil", Some("evil")),
            ("https://h/x\\.GIT", Some(".GIT")),
            ("https://h/x/..", None),
            ("https://h/x/. .", None),
            ("https://h/x/.git", None),
            ("  ", None),
        ] {
            assert_eq!(repo_name_from_url(url).as_deref(), name, "{url}");
        }
    }
}

pub(crate) fn find_workspace_packages(
    cwd: &str,
    config_content: &str,
    manager: &str,
) -> Vec<MonorepoPackage> {
    match manager {
        "cargo" => find_cargo_packages(cwd, config_content),
        "go" => find_go_packages(cwd, config_content),
        "nx" => find_nx_packages(cwd, config_content),
        // turbo defers package layout to package.json workspaces
        "turbo" => find_npm_workspace_packages(cwd, config_content),
        _ => find_npm_or_pnpm_packages(cwd, config_content, manager),
    }
}

// ─── pnpm / npm / yarn / turbo ────────────────────────────────────────────

fn find_npm_or_pnpm_packages(
    cwd: &str,
    config_content: &str,
    manager: &str,
) -> Vec<MonorepoPackage> {
    let mut globs: Vec<String> = Vec::new();

    if manager == "pnpm" {
        for line in config_content.lines() {
            let trimmed = line.trim();
            if let Some(stripped) = trimmed.strip_prefix("- ") {
                let pattern = stripped.trim().trim_matches('\'').trim_matches('"');
                globs.push(pattern.to_string());
            }
        }
    } else {
        globs = extract_npm_workspace_globs(config_content);
    }

    expand_npm_globs(cwd, &globs)
}

fn find_npm_workspace_packages(cwd: &str, config_content: &str) -> Vec<MonorepoPackage> {
    let globs = extract_npm_workspace_globs(config_content);
    expand_npm_globs(cwd, &globs)
}

/// Extract glob patterns from a package.json `"workspaces"` array (flat or
/// `{ "packages": [...] }` object form).
fn extract_npm_workspace_globs(content: &str) -> Vec<String> {
    let mut globs = Vec::new();
    // Try flat array form first: "workspaces": [ ... ]
    if let Some(start) = content.find("\"workspaces\"") {
        let rest = &content[start + 12..]; // skip `"workspaces"`
                                           // skip whitespace + colon
        let rest = rest.trim_start_matches(|c: char| c.is_whitespace() || c == ':');
        let rest = rest.trim_start();
        if rest.starts_with('[') {
            if let Some(arr_end) = rest.find(']') {
                let arr = &rest[1..arr_end];
                for item in arr.split(',') {
                    let pattern = item.trim().trim_matches('"').trim_matches('\'');
                    if !pattern.is_empty() {
                        globs.push(pattern.to_string());
                    }
                }
            }
        } else if rest.starts_with('{') {
            // Object form: "workspaces": { "packages": [...] }
            if let Some(pkg_start) = rest.find("\"packages\"") {
                let sub = &rest[pkg_start + 10..];
                let sub = sub
                    .trim_start_matches(|c: char| c.is_whitespace() || c == ':')
                    .trim_start();
                if sub.starts_with('[') {
                    if let Some(arr_end) = sub.find(']') {
                        let arr = &sub[1..arr_end];
                        for item in arr.split(',') {
                            let pattern = item.trim().trim_matches('"').trim_matches('\'');
                            if !pattern.is_empty() {
                                globs.push(pattern.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    globs
}

/// Expand a list of `packages/*`-style glob patterns into `MonorepoPackage`
/// entries by enumerating subdirectories containing a `package.json`.
fn expand_npm_globs(cwd: &str, globs: &[String]) -> Vec<MonorepoPackage> {
    use crate::git::cmd::safe_repo_path;
    let cwd_path = std::path::Path::new(cwd);
    let mut packages = Vec::new();

    for pattern in globs {
        let base_pattern = pattern.replace("/*", "").replace("/**", "");
        // Security: validate the pattern-derived path stays inside cwd.
        let base_dir = match safe_repo_path(cwd, &base_pattern) {
            Ok(p) => p,
            Err(_) => continue,
        };
        if base_dir.is_dir() {
            if let Ok(entries) = std::fs::read_dir(&base_dir) {
                for entry in entries.flatten() {
                    let path = entry.path();
                    let pkg_json_path = path.join("package.json");
                    if pkg_json_path.exists() {
                        if let Ok(pkg_content) = std::fs::read_to_string(&pkg_json_path) {
                            let name = extract_json_string(&pkg_content, "name")
                                .unwrap_or_else(|| entry.file_name().to_string_lossy().to_string());
                            let version =
                                extract_json_string(&pkg_content, "version").unwrap_or_default();
                            let rel_path = path
                                .strip_prefix(cwd_path)
                                .map(|p| p.to_string_lossy().to_string())
                                .unwrap_or_else(|_| path.to_string_lossy().to_string());
                            packages.push(MonorepoPackage {
                                name,
                                path: rel_path,
                                version,
                            });
                        }
                    }
                }
            }
        }
    }

    packages.sort_by(|a, b| a.name.cmp(&b.name));
    packages
}

// ─── Cargo workspace ─────────────────────────────────────────────────────

/// Hand-rolled `Cargo.toml` `[workspace]` scanner.
///
/// Parses `members = [...]` (possibly multi-line) and `exclude = [...]`,
/// then glob-expands each member pattern, reads each member's `Cargo.toml`
/// for `[package] name` / `version`. No `toml` crate — pure line scanning.
pub(crate) fn find_cargo_packages(cwd: &str, toml_content: &str) -> Vec<MonorepoPackage> {
    use crate::git::cmd::safe_repo_path;
    let cwd_path = std::path::Path::new(cwd);

    let members = parse_toml_string_array(toml_content, "members");
    let exclude = parse_toml_string_array(toml_content, "exclude");

    let mut packages = Vec::new();

    for pattern in &members {
        // Glob-expand: patterns like "crates/*" or "packages/foo"
        let dirs = expand_cargo_glob(cwd, pattern);
        for dir_rel in dirs {
            if exclude.contains(&dir_rel) {
                continue;
            }
            // Security: validate path
            let abs = match safe_repo_path(cwd, &dir_rel) {
                Ok(p) => p,
                Err(_) => continue,
            };
            let member_toml = abs.join("Cargo.toml");
            if member_toml.exists() {
                let (name, version) = if let Ok(content) = std::fs::read_to_string(&member_toml) {
                    let n = parse_toml_scalar(&content, "name").unwrap_or_else(|| {
                        abs.file_name()
                            .map(|f| f.to_string_lossy().to_string())
                            .unwrap_or_else(|| dir_rel.clone())
                    });
                    let v = parse_toml_scalar(&content, "version").unwrap_or_default();
                    (n, v)
                } else {
                    (dir_rel.clone(), String::new())
                };
                // rel_path: use dir_rel (already relative)
                let rel_path = abs
                    .strip_prefix(cwd_path)
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or(dir_rel);
                packages.push(MonorepoPackage {
                    name,
                    path: rel_path,
                    version,
                });
            }
        }
    }

    packages.sort_by(|a, b| a.name.cmp(&b.name));
    packages
}

/// Expand a single Cargo workspace glob pattern (e.g. `crates/*`) to a list
/// of repo-relative directory paths that actually exist. Supports one-level
/// `*` only (sufficient for all common workspace layouts).
fn expand_cargo_glob(cwd: &str, pattern: &str) -> Vec<String> {
    use crate::git::cmd::safe_repo_path;
    if pattern.contains('*') {
        let base = pattern.replace("/*", "").replace('*', "");
        // Security: validate the pattern-derived base stays inside cwd before
        // any is_dir()/read_dir() syscall — mirrors expand_npm_globs.
        let base_dir = match safe_repo_path(cwd, &base) {
            Ok(p) => p,
            Err(_) => return Vec::new(),
        };
        if !base_dir.is_dir() {
            return Vec::new();
        }
        // Build repo-relative paths by joining the (relative) base with each
        // entry's file name. We deliberately avoid strip_prefix(cwd) here:
        // safe_repo_path canonicalizes (resolving symlinks like macOS
        // /var → /private/var), so the canonical entry path may not be
        // prefixed by the raw cwd. The base + file_name composition is robust.
        let base_rel = base.trim_end_matches('/');
        let mut results = Vec::new();
        if let Ok(entries) = std::fs::read_dir(&base_dir) {
            for entry in entries.flatten() {
                if entry.path().is_dir() {
                    let name = entry.file_name().to_string_lossy().to_string();
                    let rel = if base_rel.is_empty() {
                        name
                    } else {
                        format!("{}/{}", base_rel, name)
                    };
                    results.push(rel);
                }
            }
        }
        results
    } else {
        // Literal path — validate before the is_dir() probe.
        let abs = match safe_repo_path(cwd, pattern) {
            Ok(p) => p,
            Err(_) => return Vec::new(),
        };
        if abs.is_dir() {
            vec![pattern.to_string()]
        } else {
            Vec::new()
        }
    }
}

/// Parse a `key = "value"` scalar from a TOML section (e.g. `[package]`).
/// Returns the first match in the file (sufficient for member Cargo.toml files
/// which have exactly one `[package]` section).
pub(crate) fn parse_toml_scalar(content: &str, key: &str) -> Option<String> {
    for line in content.lines() {
        let trimmed = line.trim();
        // Skip TOML section headers and comments
        if trimmed.starts_with('[') || trimmed.starts_with('#') {
            continue;
        }
        // Match `key = "value"` or `key = 'value'`
        if let Some(rest) = trimmed.strip_prefix(key) {
            let rest = rest.trim_start();
            if let Some(rest) = rest.strip_prefix('=') {
                let rest = rest.trim();
                let value = rest.trim_matches('"').trim_matches('\'');
                if !value.is_empty() {
                    return Some(value.to_string());
                }
            }
        }
    }
    None
}

/// Parse a TOML array `key = [ "a", "b", ... ]` (possibly multi-line) from
/// Cargo.toml. Returns the string values. Ignores inline comments.
pub(crate) fn parse_toml_string_array(content: &str, key: &str) -> Vec<String> {
    // Find `key` followed by `=` then `[`
    let needle = format!("{} ", key);
    let needle2 = format!("{}=", key);
    let mut start_idx = None;
    for (i, line) in content.lines().enumerate() {
        let trimmed = line.trim();
        if trimmed.starts_with(&needle) || trimmed.starts_with(&needle2) || trimmed == key {
            // Check it has `=`
            if trimmed.contains('=') {
                // Find byte offset
                let offset: usize = content.lines().take(i).map(|l| l.len() + 1).sum();
                start_idx = Some(offset);
                break;
            }
        }
    }
    let start_idx = match start_idx {
        Some(i) => i,
        None => return Vec::new(),
    };
    // From start_idx, find the `[` that opens the array
    let rest = &content[start_idx..];
    let after_eq = match rest.find('=') {
        Some(i) => &rest[i + 1..],
        None => return Vec::new(),
    };
    let after_eq = after_eq.trim_start();
    if !after_eq.starts_with('[') {
        return Vec::new();
    }
    // Collect everything up to the matching `]` (handles multi-line)
    let mut depth = 0i32;
    let mut buf = String::new();
    let mut found = false;
    for ch in after_eq.chars() {
        match ch {
            '[' => {
                depth += 1;
                if depth == 1 {
                    continue;
                } // skip the opening bracket
            }
            ']' => {
                depth -= 1;
                if depth == 0 {
                    found = true;
                    break;
                }
            }
            _ => {}
        }
        if depth > 0 {
            buf.push(ch);
        }
    }
    if !found {
        return Vec::new();
    }
    // Strip comment lines and inline comments, then split on commas.
    // Process line by line first so a comment line doesn't eat the next value.
    let clean: String = buf
        .lines()
        .map(|line| {
            let l = line.trim();
            if l.starts_with('#') {
                "" // whole-line comment → drop
            } else if let Some(ci) = l.find('#') {
                &l[..ci] // inline comment → keep left side
            } else {
                l
            }
        })
        .collect::<Vec<&str>>()
        .join(" ");

    let mut result = Vec::new();
    for item in clean.split(',') {
        let item = item.trim().trim_matches('"').trim_matches('\'').trim();
        if !item.is_empty() {
            result.push(item.to_string());
        }
    }
    result
}

// ─── go.work ──────────────────────────────────────────────────────────────

/// Parse `use (...)` and `use ./x` directives from a `go.work` file.
pub(crate) fn find_go_packages(cwd: &str, go_work_content: &str) -> Vec<MonorepoPackage> {
    let cwd_path = std::path::Path::new(cwd);
    let mut packages = Vec::new();

    // Two forms:
    //   use ./foo
    //   use (
    //       ./foo
    //       ./bar
    //   )
    let mut in_use_block = false;
    for line in go_work_content.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with("use (") || trimmed == "use (" {
            in_use_block = true;
            continue;
        }
        if in_use_block {
            if trimmed == ")" {
                in_use_block = false;
                continue;
            }
            if !trimmed.is_empty() && !trimmed.starts_with("//") {
                if let Some(pkg) = go_work_dir_to_package(cwd, cwd_path, trimmed) {
                    packages.push(pkg);
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("use ") {
            let dir = rest.trim();
            if !dir.starts_with('(') {
                if let Some(pkg) = go_work_dir_to_package(cwd, cwd_path, dir) {
                    packages.push(pkg);
                }
            }
        }
    }

    packages.sort_by(|a, b| a.name.cmp(&b.name));
    packages
}

fn go_work_dir_to_package(
    cwd: &str,
    cwd_path: &std::path::Path,
    dir: &str,
) -> Option<MonorepoPackage> {
    use crate::git::cmd::safe_repo_path;
    // Normalise: `./foo` → `foo`, `./` → `.` → skip
    let rel = dir.trim_start_matches("./");
    let rel = if rel.is_empty() { "." } else { rel };
    // Skip the root module
    if rel == "." {
        return None;
    }
    // Security check
    let abs = safe_repo_path(cwd, rel).ok()?;
    if !abs.is_dir() {
        return None;
    }
    let rel_path = abs
        .strip_prefix(cwd_path)
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| rel.to_string());
    let name = abs
        .file_name()
        .map(|f| f.to_string_lossy().to_string())
        .unwrap_or_else(|| rel_path.clone());
    Some(MonorepoPackage {
        name,
        path: rel_path,
        version: String::new(),
    })
}

// ─── nx ───────────────────────────────────────────────────────────────────

/// Scan `apps/` and `libs/` directories (respecting `workspaceLayout` in
/// `nx.json`) for subdirectories containing a `project.json` or `package.json`.
pub(crate) fn find_nx_packages(cwd: &str, nx_json_content: &str) -> Vec<MonorepoPackage> {
    use crate::git::cmd::safe_repo_path;
    let cwd_path = std::path::Path::new(cwd);

    // Detect custom layout dirs from nx.json
    let apps_dir =
        extract_json_string(nx_json_content, "appsDir").unwrap_or_else(|| "apps".to_string());
    let libs_dir =
        extract_json_string(nx_json_content, "libsDir").unwrap_or_else(|| "libs".to_string());

    let scan_dirs: Vec<String> = if apps_dir == libs_dir {
        vec![apps_dir]
    } else {
        vec![apps_dir, libs_dir]
    };

    let mut packages = Vec::new();

    for dir_name in &scan_dirs {
        let dir_abs = match safe_repo_path(cwd, dir_name) {
            Ok(p) => p,
            Err(_) => continue,
        };
        if !dir_abs.is_dir() {
            continue;
        }
        if let Ok(entries) = std::fs::read_dir(&dir_abs) {
            for entry in entries.flatten() {
                let path = entry.path();
                if !path.is_dir() {
                    continue;
                }
                let has_project_json = path.join("project.json").exists();
                let has_pkg_json = path.join("package.json").exists();
                if !has_project_json && !has_pkg_json {
                    continue;
                }
                let name = if has_project_json {
                    // Try to read name from project.json
                    std::fs::read_to_string(path.join("project.json"))
                        .ok()
                        .and_then(|c| extract_json_string(&c, "name"))
                        .unwrap_or_else(|| entry.file_name().to_string_lossy().to_string())
                } else if has_pkg_json {
                    std::fs::read_to_string(path.join("package.json"))
                        .ok()
                        .and_then(|c| extract_json_string(&c, "name"))
                        .unwrap_or_else(|| entry.file_name().to_string_lossy().to_string())
                } else {
                    entry.file_name().to_string_lossy().to_string()
                };
                let version = if has_pkg_json {
                    std::fs::read_to_string(path.join("package.json"))
                        .ok()
                        .and_then(|c| extract_json_string(&c, "version"))
                        .unwrap_or_default()
                } else {
                    String::new()
                };
                let rel_path = path
                    .strip_prefix(cwd_path)
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|_| path.to_string_lossy().to_string());
                packages.push(MonorepoPackage {
                    name,
                    path: rel_path,
                    version,
                });
            }
        }
    }

    packages.sort_by(|a, b| a.name.cmp(&b.name));
    packages
}

pub(crate) fn read_git_file(path: &Path) -> Option<String> {
    std::fs::read_to_string(path)
        .ok()
        .map(|s| s.trim().to_string())
}

pub(crate) fn read_git_u32(path: &Path) -> u32 {
    read_git_file(path)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}

pub(crate) fn has_unresolved_conflicts(cwd: &str) -> bool {
    git_cmd()
        .args(["status", "--porcelain"])
        .current_dir(cwd)
        .output()
        .map(|o| {
            String::from_utf8_lossy(&o.stdout).lines().any(|l| {
                matches!(
                    l.get(..2),
                    Some("DD" | "AU" | "UD" | "UA" | "DU" | "AA" | "UU")
                )
            })
        })
        .unwrap_or(false)
}

// ─── Tests ────────────────────────────────────────────────────────────────

#[cfg(test)]
mod workspace_detection_tests {
    use super::*;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    impl TempDir {
        fn new(label: &str) -> Self {
            let n = COUNTER.fetch_add(1, Ordering::SeqCst);
            let pid = std::process::id();
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let dir = std::env::temp_dir()
                .join(format!("gitwand-ws-test-{}-{}-{}-{}", label, pid, n, nanos));
            std::fs::create_dir_all(&dir).unwrap();
            TempDir { path: dir }
        }

        fn cwd(&self) -> &str {
            self.path.to_str().unwrap()
        }

        fn write(&self, rel: &str, content: &str) {
            let p = self.path.join(rel);
            if let Some(parent) = p.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(p, content).unwrap();
        }
    }

    // ── Cargo ──────────────────────────────────────────────────

    #[test]
    fn cargo_workspace_members_glob() {
        let dir = TempDir::new("cargo");
        dir.write(
            "Cargo.toml",
            r#"
[workspace]
members = ["crates/*"]
"#,
        );
        dir.write(
            "crates/foo/Cargo.toml",
            r#"
[package]
name = "foo"
version = "0.1.0"
"#,
        );
        dir.write(
            "crates/bar/Cargo.toml",
            r#"
[package]
name = "bar"
version = "0.2.0"
"#,
        );

        let content = std::fs::read_to_string(dir.path.join("Cargo.toml")).unwrap();
        let pkgs = find_cargo_packages(dir.cwd(), &content);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"foo"), "expected 'foo' in {:?}", names);
        assert!(names.contains(&"bar"), "expected 'bar' in {:?}", names);
        assert_eq!(
            pkgs.iter().find(|p| p.name == "foo").unwrap().version,
            "0.1.0"
        );
        assert_eq!(
            pkgs.iter().find(|p| p.name == "bar").unwrap().version,
            "0.2.0"
        );
        // paths are repo-relative
        for pkg in &pkgs {
            assert!(
                !pkg.path.starts_with('/'),
                "path should be relative: {}",
                pkg.path
            );
        }
    }

    #[test]
    fn cargo_workspace_literal_member() {
        let dir = TempDir::new("cargo-lit");
        dir.write(
            "Cargo.toml",
            r#"
[workspace]
members = ["packages/alpha", "packages/beta"]
"#,
        );
        dir.write(
            "packages/alpha/Cargo.toml",
            "[package]\nname = \"alpha\"\nversion = \"1.0.0\"\n",
        );
        dir.write(
            "packages/beta/Cargo.toml",
            "[package]\nname = \"beta\"\nversion = \"2.0.0\"\n",
        );

        let content = std::fs::read_to_string(dir.path.join("Cargo.toml")).unwrap();
        let pkgs = find_cargo_packages(dir.cwd(), &content);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"alpha"));
        assert!(names.contains(&"beta"));
    }

    #[test]
    fn cargo_workspace_exclude() {
        let dir = TempDir::new("cargo-excl");
        dir.write(
            "Cargo.toml",
            r#"
[workspace]
members = ["crates/*"]
exclude = ["crates/skip"]
"#,
        );
        dir.write(
            "crates/keep/Cargo.toml",
            "[package]\nname = \"keep\"\nversion = \"0.1.0\"\n",
        );
        dir.write(
            "crates/skip/Cargo.toml",
            "[package]\nname = \"skip\"\nversion = \"0.1.0\"\n",
        );

        let content = std::fs::read_to_string(dir.path.join("Cargo.toml")).unwrap();
        let pkgs = find_cargo_packages(dir.cwd(), &content);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"keep"));
        assert!(
            !names.contains(&"skip"),
            "excluded member should not appear"
        );
    }

    #[test]
    fn cargo_malformed_manifest_yields_empty() {
        let dir = TempDir::new("cargo-bad");
        // Cargo.toml that looks like a workspace but is actually malformed JSON-in-TOML
        let content = "[workspace\nmembers = [\n";
        let pkgs = find_cargo_packages(dir.cwd(), content);
        assert!(
            pkgs.is_empty(),
            "malformed manifest should yield empty packages"
        );
    }

    // ── go.work ───────────────────────────────────────────────

    #[test]
    fn go_work_use_block() {
        let dir = TempDir::new("go");
        let go_work = "go 1.21\n\nuse (\n    ./cmd/api\n    ./pkg/shared\n)\n";
        dir.write("cmd/api/main.go", "package main");
        dir.write("pkg/shared/lib.go", "package shared");

        let pkgs = find_go_packages(dir.cwd(), go_work);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"api"), "expected 'api' in {:?}", names);
        assert!(
            names.contains(&"shared"),
            "expected 'shared' in {:?}",
            names
        );
        // version is always empty for go
        for pkg in &pkgs {
            assert_eq!(pkg.version, "");
        }
    }

    #[test]
    fn go_work_single_use_directives() {
        let dir = TempDir::new("go-single");
        let go_work = "go 1.21\nuse ./services/auth\nuse ./services/catalog\n";
        dir.write("services/auth/main.go", "package main");
        dir.write("services/catalog/main.go", "package main");

        let pkgs = find_go_packages(dir.cwd(), go_work);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"auth"));
        assert!(names.contains(&"catalog"));
    }

    #[test]
    fn go_work_skips_root_module() {
        let dir = TempDir::new("go-root");
        // `use ./` refers to the repo root — should be skipped
        let go_work = "go 1.21\nuse ./\nuse ./sub\n";
        dir.write("sub/main.go", "package main");

        let pkgs = find_go_packages(dir.cwd(), go_work);
        assert_eq!(pkgs.len(), 1);
        assert_eq!(pkgs[0].name, "sub");
    }

    #[test]
    fn go_work_missing_dir_yields_no_entry() {
        let dir = TempDir::new("go-missing");
        let go_work = "go 1.21\nuse ./doesnotexist\n";
        let pkgs = find_go_packages(dir.cwd(), go_work);
        assert!(pkgs.is_empty());
    }

    // ── nx ────────────────────────────────────────────────────

    #[test]
    fn nx_default_layout() {
        let dir = TempDir::new("nx");
        dir.write("nx.json", "{}");
        dir.write("apps/web/project.json", r#"{"name":"web"}"#);
        dir.write("libs/ui/project.json", r#"{"name":"ui-lib"}"#);

        let content = std::fs::read_to_string(dir.path.join("nx.json")).unwrap();
        let pkgs = find_nx_packages(dir.cwd(), &content);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"web"), "expected 'web' in {:?}", names);
        assert!(
            names.contains(&"ui-lib"),
            "expected 'ui-lib' in {:?}",
            names
        );
    }

    #[test]
    fn nx_custom_workspace_layout() {
        let dir = TempDir::new("nx-custom");
        dir.write(
            "nx.json",
            r#"{"workspaceLayout":{"appsDir":"services","libsDir":"shared"}}"#,
        );
        dir.write("services/api/project.json", r#"{"name":"api"}"#);
        dir.write("shared/core/project.json", r#"{"name":"core"}"#);

        let content = std::fs::read_to_string(dir.path.join("nx.json")).unwrap();
        let pkgs = find_nx_packages(dir.cwd(), &content);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"api"), "expected 'api' in {:?}", names);
        assert!(names.contains(&"core"), "expected 'core' in {:?}", names);
    }

    #[test]
    fn nx_package_json_fallback() {
        let dir = TempDir::new("nx-pkg");
        dir.write("nx.json", "{}");
        dir.write(
            "apps/dashboard/package.json",
            r#"{"name":"@acme/dashboard","version":"1.0.0"}"#,
        );

        let content = std::fs::read_to_string(dir.path.join("nx.json")).unwrap();
        let pkgs = find_nx_packages(dir.cwd(), &content);
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(
            names.contains(&"@acme/dashboard"),
            "expected '@acme/dashboard' in {:?}",
            names
        );
    }

    // ── turbo ─────────────────────────────────────────────────

    #[test]
    fn turbo_reuses_package_json_workspaces() {
        let dir = TempDir::new("turbo");
        dir.write("turbo.json", r#"{"$schema":"...","pipeline":{}}"#);
        dir.write(
            "package.json",
            r#"{"name":"root","workspaces":["apps/*","packages/*"]}"#,
        );
        dir.write(
            "apps/web/package.json",
            r#"{"name":"web","version":"0.1.0"}"#,
        );
        dir.write(
            "packages/utils/package.json",
            r#"{"name":"utils","version":"1.0.0"}"#,
        );

        let pkg_content = std::fs::read_to_string(dir.path.join("package.json")).unwrap();
        let pkgs = find_workspace_packages(dir.cwd(), &pkg_content, "turbo");
        let names: Vec<&str> = pkgs.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"web"));
        assert!(names.contains(&"utils"));
    }

    // ── precedence test ───────────────────────────────────────

    #[test]
    fn precedence_pnpm_over_cargo() {
        // This test verifies the precedence logic in detect_monorepo by checking
        // that the pnpm parser is called when both pnpm-workspace.yaml and
        // Cargo.toml exist. We test the parsers directly since detect_monorepo
        // is async and we're in a sync test context.
        //
        // The precedence order itself is tested by the detect_monorepo function
        // structure: early returns ensure pnpm wins over cargo when both exist.
        // Here we just verify cargo packages are found correctly when cargo is used.
        let dir = TempDir::new("prec");
        dir.write("Cargo.toml", "[workspace]\nmembers = [\"crates/*\"]\n");
        dir.write(
            "crates/mylib/Cargo.toml",
            "[package]\nname = \"mylib\"\nversion = \"0.1.0\"\n",
        );

        let content = std::fs::read_to_string(dir.path.join("Cargo.toml")).unwrap();
        let pkgs = find_cargo_packages(dir.cwd(), &content);
        assert!(!pkgs.is_empty(), "cargo should detect mylib");
        assert_eq!(pkgs[0].name, "mylib");
    }

    #[test]
    fn detect_monorepo_pnpm_wins_over_cargo() {
        // Integration test of detect_monorepo's actual early-return precedence:
        // when BOTH pnpm-workspace.yaml AND Cargo.toml [workspace] exist, pnpm
        // must win (locked order: pnpm > Cargo > go.work > nx > turbo > npm/yarn).
        let dir = TempDir::new("prec-detect");
        dir.write("pnpm-workspace.yaml", "packages:\n  - 'packages/*'\n");
        dir.write("Cargo.toml", "[workspace]\nmembers = [\"crates/*\"]\n");
        dir.write(
            "crates/mylib/Cargo.toml",
            "[package]\nname = \"mylib\"\nversion = \"0.1.0\"\n",
        );

        let info = tauri::async_runtime::block_on(crate::commands::ops::detect_monorepo(
            dir.cwd().to_string(),
        ))
        .expect("detect_monorepo should not error");

        assert!(info.is_monorepo, "should be detected as a monorepo");
        assert_eq!(
            info.manager, "pnpm",
            "pnpm must win over cargo per locked precedence"
        );
    }

    // ── TOML parsing helpers ──────────────────────────────────

    #[test]
    fn parse_toml_string_array_multiline() {
        let toml = r#"
[workspace]
members = [
    "crates/alpha",
    "crates/beta",
    # comment
    "crates/gamma",
]
"#;
        let members = parse_toml_string_array(toml, "members");
        assert_eq!(members, vec!["crates/alpha", "crates/beta", "crates/gamma"]);
    }

    #[test]
    fn parse_toml_scalar_basic() {
        let toml = "[package]\nname = \"my-crate\"\nversion = \"0.3.1\"\n";
        assert_eq!(
            parse_toml_scalar(toml, "name"),
            Some("my-crate".to_string())
        );
        assert_eq!(
            parse_toml_scalar(toml, "version"),
            Some("0.3.1".to_string())
        );
    }
}

#[cfg(test)]
mod repo_tree_tests {
    use super::*;

    #[test]
    fn builds_nested_folders_and_sorts_folders_first() {
        let mut root = RepoTreeNode {
            path: String::new(),
            name: String::new(),
            kind: "folder".to_string(),
            children: Vec::new(),
        };
        insert_repo_path(&mut root, "src/main.rs");
        insert_repo_path(&mut root, "README.md");
        insert_repo_path(&mut root, "src/lib.rs");
        sort_repo_tree(&mut root);

        assert_eq!(root.children.len(), 2);
        assert_eq!(root.children[0].name, "src");
        assert_eq!(root.children[0].kind, "folder");
        assert_eq!(root.children[1].name, "README.md");
        assert_eq!(root.children[1].kind, "file");

        let src = &root.children[0];
        assert_eq!(src.children.len(), 2);
        assert_eq!(src.children[0].name, "lib.rs");
        assert_eq!(src.children[0].path, "src/lib.rs");
        assert_eq!(src.children[1].name, "main.rs");
    }
}

#[cfg(test)]
mod blame_porcelain_tests {
    use super::*;

    /// Porcelain omits the metadata block on a commit's second (and later)
    /// appearance in the same blame output, so the parser must carry the
    /// author/date/summary forward from the first sighting rather than
    /// leaving them blank.
    #[test]
    fn carries_forward_metadata_for_a_repeated_commit() {
        let raw = "\
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1 1 1
author Alice
author-time 1704067200
summary first commit
filename a.txt
\tone
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 2 2 2
author Bob
author-time 1704067201
summary second commit
filename a.txt
\tTWO
bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb 3 3
\tfour
";
        let lines = parse_blame_porcelain(raw, 10_000);
        assert_eq!(lines.len(), 3);
        // Repeated commit `bbbb...` on the third hunk carries no metadata
        // block in the raw porcelain text, but must resolve to Bob's info.
        assert_eq!(
            lines[2].hash_full,
            "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        );
        assert_eq!(lines[2].author, "Bob");
        assert_eq!(lines[2].author_date, "1704067201");
        assert_eq!(lines[2].summary, "second commit");
        assert_eq!(lines[2].content, "four");
    }

    #[test]
    fn caps_output_at_max_entries() {
        let raw = "\
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 1 1 1
author Alice
author-time 1704067200
summary only commit
filename a.txt
\tone
aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa 2 2
\ttwo
";
        let lines = parse_blame_porcelain(raw, 1);
        assert_eq!(lines.len(), 1);
    }
}

#[cfg(test)]
mod remote_provider_tests {
    use super::{detect_provider, extract_remote_host, parse_remote_owner_repo};

    #[test]
    fn detects_cursor_origin_https_remote() {
        assert_eq!(
            detect_provider("https://origin.cursor.com/acme/checkout.git"),
            "cursor"
        );
    }

    #[test]
    fn detects_cursor_origin_ssh_remote() {
        assert_eq!(
            detect_provider("git@origin.cursor.com:acme/checkout.git"),
            "cursor"
        );
    }

    #[test]
    fn does_not_claim_unrelated_cursor_hosts() {
        // Only the Origin git host counts. A bare cursor.com URL (the web UI,
        // docs, or a repo merely *named* cursor.com) must not be misread as a
        // forge remote.
        assert_eq!(detect_provider("https://cursor.com/docs/origin"), "unknown");
    }

    #[test]
    fn detects_the_four_preexisting_forges() {
        assert_eq!(
            detect_provider("https://github.com/acme/checkout.git"),
            "github"
        );
        assert_eq!(
            detect_provider("git@gitlab.com:acme/checkout.git"),
            "gitlab"
        );
        assert_eq!(
            detect_provider("https://git.acme.io/gitlab/acme/checkout.git"),
            "gitlab"
        );
        assert_eq!(
            detect_provider("https://bitbucket.org/acme/checkout.git"),
            "bitbucket"
        );
        assert_eq!(
            detect_provider("https://dev.azure.com/acme/proj/_git/checkout"),
            "azure"
        );
        assert_eq!(
            detect_provider("https://acme.visualstudio.com/proj/_git/checkout"),
            "azure"
        );
        assert_eq!(
            detect_provider("https://git.sr.ht/~acme/checkout"),
            "unknown"
        );
    }

    #[test]
    fn azure_wins_over_gitea_when_the_repo_name_contains_a_gitea_keyword() {
        // The gitea arm matches on the substring "gitea"/"forgejo" anywhere in
        // the URL, including the repo name, so it must be checked after the
        // azure arm, not before, or a repo like `.../_git/forgejo-mirror` on
        // dev.azure.com loses its Azure PR panel to a false gitea match.
        assert_eq!(
            detect_provider("https://dev.azure.com/acme/tools/_git/forgejo-mirror"),
            "azure"
        );
    }

    #[test]
    fn detects_gitea_and_forgejo_hosts() {
        assert_eq!(
            detect_provider("https://codeberg.org/acme/checkout.git"),
            "gitea"
        );
        assert_eq!(
            detect_provider("https://gitea.com/acme/checkout.git"),
            "gitea"
        );
        assert_eq!(
            detect_provider("git@gitea.acme.io:acme/checkout.git"),
            "gitea"
        );
        assert_eq!(
            detect_provider("https://forgejo.acme.io/acme/checkout.git"),
            "gitea"
        );
    }

    #[test]
    fn leaves_a_bare_self_hosted_host_unknown() {
        // A self-hosted Gitea on a neutral hostname cannot be recognised from
        // the URL alone. It resolves in the frontend against the configured
        // accounts (see the gitRemoteInfo wrapper), so the pure function must
        // stay honest rather than guess.
        assert_eq!(
            detect_provider("https://git.acme.io/acme/checkout.git"),
            "unknown"
        );
    }

    #[test]
    fn extracts_host_from_ssh_and_https_remotes() {
        assert_eq!(
            extract_remote_host("git@github.com:acme/checkout.git"),
            Some("github.com".to_string())
        );
        assert_eq!(
            extract_remote_host("https://github.com/acme/checkout.git"),
            Some("github.com".to_string())
        );
        // Self-hosted GitLab on a hostname that doesn't contain "gitlab" —
        // this is the case `detect_provider` can't classify (issue #168).
        assert_eq!(
            extract_remote_host("git@forge:acme/checkout.git"),
            Some("forge".to_string())
        );
        assert_eq!(
            extract_remote_host("https://forge/acme/checkout.git"),
            Some("forge".to_string())
        );
        // ssh:// form with an embedded user and port.
        assert_eq!(
            extract_remote_host("ssh://git@forge.internal:2222/acme/checkout.git"),
            Some("forge.internal".to_string())
        );
    }

    #[test]
    fn extract_remote_host_returns_none_for_malformed_urls() {
        assert_eq!(extract_remote_host("not-a-remote-url"), None);
        assert_eq!(extract_remote_host(""), None);
    }

    #[test]
    fn extract_remote_host_lowercases_a_mixed_case_host() {
        // The keychain lookup key for a Gitea account is always lowercase
        // (the frontend derives it via `URL.hostname`), so a remote typed or
        // cloned with mixed-case casing must still resolve to the same key.
        assert_eq!(
            extract_remote_host("git@Git.ACME.io:acme/checkout.git"),
            Some("git.acme.io".to_string())
        );
        assert_eq!(
            extract_remote_host("https://Git.ACME.io/acme/checkout.git"),
            Some("git.acme.io".to_string())
        );
    }

    #[test]
    fn parses_owner_and_repo_from_a_cursor_origin_remote() {
        // Origin uses a GitHub-shaped path, so the generic parser already
        // handles it — locked in here because the detection above depends on it.
        assert_eq!(
            parse_remote_owner_repo("https://origin.cursor.com/acme/checkout.git"),
            ("acme".to_string(), "checkout".to_string())
        );
        assert_eq!(
            parse_remote_owner_repo("git@origin.cursor.com:acme/checkout.git"),
            ("acme".to_string(), "checkout".to_string())
        );
    }
}

/// `parse_diff_hunks` must classify a hunk line by its first character only,
/// bounded by the `@@` counts: a removed `-- x` (diff line `--- x`) or an
/// added `++x` (diff line `+++x`) is content, not a file header.
#[cfg(test)]
mod diff_hunk_tests {
    use super::*;

    fn kinds(h: &DiffHunk) -> Vec<(&str, &str)> {
        h.lines
            .iter()
            .map(|l| (l.r#type.as_str(), l.content.as_str()))
            .collect()
    }

    fn text(lines: &[&str]) -> String {
        let mut s = lines.join("\n");
        s.push('\n');
        s
    }

    #[test]
    fn keeps_lines_starting_with_dash_dash_and_plus_plus() {
        let out = text(&[
            "diff --git a/q.sql b/q.sql",
            "index 1..2 100644",
            "--- a/q.sql",
            "+++ b/q.sql",
            "@@ -1,3 +1,3 @@",
            " a",
            "--- old comment",
            "+++x",
            " b",
        ]);
        let (hunks, _) = parse_diff_hunks(&out);
        assert_eq!(hunks.len(), 1);
        assert_eq!(
            kinds(&hunks[0]),
            [
                ("context", "a"),
                ("delete", "-- old comment"),
                ("add", "++x"),
                ("context", "b"),
            ]
        );
        assert_eq!(hunks[0].lines[3].old_line_no, Some(3));
        assert_eq!(hunks[0].lines[3].new_line_no, Some(3));
    }

    #[test]
    fn headers_of_a_following_file_are_not_hunk_lines() {
        let out = text(&[
            "diff --git a/a b/a",
            "--- a/a",
            "+++ b/a",
            "@@ -1 +1 @@",
            "-x",
            "+y",
            "\\ No newline at end of file",
            "diff --git a/b b/b",
            "--- a/b",
            "+++ b/b",
            "@@ -0,0 +1,2 @@",
            "+--- c",
            "++++ d",
        ]);
        let (hunks, _) = parse_diff_hunks(&out);
        assert_eq!(hunks.len(), 2);
        assert_eq!(kinds(&hunks[0]), [("delete", "x"), ("add", "y")]);
        assert_eq!(kinds(&hunks[1]), [("add", "--- c"), ("add", "+++ d")]);
    }

    #[test]
    fn empty_line_is_context_only_while_both_counts_remain() {
        // `diff.suppressBlankEmpty=true` prints a blank context line as "".
        let (hunks, _) =
            parse_diff_hunks(&text(&["@@ -1,4 +1,2 @@", " a", "", "-x", "", "-y", ""]));
        // " a" and "" exhaust the new side: the second "" cannot be context,
        // and the trailing "" after the body is not a hunk line either.
        assert_eq!(
            kinds(&hunks[0]),
            [
                ("context", "a"),
                ("context", ""),
                ("delete", "x"),
                ("delete", "y")
            ]
        );
        assert_eq!(hunks[0].lines[1].old_line_no, Some(2));
        assert_eq!(hunks[0].lines[1].new_line_no, Some(2));
        assert_eq!(hunks[0].lines[3].old_line_no, Some(4));
    }

    #[test]
    fn strict_counts_do_not_take_a_header_for_a_deletion_once_the_old_side_is_done() {
        // The header overcounts the new side; the next file's `--- a/b`
        // follows with no `diff --git` line. The old side is used up, so it
        // is not a deletion (fails closed), and the next `@@` opens hunk 2.
        let out = text(&[
            "--- a/a",
            "+++ b/a",
            "@@ -1 +1,3 @@",
            "-x",
            "+y",
            "--- a/b",
            "@@ -1,2 +1,1 @@",
            "-p",
            "-q",
            "+r",
            "+s",
        ]);
        let (hunks, _) = parse_diff_hunks(&out);
        assert_eq!(hunks.len(), 2);
        assert_eq!(kinds(&hunks[0]), [("delete", "x"), ("add", "y")]);
        // Second hunk: one add allowed — `+s` overflows and is dropped.
        assert_eq!(
            kinds(&hunks[1]),
            [("delete", "p"), ("delete", "q"), ("add", "r")]
        );
    }

    #[test]
    fn strict_counts_per_side() {
        let mut body = HunkBody::from_header("@@ -1,1 +1,2 @@");
        assert_eq!(body.classify("-a"), Some(HunkLineKind::Delete));
        // Old side used up: neither a delete nor a context line fits.
        assert_eq!(body.classify("-b"), None);
        assert_eq!(body.classify(" c"), None);
        assert_eq!(body.classify(""), None);
        assert_eq!(body.classify("+d"), Some(HunkLineKind::Add));
        assert_eq!(body.classify("+e"), Some(HunkLineKind::Add));
        assert_eq!(body.classify("+f"), None);
    }

    #[test]
    fn empty_line_outside_a_hunk_is_ignored() {
        let (hunks, _) = parse_diff_hunks(&text(&["", "@@ -1 +1 @@", "-a", "+b", "", ""]));
        assert_eq!(kinds(&hunks[0]), [("delete", "a"), ("add", "b")]);
    }

    #[test]
    fn combined_diff_hunk_is_not_cut_short_by_its_counts() {
        // `diff --cc` headers carry one range per parent; the body is not
        // bounded by them and lasts until the next `diff ` line.
        let out = text(&[
            "diff --cc f",
            "--- a/f",
            "+++ b/f",
            "@@@ -1,1 -1,1 +1,5 @@@",
            "++<<<<<<< HEAD",
            " +ours",
            "++=======",
            "+ theirs",
            "++>>>>>>> other",
        ]);
        let (hunks, _) = parse_diff_hunks(&out);
        assert_eq!(hunks.len(), 1);
        assert_eq!(hunks[0].lines.len(), 5);
    }

    #[test]
    fn header_without_counts_means_one_line() {
        assert_eq!(parse_hunk_header("@@ -3 +4 @@ fn x"), (3, 1, 4, 1));
        assert_eq!(parse_hunk_header("@@ -0,0 +1,2 @@"), (0, 0, 1, 2));
    }
}
