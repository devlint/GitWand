//! Bitbucket Cloud REST v2 Tauri commands — §3.x Forge integrations.
//!
//! Uses `curl` as the HTTP transport (available on macOS, Linux, Windows 10+)
//! with credentials stored in the OS keychain via `credentials.rs`.
//!
//! **Auth**: Bitbucket App Passwords (username + app password) stored as:
//!   service = `"gitwand:bitbucket"`
//!   account = `"<workspace>:<username>"` (URL-safe)
//!   value   = `"<app_password>"`
//!
//! **Project resolution**: workspace + slug are parsed from `git remote get-url
//! origin` at command time. No caching — consistent with `gh.rs` / `gitlab.rs`.
//!
//! **API base**: `https://api.bitbucket.org/2.0/repositories/{workspace}/{slug}`
//!
//! **Pagination**: Bitbucket uses page-based pagination with `?page=N&pagelen=M`
//! and a `size` field in the response envelope.
//!
//! **Security note**: credentials are injected via `curl --config -` (stdin),
//! keeping the `Authorization: Basic` header off the process argv.

use super::curl_util::{auth_header_config, curl_with_status};
use crate::git::hidden_cmd;
use crate::repo_registry::RepoDir;
use crate::types::*;
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use rayon::prelude::*;
use std::collections::HashMap;

// ─── Credential helpers ────────────────────────────────────────────────────────

const BB_SERVICE: &str = "gitwand:bitbucket";

/// Read Bitbucket credentials from the OS keychain.
///
/// Returns `(username, app_password)`. Propagates a user-friendly error if
/// not configured so the caller can surface "Set up in Settings > Accounts."
fn get_bb_creds(cwd: &str) -> Result<(String, String), String> {
    let (workspace, _) = parse_workspace_slug(cwd)?;
    // Try workspace-scoped entry first; fall back to generic workspace key.
    let account_key = workspace.clone();
    let entry =
        keyring::Entry::new(BB_SERVICE, &account_key).map_err(|e| format!("keyring: {}", e))?;
    let stored = entry.get_password().map_err(|_| {
        format!(
            "No Bitbucket credentials found for workspace '{workspace}'. \
             Please configure your App Password in Settings > Accounts.",
        )
    })?;
    // Value format: "username:app_password"
    let mut parts = stored.splitn(2, ':');
    let username = parts.next().unwrap_or("").to_string();
    let app_password = parts.next().unwrap_or("").to_string();
    if username.is_empty() || app_password.is_empty() {
        return Err(format!(
            "Malformed Bitbucket credential for workspace '{workspace}'. \
             Please re-enter your App Password in Settings > Accounts."
        ));
    }
    Ok((username, app_password))
}

/// Build curl `--config -` file contents for Bitbucket Basic auth.
fn basic_auth_config(username: &str, app_password: &str) -> String {
    let encoded = B64.encode(format!("{}:{}", username, app_password));
    auth_header_config("Basic", &encoded)
}

// ─── Project resolution ────────────────────────────────────────────────────────

/// Parse (workspace, slug) from `git remote get-url origin` in `cwd`.
///
/// Handles both HTTPS and SSH remote URL formats:
/// - `https://bitbucket.org/workspace/repo.git`
/// - `git@bitbucket.org:workspace/repo.git`
fn parse_workspace_slug(cwd: &str) -> Result<(String, String), String> {
    let output = hidden_cmd("git")
        .args(["remote", "get-url", "origin"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("git remote get-url: {}", e))?;
    if !output.status.success() {
        return Err("No 'origin' remote found in this repo.".to_string());
    }
    let url = String::from_utf8_lossy(&output.stdout).trim().to_string();

    let path = if url.starts_with("git@") {
        // git@bitbucket.org:workspace/repo.git  →  workspace/repo
        url.split_once(':')
            .map(|x| x.1)
            .unwrap_or("")
            .trim_end_matches(".git")
            .to_string()
    } else {
        // https://bitbucket.org/workspace/repo.git  →  workspace/repo
        url.trim_end_matches('/')
            .trim_end_matches(".git")
            .split_once("bitbucket.org/")
            .map(|x| x.1)
            .unwrap_or("")
            .to_string()
    };

    let mut parts = path.splitn(2, '/');
    let workspace = parts.next().unwrap_or("").to_string();
    let slug = parts.next().unwrap_or("").to_string();

    if workspace.is_empty() || slug.is_empty() {
        // The address is not repeated: it may hold a password or a token.
        return Err("The address of 'origin' is not a Bitbucket repository.".to_string());
    }
    Ok((workspace, slug))
}

/// Build the base API path for a repository.
fn repo_api(workspace: &str, slug: &str) -> String {
    format!(
        "https://api.bitbucket.org/2.0/repositories/{}/{}",
        workspace, slug
    )
}

// ─── HTTP helper ───────────────────────────────────────────────────────────────

/// Transport layer: delegate to `curl_with_status` with no forge-specific
/// extra headers (Bitbucket needs none beyond `Accept` and auth).
fn bb_curl_raw(
    method: &str,
    url: &str,
    body_json: Option<&str>,
    auth_config: &str,
    accept: &str,
) -> Result<(i32, String), String> {
    curl_with_status(method, url, Some(auth_config), body_json, &[], accept)
}

/// `bb_curl`'s error for an HTTP ≥ 400 answer. The bare `HTTP <code>` form is
/// kept as is (other callers match on it); a message carries its code in front.
fn bb_http_error(status: i32, msg: &str) -> String {
    if msg.starts_with("HTTP ") {
        format!("Bitbucket API error: {}", msg)
    } else {
        format!("Bitbucket API error: HTTP {}: {}", status, msg)
    }
}

/// True for a `bb_curl` error from a 403 or 404 answer.
fn bb_is_forbidden_or_missing(err: &str) -> bool {
    [
        "Bitbucket API error: HTTP 403",
        "Bitbucket API error: HTTP 404",
    ]
    .iter()
    .any(|p| err.starts_with(p))
}

/// JSON API call: interprets the `(status, body)` from `bb_curl_raw`.
///
/// HTTP ≥ 400 maps to an error (preferring the JSON `message` field).
/// Empty bodies (DELETE / some PUT) return `Null`. Application-level errors
/// surfaced in a 2xx `{"error":{...}}` envelope are also mapped to errors.
fn bb_curl(
    method: &str,
    url: &str,
    body_json: Option<&str>,
    auth_config: &str,
) -> Result<serde_json::Value, String> {
    let (status, body) = bb_curl_raw(method, url, body_json, auth_config, "application/json")?;
    if status >= 400 {
        let msg = serde_json::from_str::<serde_json::Value>(body.trim())
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(|m| m.as_str())
                    .map(String::from)
            })
            .unwrap_or_else(|| format!("HTTP {}", status));
        return Err(bb_http_error(status, &msg));
    }
    if body.trim().is_empty() {
        return Ok(serde_json::Value::Null);
    }
    let json: serde_json::Value = serde_json::from_str(body.trim()).map_err(|e| {
        format!(
            "Failed to parse Bitbucket response: {} — raw: {}",
            e,
            &body[..body.len().min(300)]
        )
    })?;
    // Secondary check: Bitbucket sometimes returns 2xx with an error envelope.
    if let Some(error) = json.get("error") {
        let msg = error
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("unknown Bitbucket API error");
        return Err(format!("Bitbucket API error: {}", msg));
    }
    Ok(json)
}

// ─── JSON field helpers ────────────────────────────────────────────────────────

fn js(v: &serde_json::Value, key: &str) -> String {
    v.get(key)
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string()
}

fn ji(v: &serde_json::Value, key: &str) -> i64 {
    v.get(key)
        .and_then(|x| x.as_i64())
        .or_else(|| {
            v.get(key)
                .and_then(|x| x.as_str())
                .and_then(|s| s.parse().ok())
        })
        .unwrap_or(0)
}

/// Extract a nested string: `obj[outer][inner]`.
fn jnested(v: &serde_json::Value, outer: &str, inner: &str) -> String {
    v.get(outer)
        .and_then(|o| o.get(inner))
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string()
}

/// Extract `obj[outer][inner][leaf]` — for Bitbucket's nested branch objects.
fn jdeep(v: &serde_json::Value, outer: &str, inner: &str, leaf: &str) -> String {
    v.get(outer)
        .and_then(|o| o.get(inner))
        .and_then(|o| o.get(leaf))
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string()
}

/// Extract array of `nickname` from `[{account_id, display_name, nickname, ...}]`.
#[allow(dead_code)]
fn jnicknames(v: &serde_json::Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|u| {
                    u.get("nickname")
                        .or_else(|| u.get("display_name"))
                        .and_then(|n| n.as_str())
                        .map(String::from)
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Extract label names from Bitbucket's `[{name: ...}]` format.
fn jlabels(v: &serde_json::Value, key: &str) -> Vec<String> {
    v.get(key)
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|l| {
                    l.as_str()
                        .map(String::from)
                        .or_else(|| l.get("name").and_then(|n| n.as_str()).map(String::from))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// Map Bitbucket PR state to canonical state.
fn bb_state(state: &str) -> String {
    match state {
        "OPEN" => "open".to_string(),
        "MERGED" => "merged".to_string(),
        "DECLINED" | "SUPERSEDED" => "closed".to_string(),
        s => s.to_lowercase(),
    }
}

// ─── PR mapping ────────────────────────────────────────────────────────────────

/// Map a Bitbucket PR JSON object to a PullRequest.
///
/// Bitbucket PR shape:
/// ```json
/// {
///   "id": 1, "title": "...", "state": "OPEN",
///   "author": {"display_name": "Alice", "nickname": "alice"},
///   "source": {"branch": {"name": "feature/x"}},
///   "destination": {"branch": {"name": "main"}},
///   "created_on": "...", "updated_on": "...",
///   "links": {"html": {"href": "https://bitbucket.org/..."}},
///   "participants": [{role: "REVIEWER", ...}]
/// }
/// ```
fn bb_pr_to_pr(pr: &serde_json::Value) -> PullRequest {
    let state = js(pr, "state");
    // Bitbucket doesn't have a native draft concept — check title prefix.
    let title = js(pr, "title");
    let is_draft = title.starts_with("Draft:");

    let html_url = jnested(pr, "links", "html")
        .split('"')
        .find(|s| s.starts_with("https://"))
        .unwrap_or("")
        .to_string();
    let url = if html_url.is_empty() {
        jdeep(pr, "links", "html", "href")
    } else {
        html_url
    };

    // Reviewers: participants with role "REVIEWER".
    let reviewers: Vec<String> = pr
        .get("participants")
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|p| js(p, "role") == "REVIEWER")
                .filter_map(|p| {
                    p.get("user")
                        .and_then(|u| u.get("nickname"))
                        .and_then(|n| n.as_str())
                        .map(String::from)
                })
                .collect()
        })
        .unwrap_or_default();

    PullRequest {
        number: ji(pr, "id"),
        title,
        state: bb_state(&state),
        author: jnested(pr, "author", "nickname"),
        branch: jdeep(pr, "source", "branch", "name"),
        base: jdeep(pr, "destination", "branch", "name"),
        draft: is_draft,
        created_at: js(pr, "created_on"),
        updated_at: js(pr, "updated_on"),
        url,
        additions: 0, // Not in list response — would need per-PR diffstat call
        deletions: 0,
        labels: jlabels(pr, "labels"),
        assignees: vec![jnested(pr, "author", "nickname")]
            .into_iter()
            .filter(|s| !s.is_empty())
            .collect(),
        review_requested: reviewers,
        review_decision: String::new(),
        merge_state_status: String::new(),
        checks_rollup: String::new(),
        comment_count: ji(pr, "comment_count"),
        // Bitbucket has no forge-side merge-when-checks-pass, so there is no
        // per-PR armed/available to derive (see `bb_auto_merge_support`,
        // wired into `PullRequestDetail::auto_merge_support` below, for the
        // repo-level "why not" the UI shows instead). Not a wiring gap.
        auto_merge: Default::default(),
        cross_repo: false,
    }
}

/// Map a Bitbucket PR detail response to a PullRequestDetail.
fn bb_pr_to_detail(pr: &serde_json::Value) -> PullRequestDetail {
    let state = js(pr, "state");
    let title = js(pr, "title");
    let is_draft = title.starts_with("Draft:");

    let url = jdeep(pr, "links", "html", "href");

    // Reviewers from participants.
    let reviewers: Vec<String> = pr
        .get("participants")
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter(|p| js(p, "role") == "REVIEWER")
                .filter_map(|p| {
                    p.get("user")
                        .and_then(|u| u.get("nickname"))
                        .and_then(|n| n.as_str())
                        .map(String::from)
                })
                .collect()
        })
        .unwrap_or_default();

    // merge_commit is present on merged PRs.
    let merged_at = jnested(pr, "merge_commit", "date").or_else_empty(|| js(pr, "updated_on")); // fallback if unavailable

    PullRequestDetail {
        number: ji(pr, "id"),
        title,
        body: js(pr, "description"),
        state: bb_state(&state),
        author: jnested(pr, "author", "nickname"),
        branch: jdeep(pr, "source", "branch", "name"),
        base: jdeep(pr, "destination", "branch", "name"),
        draft: is_draft,
        created_at: js(pr, "created_on"),
        updated_at: js(pr, "updated_on"),
        merged_at,
        url,
        additions: 0,
        deletions: 0,
        changed_files: 0,
        comments: ji(pr, "comment_count"),
        review_comments: 0,
        labels: jlabels(pr, "labels"),
        reviewers,
        merge_state_status: String::new(),
        mergeable: String::new(),     // Not directly available in v2.10
        checks_status: String::new(), // Bitbucket Pipelines needs a separate call
        // Bitbucket merge permission needs a separate privileges call —
        // unknown ⇒ UI gates on errors only.
        can_merge: None,
        head_sha: jdeep(pr, "source", "commit", "hash"),
        // Same rationale as `bb_pr_to_pr`: no per-PR auto-merge state exists.
        auto_merge: Default::default(),
        auto_merge_support: bb_auto_merge_support(),
    }
}

// Small helper trait to avoid verbose empty-check on merged_at.
trait OrElseEmpty {
    fn or_else_empty(self, f: impl FnOnce() -> String) -> String;
}
impl OrElseEmpty for String {
    fn or_else_empty(self, f: impl FnOnce() -> String) -> String {
        if self.is_empty() {
            f()
        } else {
            self
        }
    }
}

/// Bitbucket's maximum `pagelen` for pull requests.
const BB_PAGE_SIZE: i64 = 50;

/// Which fixed-size server pages cover the window `[offset, offset + limit)`,
/// and how many leading items of the first page to drop.
#[derive(Debug, PartialEq, Eq)]
struct BbPagePlan {
    /// `pagelen` to send on every request of this plan.
    page_size: i64,
    first_page: i64,
    last_page: i64,
    skip: usize,
}

/// Bitbucket skips `(page - 1) * pagelen` items, so the page size must be the
/// same on every request; inflating `pagelen` to reach an offset shifts the
/// window (offset 25, limit 10 used to return items 35..45).
fn bb_page_plan(offset: i64, limit: i64) -> BbPagePlan {
    let off = offset.max(0);
    let limit = limit.max(1);
    // Common case: the window is page-aligned, so ask for exactly `limit`
    // items in one page. Otherwise use the server maximum so the window spans
    // as few pages as possible.
    let page_size = if limit <= BB_PAGE_SIZE && off % limit == 0 {
        limit
    } else {
        BB_PAGE_SIZE
    };
    BbPagePlan {
        page_size,
        first_page: off / page_size + 1,
        last_page: (off + limit - 1) / page_size + 1,
        skip: (off % page_size) as usize,
    }
}

/// Drop `skip` leading items and keep at most `limit`.
fn bb_select_window(
    items: Vec<serde_json::Value>,
    skip: usize,
    limit: i64,
) -> Vec<serde_json::Value> {
    items
        .into_iter()
        .skip(skip)
        .take(limit.max(0) as usize)
        .collect()
}

/// Fetch the pages of `plan` in order with `fetch_page` and concatenate their
/// `values`.
///
/// Only the first page is authoritative: its error propagates. Any later page
/// can only be a continuation, and a page just past the end (the previous one
/// was exactly full) may come back as an error such as a 404 — so an error, or
/// a body without `values`, on a later page ends the loop and returns what was
/// already collected. The loop also stops on a short page, and when a page has
/// no `next` link (Bitbucket only sends `next` when another page exists).
fn bb_collect_pages<F>(
    plan: &BbPagePlan,
    mut fetch_page: F,
) -> Result<Vec<serde_json::Value>, String>
where
    F: FnMut(i64) -> Result<serde_json::Value, String>,
{
    let mut values: Vec<serde_json::Value> = Vec::new();
    for page in plan.first_page..=plan.last_page {
        let is_first = page == plan.first_page;
        let resp = match fetch_page(page) {
            Ok(resp) => resp,
            Err(e) if is_first => return Err(e),
            Err(_) => break,
        };
        let arr = match resp.get("values").and_then(|v| v.as_array()) {
            Some(arr) => arr,
            None if is_first => {
                return Err("Unexpected Bitbucket response shape (missing 'values')".to_string())
            }
            None => break,
        };
        values.extend(arr.iter().cloned());
        let short = (arr.len() as i64) < plan.page_size;
        let has_next = resp
            .get("next")
            .and_then(|v| v.as_str())
            .is_some_and(|n| !n.is_empty());
        if short || !has_next {
            break; // last page reached
        }
    }
    Ok(values)
}

// ─── Tauri Commands ────────────────────────────────────────────────────────────

/// List pull requests via Bitbucket REST API v2.
///
/// `state` accepts "OPEN" (default), "MERGED", "DECLINED", "ALL".
#[tauri::command]
pub(crate) async fn bb_list_prs(
    cwd: RepoDir,
    state: String,
    limit: Option<i64>,
    offset: Option<i64>,
) -> Result<Vec<PullRequest>, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let st = match state.to_uppercase().as_str() {
        "MERGED" => "MERGED",
        "DECLINED" => "DECLINED",
        "ALL" => "ALL",
        _ => "OPEN",
    };

    let per_page = limit.unwrap_or(10).max(1);
    let off = offset.unwrap_or(0).max(0);
    let plan = bb_page_plan(off, per_page);

    // Fixed-size server pages: the server's skip is `(page - 1) * pagelen`, so
    // the page size must stay constant across every request. Fetch only the
    // pages that overlap [off, off + per_page), then window the concatenation.
    let values = bb_collect_pages(&plan, |page| {
        let url = if st == "ALL" {
            format!(
                "{}/pullrequests?state=OPEN&state=MERGED&state=DECLINED&pagelen={}&page={}",
                repo_api(&workspace, &slug),
                plan.page_size,
                page
            )
        } else {
            format!(
                "{}/pullrequests?state={}&pagelen={}&page={}",
                repo_api(&workspace, &slug),
                st,
                plan.page_size,
                page
            )
        };
        bb_curl("GET", &url, None, &auth_config)
    })?;
    let values = bb_select_window(values, plan.skip, per_page);

    let mut prs: Vec<PullRequest> = values.iter().map(bb_pr_to_pr).collect();

    // Colour the sidebar dot from each PR's head-commit build statuses. The list
    // payload carries `source.commit.hash`, so resolve it per PR (no extra PR
    // fetch) and aggregate statuses in parallel (red = failed, yellow = running).
    let sha_by_num: HashMap<i64, String> = values
        .iter()
        .filter_map(|pr| {
            let hash = jdeep(pr, "source", "commit", "hash");
            if hash.is_empty() {
                None
            } else {
                Some((ji(pr, "id"), hash))
            }
        })
        .collect();
    let rollups: HashMap<i64, String> = prs
        .par_iter()
        .filter_map(|pr| {
            let sha = sha_by_num.get(&pr.number)?;
            let rollup = bb_rollup_for_sha(&workspace, &slug, sha, &auth_config);
            if rollup.is_empty() {
                None
            } else {
                Some((pr.number, rollup))
            }
        })
        .collect();
    for pr in &mut prs {
        if let Some(state) = rollups.get(&pr.number) {
            pr.checks_rollup = state.clone();
        }
    }

    Ok(prs)
}

/// Count PRs for a given state.
#[tauri::command]
pub(crate) async fn bb_pr_count(cwd: RepoDir, state: String) -> Result<i64, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let st = match state.to_uppercase().as_str() {
        "MERGED" => "MERGED",
        "DECLINED" => "DECLINED",
        _ => "OPEN",
    };

    let url = format!(
        "{}/pullrequests?state={}&pagelen=1",
        repo_api(&workspace, &slug),
        st
    );

    let resp = bb_curl("GET", &url, None, &auth_config).unwrap_or(serde_json::Value::Null);
    Ok(resp.get("size").and_then(|v| v.as_i64()).unwrap_or(0))
}

/// Get detailed PR info.
#[tauri::command]
pub(crate) async fn bb_get_pr(cwd: RepoDir, pr_id: i64) -> Result<PullRequestDetail, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let url = format!("{}/pullrequests/{}", repo_api(&workspace, &slug), pr_id);
    let resp = bb_curl("GET", &url, None, &auth_config)?;
    let mut detail = bb_pr_to_detail(&resp);
    // Aggregate the head commit's build statuses so the CI tab can colour itself.
    let sha = jdeep(&resp, "source", "commit", "hash");
    detail.checks_status = bb_rollup_for_sha(&workspace, &slug, &sha, &auth_config);
    Ok(detail)
}

/// Get the diff of a PR as a unified diff string.
#[tauri::command]
pub(crate) async fn bb_pr_diff(cwd: RepoDir, pr_id: i64) -> Result<String, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    // Bitbucket /diff endpoint returns plain-text unified diff — not JSON.
    let url = format!(
        "{}/pullrequests/{}/diff",
        repo_api(&workspace, &slug),
        pr_id
    );
    let (status, body) = bb_curl_raw("GET", &url, None, &auth_config, "*/*")?;
    if status >= 400 {
        return Err(format!(
            "Bitbucket diff failed (HTTP {}): {}",
            status,
            body.trim()
        ));
    }
    Ok(body)
}

/// Create a PR via Bitbucket REST API.
///
/// If `source_branch` is empty, the current HEAD branch is resolved via
/// `git rev-parse --abbrev-ref HEAD` (mirrors the `glab mr create` convention).
#[tauri::command]
pub(crate) async fn bb_create_pr(
    cwd: RepoDir,
    title: String,
    body: String,
    source_branch: String,
    target_branch: String,
    reviewers: Option<Vec<String>>,
) -> Result<PullRequest, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    // Resolve source branch from HEAD if not provided.
    let source_branch = if source_branch.is_empty() {
        let out = hidden_cmd("git")
            .args(["rev-parse", "--abbrev-ref", "HEAD"])
            .current_dir(cwd.as_str())
            .output()
            .map_err(|e| format!("git rev-parse: {}", e))?;
        String::from_utf8_lossy(&out.stdout).trim().to_string()
    } else {
        source_branch
    };

    let reviewer_list: Vec<serde_json::Value> = reviewers
        .unwrap_or_default()
        .into_iter()
        .map(|r| serde_json::json!({ "username": r }))
        .collect();

    let payload = serde_json::json!({
        "title": title,
        "description": body,
        "source": { "branch": { "name": source_branch } },
        "destination": { "branch": { "name": target_branch } },
        "reviewers": reviewer_list,
        "close_source_branch": true
    });

    let url = format!("{}/pullrequests", repo_api(&workspace, &slug));
    let resp = bb_curl("POST", &url, Some(&payload.to_string()), &auth_config)?;
    Ok(bb_pr_to_pr(&resp))
}

/// Merge a PR via Bitbucket REST API.
///
/// `method` accepts "merge" (default), "squash", "fast_forward".
#[tauri::command]
pub(crate) async fn bb_merge_pr(cwd: RepoDir, pr_id: i64, method: String) -> Result<(), String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let merge_strategy = match method.as_str() {
        "squash" => "squash",
        "fast_forward" | "rebase" => "fast_forward",
        _ => "merge_commit",
    };

    let payload = serde_json::json!({
        "merge_strategy": merge_strategy,
        "close_source_branch": true
    });

    let url = format!(
        "{}/pullrequests/{}/merge",
        repo_api(&workspace, &slug),
        pr_id
    );
    bb_curl("POST", &url, Some(&payload.to_string()), &auth_config)?;
    Ok(())
}

/// Checkout a PR branch locally using git fetch + switch.
///
/// Bitbucket doesn't have a `bb pr checkout` CLI, so we:
/// 1. Fetch the source branch from origin
/// 2. Switch to it (create tracking branch if needed)
#[tauri::command]
pub(crate) async fn bb_checkout_pr(cwd: RepoDir, pr_id: i64) -> Result<(), String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    // Fetch PR detail to get the source branch name.
    let url = format!("{}/pullrequests/{}", repo_api(&workspace, &slug), pr_id);
    let pr = bb_curl("GET", &url, None, &auth_config)?;
    let branch = jdeep(&pr, "source", "branch", "name");
    if branch.is_empty() {
        return Err(format!(
            "Could not determine source branch for PR #{}",
            pr_id
        ));
    }

    checkout_branch(cwd.as_str(), &branch)
}

/// The git half of `bb_checkout_pr`: fetch the PR's branch, switch to it.
pub(super) fn checkout_branch(cwd: &str, branch: &str) -> Result<(), String> {
    // The name comes from the server.
    crate::stack::meta::validate_branch_name(branch)?;
    // Write guard: fetch + switch mutate refs and the worktree, colliding on
    // `.git/index.lock` with a single-repo view of the same repo. Held across
    // both git ops (the RwLock is non-reentrant — acquire exactly once).
    let _repo = crate::git::repo_lock::write(cwd);

    // Fetch the branch.
    let fetch = hidden_cmd("git")
        .args(["fetch", "origin", &format!("refs/heads/{branch}")])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("git fetch: {}", e))?;
    if !fetch.status.success() {
        return Err(format!(
            "git fetch failed: {}",
            String::from_utf8_lossy(&fetch.stderr)
        ));
    }

    // Switch to the branch (--track to set upstream).
    let switch = hidden_cmd("git")
        .args(["switch", "--track", &format!("origin/{}", branch)])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("git switch: {}", e))?;

    if !switch.status.success() {
        // Already on the branch or local branch exists — try a plain switch.
        let switch2 = hidden_cmd("git")
            .args(["switch", branch])
            .current_dir(cwd)
            .output()
            .map_err(|e| format!("git switch: {}", e))?;
        if !switch2.status.success() {
            return Err(format!(
                "git switch failed: {}",
                String::from_utf8_lossy(&switch2.stderr)
            ));
        }
    }

    Ok(())
}

/// List comments on a PR. Returns raw JSON array for TypeScript parsing.
#[tauri::command]
pub(crate) async fn bb_pr_comments(cwd: RepoDir, pr_id: i64) -> Result<serde_json::Value, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let url = format!(
        "{}/pullrequests/{}/comments?pagelen=100",
        repo_api(&workspace, &slug),
        pr_id
    );
    let resp = bb_curl("GET", &url, None, &auth_config)?;
    Ok(resp
        .get("values")
        .cloned()
        .unwrap_or(serde_json::Value::Array(vec![])))
}

/// Create a comment on a PR.
#[tauri::command]
pub(crate) async fn bb_create_comment(
    cwd: RepoDir,
    pr_id: i64,
    body: String,
) -> Result<serde_json::Value, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let payload = serde_json::json!({ "content": { "raw": body } });
    let url = format!(
        "{}/pullrequests/{}/comments",
        repo_api(&workspace, &slug),
        pr_id
    );
    bb_curl("POST", &url, Some(&payload.to_string()), &auth_config)
}

/// Update a comment on a PR.
#[tauri::command]
pub(crate) async fn bb_update_comment(
    cwd: RepoDir,
    pr_id: i64,
    comment_id: i64,
    body: String,
) -> Result<(), String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let payload = serde_json::json!({ "content": { "raw": body } });
    let url = format!(
        "{}/pullrequests/{}/comments/{}",
        repo_api(&workspace, &slug),
        pr_id,
        comment_id
    );
    bb_curl("PUT", &url, Some(&payload.to_string()), &auth_config)?;
    Ok(())
}

/// Delete a comment on a PR.
#[tauri::command]
pub(crate) async fn bb_delete_comment(
    cwd: RepoDir,
    pr_id: i64,
    comment_id: i64,
) -> Result<(), String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let url = format!(
        "{}/pullrequests/{}/comments/{}",
        repo_api(&workspace, &slug),
        pr_id,
        comment_id
    );
    bb_curl("DELETE", &url, None, &auth_config)?;
    Ok(())
}

/// List PR reviews derived from the participants array.
///
/// Returns each participant who has approved or requested changes, shaped to match
/// the frontend `PrReview` interface. Participants with no recorded action are omitted.
#[tauri::command]
pub(crate) async fn bb_list_reviews(
    cwd: RepoDir,
    pr_id: i64,
) -> Result<Vec<serde_json::Value>, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let url = format!("{}/pullrequests/{}", repo_api(&workspace, &slug), pr_id);
    let resp = bb_curl("GET", &url, None, &auth_config)?;

    let participants = resp
        .get("participants")
        .and_then(|a| a.as_array())
        .cloned()
        .unwrap_or_default();

    let reviews: Vec<serde_json::Value> = participants
        .into_iter()
        .enumerate()
        .filter_map(|(idx, p)| {
            let approved = p.get("approved").and_then(|b| b.as_bool()).unwrap_or(false);
            let state_raw = p
                .get("state")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_lowercase();

            let review_state = if approved || state_raw == "approved" {
                "APPROVED"
            } else if state_raw == "changes_requested" {
                "CHANGES_REQUESTED"
            } else {
                return None; // participant hasn't acted yet
            };

            let user = p.get("user").cloned().unwrap_or(serde_json::Value::Null);
            let login = user
                .get("nickname")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string();
            let avatar_url = user
                .get("links")
                .and_then(|l| l.get("avatar"))
                .and_then(|a| a.get("href"))
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string();
            let submitted_at = p
                .get("participated_on")
                .and_then(|s| s.as_str())
                .unwrap_or("")
                .to_string();

            Some(serde_json::json!({
                "id": idx as i64,
                "state": review_state,
                "body": "",
                "user": { "login": login, "avatar_url": avatar_url },
                "submitted_at": submitted_at,
                "html_url": ""
            }))
        })
        .collect();

    Ok(reviews)
}

/// Approve a PR (current user).
#[tauri::command]
pub(crate) async fn bb_approve_pr(cwd: RepoDir, pr_id: i64) -> Result<(), String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let url = format!(
        "{}/pullrequests/{}/approve",
        repo_api(&workspace, &slug),
        pr_id
    );
    bb_curl("POST", &url, None, &auth_config)?;
    Ok(())
}

/// List files changed in a PR.
#[tauri::command]
pub(crate) async fn bb_pr_files(cwd: RepoDir, pr_id: i64) -> Result<Vec<String>, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let url = format!(
        "{}/pullrequests/{}/diffstat",
        repo_api(&workspace, &slug),
        pr_id
    );
    let resp = bb_curl("GET", &url, None, &auth_config)?;
    let values = resp
        .get("values")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    Ok(values
        .iter()
        .filter_map(|f| {
            f.get("new")
                .and_then(|n| n.get("path"))
                .and_then(|p| p.as_str())
                .or_else(|| {
                    f.get("old")
                        .and_then(|o| o.get("path"))
                        .and_then(|p| p.as_str())
                })
                .map(String::from)
        })
        .collect())
}

/// Get the current Bitbucket user (the one whose credentials are stored).
#[tauri::command]
pub(crate) async fn bb_current_user(cwd: RepoDir) -> Result<String, String> {
    current_user(cwd.as_str())
}

fn current_user(cwd: &str) -> Result<String, String> {
    let (username, app_password) = get_bb_creds(cwd)?;
    let auth_config = basic_auth_config(&username, &app_password);

    let resp = bb_curl(
        "GET",
        "https://api.bitbucket.org/2.0/user",
        None,
        &auth_config,
    )?;
    Ok(resp
        .get("nickname")
        .or_else(|| resp.get("display_name"))
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string())
}

/// List reviewer candidates (repo members with write access).
#[tauri::command]
pub(crate) async fn bb_reviewer_candidates(cwd: RepoDir) -> Result<Vec<ReviewerCandidate>, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let url = format!(
        "https://api.bitbucket.org/2.0/repositories/{}/{}/permissions-config/users",
        workspace, slug
    );
    let resp = bb_curl("GET", &url, None, &auth_config).unwrap_or(serde_json::Value::Null);

    let values = resp
        .get("values")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut candidates: Vec<ReviewerCandidate> = values
        .iter()
        .filter_map(|m| {
            let user = m.get("user")?;
            let login = user
                .get("nickname")
                .or_else(|| user.get("display_name"))
                .and_then(|v| v.as_str())?;
            if login.is_empty() {
                return None;
            }
            Some(ReviewerCandidate {
                login: login.to_string(),
                name: user
                    .get("display_name")
                    .and_then(|v| v.as_str())
                    .map(String::from),
                avatar_url: user
                    .get("links")
                    .and_then(|l| l.get("avatar"))
                    .and_then(|a| a.get("href"))
                    .and_then(|v| v.as_str())
                    .map(String::from),
            })
        })
        .collect();

    candidates.sort_by_key(|a| a.login.to_lowercase());
    Ok(candidates)
}

/// List branch names for the repo via the Bitbucket refs API. Follows `next`
/// page links (capped), deduped, case-insensitively sorted.
#[tauri::command]
pub(crate) async fn bb_branches(cwd: RepoDir) -> Result<Vec<String>, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let mut names: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut url = format!(
        "https://api.bitbucket.org/2.0/repositories/{}/{}/refs/branches?pagelen=100",
        workspace, slug
    );
    // Follow `next` links, capped to avoid unbounded loops.
    for _ in 0..20 {
        let resp = match bb_curl("GET", &url, None, &auth_config) {
            Ok(v) => v,
            Err(_) => break,
        };
        let values = resp
            .get("values")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        for b in &values {
            if let Some(name) = b.get("name").and_then(|v| v.as_str()) {
                if name.is_empty() || !seen.insert(name.to_string()) {
                    continue;
                }
                names.push(name.to_string());
            }
        }
        match resp.get("next").and_then(|v| v.as_str()) {
            Some(next) if !next.is_empty() => url = next.to_string(),
            _ => break,
        }
    }
    names.sort_by_key(|a| a.to_lowercase());
    Ok(names)
}

/// Reduce a commit's Bitbucket build statuses to one rollup state:
/// `FAILURE` (red) / `PENDING` (yellow) / `SUCCESS` (green), or `""` (no CI).
/// Precedence: any failed/stopped build ⇒ red, else any in-progress ⇒ yellow.
fn bb_rollup_from_statuses(values: &[serde_json::Value]) -> String {
    if values.is_empty() {
        return String::new();
    }
    let mut pending = false;
    for s in values {
        // Bitbucket status states: SUCCESSFUL / FAILED / INPROGRESS / STOPPED.
        match js(s, "state").as_str() {
            "FAILED" | "STOPPED" => return "FAILURE".to_string(),
            "SUCCESSFUL" => {}
            _ => pending = true, // INPROGRESS / anything unknown → still running
        }
    }
    if pending {
        "PENDING".to_string()
    } else {
        "SUCCESS".to_string()
    }
}

/// Fetch + aggregate the build statuses of commit `sha`. Sync, best-effort
/// (empty on any error) so it's safe to fan out under rayon.
fn bb_rollup_for_sha(workspace: &str, slug: &str, sha: &str, auth_config: &str) -> String {
    if sha.is_empty() {
        return String::new();
    }
    let url = format!(
        "https://api.bitbucket.org/2.0/repositories/{}/{}/commit/{}/statuses?pagelen=100",
        workspace, slug, sha
    );
    let resp = bb_curl("GET", &url, None, auth_config).unwrap_or(serde_json::Value::Null);
    let values = resp
        .get("values")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    bb_rollup_from_statuses(&values)
}

/// Get CI status checks for a PR via Bitbucket Pipelines commit statuses endpoint.
///
/// Endpoint: GET /2.0/repositories/{ws}/{slug}/commit/{sha}/statuses
/// The head commit SHA is read from the PR's `source.commit.hash` field.
#[tauri::command]
pub(crate) async fn bb_pr_ci_checks(cwd: RepoDir, pr_id: i64) -> Result<Vec<CICheck>, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    // Step 1: get the PR to find the head commit SHA.
    let pr_url = format!("{}/pullrequests/{}", repo_api(&workspace, &slug), pr_id);
    let pr = bb_curl("GET", &pr_url, None, &auth_config)?;
    let head_sha = jdeep(&pr, "source", "commit", "hash");
    if head_sha.is_empty() {
        return Ok(Vec::new());
    }

    // Step 2: fetch commit statuses.
    let url = format!(
        "https://api.bitbucket.org/2.0/repositories/{}/{}/commit/{}/statuses?pagelen=100",
        workspace, slug, head_sha
    );
    // A failure is an error, not "no checks" (the CI tab tells them apart);
    // 403/404 (statuses not visible to this user) just means none to show.
    let resp = match bb_curl("GET", &url, None, &auth_config) {
        Ok(v) => v,
        Err(e) if bb_is_forbidden_or_missing(&e) => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let values = resp
        .get("values")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let checks: Vec<CICheck> = values
        .iter()
        .map(|s| {
            // Bitbucket status states: SUCCESSFUL, FAILED, INPROGRESS, STOPPED
            let bb_state = js(s, "state");
            let conclusion = match bb_state.as_str() {
                "SUCCESSFUL" => "success".to_string(),
                "FAILED" => "failure".to_string(),
                "STOPPED" => "cancelled".to_string(),
                _ => "pending".to_string(),
            };
            let status = if bb_state == "INPROGRESS" {
                "in_progress".to_string()
            } else {
                "completed".to_string()
            };
            CICheck {
                name: js(s, "name"),
                state: status,
                conclusion,
                details_url: {
                    let u = jnested(s, "url", "href");
                    if u.is_empty() {
                        js(s, "url")
                    } else {
                        u
                    }
                },
                commit_sha: head_sha.clone(),
            }
        })
        .collect();

    Ok(checks)
}

/// Get report annotations for a PR (v2.18 — Inline CI Check Annotations).
///
/// Uses the Bitbucket Reports API:
///   1. PR → head commit SHA
///   2. `GET /commit/{sha}/reports` → reports created by Pipelines / linters
///   3. `GET /commit/{sha}/reports/{id}/annotations` per report
///
/// Severity mapping: CRITICAL|HIGH → failure, MEDIUM → warning, LOW → notice.
/// Non-fatal everywhere: no reports → `[]`.
#[tauri::command]
pub(crate) async fn bb_pr_annotations(
    cwd: RepoDir,
    pr_id: i64,
) -> Result<Vec<CIAnnotation>, String> {
    tauri::async_runtime::spawn_blocking(move || bb_pr_annotations_inner(cwd.as_str(), pr_id))
        .await
        .map_err(|e| e.to_string())?
}

fn bb_pr_annotations_inner(cwd: &str, pr_id: i64) -> Result<Vec<CIAnnotation>, String> {
    let (workspace, slug) = parse_workspace_slug(cwd)?;
    let (username, app_password) = get_bb_creds(cwd)?;
    let auth = basic_auth_config(&username, &app_password);

    // 1. Head commit SHA.
    let pr_url = format!("{}/pullrequests/{}", repo_api(&workspace, &slug), pr_id);
    let pr = bb_curl("GET", &pr_url, None, &auth)?;
    let head_sha = jdeep(&pr, "source", "commit", "hash");
    if head_sha.is_empty() {
        return Ok(Vec::new());
    }

    // 2. Reports on that commit.
    let reports_url = format!(
        "{}/commit/{}/reports?pagelen=20",
        repo_api(&workspace, &slug),
        head_sha
    );
    let resp = bb_curl("GET", &reports_url, None, &auth).unwrap_or(serde_json::Value::Null);
    let reports = resp
        .get("values")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    // 3. Annotations per report.
    let mut annotations = Vec::new();
    for report in &reports {
        let report_id = js(report, "uuid");
        if report_id.is_empty() {
            continue;
        }
        let report_title = js(report, "title");
        let ann_url = format!(
            "{}/commit/{}/reports/{}/annotations?pagelen=100",
            repo_api(&workspace, &slug),
            head_sha,
            report_id
        );
        let resp = match bb_curl("GET", &ann_url, None, &auth) {
            Ok(v) => v,
            Err(_) => continue,
        };
        let values = resp
            .get("values")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();

        for a in &values {
            let path = js(a, "path");
            let line = ji(a, "line");
            if path.is_empty() || line == 0 {
                continue; // commit-level annotation — nothing to anchor in the diff
            }
            let level = match js(a, "severity").as_str() {
                "CRITICAL" | "HIGH" => "failure",
                "MEDIUM" => "warning",
                _ => "notice", // LOW + unknown
            };
            annotations.push(CIAnnotation {
                check_name: report_title.clone(),
                path,
                start_line: line,
                end_line: line,
                level: level.to_string(),
                title: js(a, "summary"),
                message: {
                    let d = js(a, "details");
                    if d.is_empty() {
                        js(a, "summary")
                    } else {
                        d
                    }
                },
            });
        }
    }

    Ok(annotations)
}

// ─── Issue mapping ─────────────────────────────────────────────────────────────

/// Map a Bitbucket issue JSON object to a canonical Issue.
///
/// Bitbucket issue shape:
/// ```json
/// {
///   "id": 5, "title": "Broken", "state": "new",
///   "reporter": {"nickname": "alice"},
///   "assignee": {"nickname": "bob"},
///   "created_on": "...", "updated_on": "...",
///   "links": {"html": {"href": "https://bitbucket.org/o/r/issues/5"}}
/// }
/// ```
/// Note: `links.html` is an object `{"href": "..."}`, not a plain string.
/// Bitbucket issues have no labels array or milestone in the same shape as GitHub.
fn bb_issue_to_issue(v: &serde_json::Value) -> crate::types::Issue {
    let assignee = jnested(v, "assignee", "nickname");
    let assignees = if assignee.is_empty() {
        vec![]
    } else {
        vec![assignee]
    };
    // links.html is {"href": "..."} — extract the nested href string explicitly.
    let url = v
        .get("links")
        .and_then(|l| l.get("html"))
        .and_then(|h| h.get("href"))
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string();
    crate::types::Issue {
        number: ji(v, "id"),
        title: js(v, "title"),
        state: js(v, "state"),
        author: jnested(v, "reporter", "nickname"),
        assignees,
        labels: vec![],
        url,
        created_at: js(v, "created_on"),
        updated_at: js(v, "updated_on"),
        milestone: String::new(),
    }
}

/// List issues for the current repo via Bitbucket REST API v2.
///
/// `filter` accepts: `""` / `"all"` (open issues), `"assigned"` (assigned to me),
/// `"created"` (created by me).
///
/// Bitbucket open issue states are `"new"` and `"open"`. A 404 means the
/// issue tracker is disabled for this repo — treated as an empty list, not an error.
///
/// Minimal percent-encoding for a query-param value. `curl_with_status` sends
/// the URL as a raw positional arg (no encoding), so the spaces, quotes and
/// parens in a BIQL `q=` expression must be encoded here or curl rejects the URL.
/// Keeps RFC-3986 unreserved chars; percent-encodes everything else.
fn bb_urlenc(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

#[tauri::command]
pub(crate) async fn bb_list_issues(
    cwd: RepoDir,
    filter: String,
    limit: Option<i64>,
) -> Result<Vec<crate::types::Issue>, String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);
    let pagelen = limit.unwrap_or(100).max(1);

    // Open Bitbucket issue states are "new" and "open".
    // Resolve "me" once for assigned/created filters.
    let me = match filter.as_str() {
        "assigned" | "created" => current_user(cwd.as_str()).unwrap_or_default(),
        _ => String::new(),
    };
    // Build the BIQL query first, then percent-encode the whole `q` value.
    // curl_with_status sends the URL as a raw arg (no encoding), so the spaces,
    // quotes and parens in BIQL must be encoded here or curl rejects the URL.
    let mut q = String::from("(state=\"new\" OR state=\"open\")");
    if !me.is_empty() {
        match filter.as_str() {
            "assigned" => q.push_str(&format!(" AND assignee.nickname=\"{}\"", me)),
            "created" => q.push_str(&format!(" AND reporter.nickname=\"{}\"", me)),
            _ => {}
        }
    }
    let url = format!(
        "{}/issues?q={}&pagelen={}&sort=-updated_on",
        repo_api(&workspace, &slug),
        bb_urlenc(&q),
        pagelen
    );

    let resp = match bb_curl("GET", &url, None, &auth_config) {
        Ok(v) => v,
        // Issue tracker disabled for this repo ⇒ treat as empty, not an error.
        // bb_curl formats 404 as "Bitbucket API error: HTTP 404" (no JSON body)
        // or "Bitbucket API error: HTTP 404: <message>" (bb_http_error). A repo
        // with the tracker turned off returns a JSON-bodied 404 whose message
        // mentions the issue tracker (e.g. "Repository has no issue tracker");
        // the wording is matched too.
        Err(e) => {
            let le = e.to_lowercase();
            if e.contains("404") || le.contains("not found") || le.contains("issue track") {
                return Ok(vec![]);
            }
            return Err(e);
        }
    };
    let values = resp
        .get("values")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(values.iter().map(bb_issue_to_issue).collect())
}

/// Convert a "Draft: …" Bitbucket PR to ready-for-review by stripping the prefix.
///
/// Bitbucket has no native draft concept — the convention is a "Draft: " title
/// prefix. This command strips it via a PUT update on the PR.
#[tauri::command]
pub(crate) async fn bb_convert_draft_to_ready(cwd: RepoDir, pr_id: i64) -> Result<(), String> {
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    // Step 1: get current title.
    let pr_url = format!("{}/pullrequests/{}", repo_api(&workspace, &slug), pr_id);
    let pr = bb_curl("GET", &pr_url, None, &auth_config)?;
    let title = js(&pr, "title");

    // Step 2: strip "Draft: " prefix (case-insensitive).
    let ready_title = if title.to_lowercase().starts_with("draft: ") {
        title[7..].to_string()
    } else if title.to_lowercase().starts_with("draft:") {
        title[6..].trim_start().to_string()
    } else {
        // Already not a draft — nothing to do.
        return Ok(());
    };

    if ready_title.is_empty() {
        return Err("Cannot remove 'Draft:' prefix — resulting title would be empty.".to_string());
    }

    // Step 3: PATCH the title via PUT (Bitbucket uses PUT for PR updates).
    let body = serde_json::json!({ "title": ready_title }).to_string();
    bb_curl("PUT", &pr_url, Some(&body), &auth_config)?;
    Ok(())
}

/// Edit a PR's title and/or description (a `None` field is left unchanged).
///
/// Bitbucket updates PRs with PUT, and a PUT that omits `reviewers` clears
/// them — so the current title, description and reviewers are read first and
/// sent back for whatever the edit does not change.
#[tauri::command]
pub(crate) async fn bb_pr_edit(
    cwd: RepoDir,
    pr_id: i64,
    title: Option<String>,
    body: Option<String>,
) -> Result<(), String> {
    super::pr_edit::edit_fields(&title, &body, "description")?;
    let (workspace, slug) = parse_workspace_slug(cwd.as_str())?;
    let (username, app_password) = get_bb_creds(cwd.as_str())?;
    let auth_config = basic_auth_config(&username, &app_password);

    let pr_url = format!("{}/pullrequests/{}", repo_api(&workspace, &slug), pr_id);
    let pr = bb_curl("GET", &pr_url, None, &auth_config)?;
    let reviewers: Vec<serde_json::Value> = pr
        .get("reviewers")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|r| serde_json::json!({ "uuid": js(r, "uuid") }))
                .collect()
        })
        .unwrap_or_default();

    let payload = serde_json::json!({
        "title": title.unwrap_or_else(|| js(&pr, "title")),
        "description": body.unwrap_or_else(|| js(&pr, "description")),
        "reviewers": reviewers,
    })
    .to_string();
    bb_curl("PUT", &pr_url, Some(&payload), &auth_config)?;
    Ok(())
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

#[cfg(test)]
mod bb_list_issues_tests {
    use super::{bb_issue_to_issue, bb_urlenc};

    #[test]
    fn urlenc_encodes_biql_query_chars() {
        // The base BIQL query must come out with no raw spaces/quotes/parens,
        // which curl would reject in a positional URL arg.
        let q = r#"(state="new" OR state="open") AND assignee.nickname="al ice""#;
        let enc = bb_urlenc(q);
        assert!(!enc.contains(' '), "spaces must be encoded: {enc}");
        assert!(!enc.contains('"'), "quotes must be encoded: {enc}");
        assert!(!enc.contains('('), "parens must be encoded: {enc}");
        assert_eq!(bb_urlenc("(\"a b\")"), "%28%22a%20b%22%29");
        // Unreserved chars (incl. the dot in assignee.nickname) are preserved.
        assert_eq!(bb_urlenc("assignee.nickname"), "assignee.nickname");
    }

    #[test]
    fn maps_bitbucket_issue_json_to_issue() {
        let v: serde_json::Value = serde_json::from_str(
            r#"{
            "id": 5, "title": "Broken", "state": "new",
            "reporter": {"nickname": "alice"},
            "assignee": {"nickname": "bob"},
            "created_on": "2026-01-01T00:00:00Z",
            "updated_on": "2026-01-02T00:00:00Z",
            "links": {"html": {"href": "https://bitbucket.org/o/r/issues/5"}}
        }"#,
        )
        .unwrap();
        let i = bb_issue_to_issue(&v);
        assert_eq!(i.number, 5);
        assert_eq!(i.state, "new");
        assert_eq!(i.author, "alice");
        assert_eq!(i.assignees, vec!["bob".to_string()]);
        assert_eq!(i.url, "https://bitbucket.org/o/r/issues/5");
        assert!(i.labels.is_empty());
        assert_eq!(i.milestone, "");
    }
}

/// Bitbucket has no forge-side auto-merge. Static, and stated rather than
/// inferred from an absent field, so the UI can explain instead of hiding.
pub(crate) fn bb_auto_merge_support() -> crate::types::AutoMergeSupport {
    crate::types::AutoMergeSupport {
        supported: false,
        reason: Some(
            "Bitbucket has no merge-when-checks-pass equivalent. Merging immediately still works."
                .to_string(),
        ),
    }
}

#[cfg(test)]
mod bb_auto_merge_tests {
    use super::bb_auto_merge_support;

    #[test]
    fn bitbucket_is_unsupported_and_says_what_still_works() {
        let s = bb_auto_merge_support();
        assert!(!s.supported);
        let reason = s.reason.expect("a reason, not a silent false");
        assert!(
            reason.contains("Merging immediately still works"),
            "the message must say what DOES work, per the forgeUnsupported precedent"
        );
    }
}

#[cfg(test)]
mod bb_page_plan_tests {
    use super::{bb_collect_pages, bb_page_plan, bb_select_window, BbPagePlan, BB_PAGE_SIZE};
    use serde_json::json;

    /// Simulate the server: items 0..total in fixed pages of `page_size`, a
    /// `next` link only when another page exists, and a 404 for a continuation
    /// page past the end. The first page of a plan is answered with an empty
    /// page even past the end: what Bitbucket does there is not this fix's
    /// concern (its error propagates), only continuation pages are.
    fn server_page(
        page: i64,
        first_page: i64,
        page_size: i64,
        total: i64,
    ) -> Result<serde_json::Value, String> {
        let start = (page - 1) * page_size;
        if page > first_page && start >= total {
            return Err("Bitbucket API error: HTTP 404".to_string());
        }
        let end = (start + page_size).min(total);
        let items: Vec<i64> = (start..end.max(start)).collect();
        let mut body = json!({ "values": items, "pagelen": page_size, "page": page });
        if end < total {
            body["next"] = json!(format!("https://api.example/?page={}", page + 1));
        }
        Ok(body)
    }

    fn fetch(offset: i64, limit: i64, total: i64) -> Vec<i64> {
        let plan = bb_page_plan(offset, limit);
        let got = bb_collect_pages(&plan, |page| {
            server_page(page, plan.first_page, plan.page_size, total)
        })
        .expect("the first page never fails in the simulated server");
        bb_select_window(got, plan.skip, limit)
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect()
    }

    fn expect(offset: i64, limit: i64, total: i64) -> Vec<i64> {
        (offset..(offset + limit).min(total)).collect()
    }

    #[test]
    fn offset_zero() {
        assert_eq!(
            bb_page_plan(0, 10),
            BbPagePlan {
                page_size: 10,
                first_page: 1,
                last_page: 1,
                skip: 0
            }
        );
        assert_eq!(fetch(0, 10, 500), expect(0, 10, 500));
    }

    #[test]
    fn offset_25_limit_10_is_the_reported_case() {
        assert_eq!(fetch(25, 10, 500), (25..35).collect::<Vec<_>>());
    }

    #[test]
    fn exact_multiples_of_the_limit_and_of_the_page_size() {
        for (o, l) in [(10, 10), (20, 10), (50, 50), (100, 25)] {
            assert_eq!(fetch(o, l, 500), expect(o, l, 500), "off {o} limit {l}");
        }
    }

    #[test]
    fn window_crossing_two_pages() {
        let plan = bb_page_plan(45, 10);
        assert_eq!(
            (plan.page_size, plan.first_page, plan.last_page, plan.skip),
            (50, 1, 2, 45)
        );
        assert_eq!(fetch(45, 10, 500), (45..55).collect::<Vec<_>>());
    }

    #[test]
    fn limit_larger_than_the_server_maximum_spans_pages() {
        assert_eq!(fetch(10, 120, 500), expect(10, 120, 500));
    }

    #[test]
    fn last_partial_page_and_past_the_end() {
        assert_eq!(fetch(40, 20, 53), (40..53).collect::<Vec<_>>());
        assert_eq!(fetch(60, 10, 53), Vec::<i64>::new());
    }

    #[test]
    fn every_window_matches_exactly() {
        for total in [0, 1, 49, 50, 51, 99, 100, 101, 137] {
            for off in 0..140 {
                for limit in [1, 7, 10, 25, 50, 51, 120] {
                    assert_eq!(
                        fetch(off, limit, total),
                        expect(off, limit, total),
                        "total {total} off {off} limit {limit}"
                    );
                }
            }
        }
    }

    #[test]
    fn aligned_windows_request_exactly_limit_in_one_page() {
        for (o, l) in [(0, 10), (10, 10), (30, 10), (0, 50), (50, 50), (75, 25)] {
            let plan = bb_page_plan(o, l);
            assert_eq!(plan.page_size, l, "off {o} limit {l}");
            assert_eq!((plan.first_page, plan.last_page), (o / l + 1, o / l + 1));
            assert_eq!(plan.skip, 0);
        }
    }

    #[test]
    fn unaligned_or_oversized_windows_use_the_server_maximum() {
        assert_eq!(bb_page_plan(25, 10).page_size, BB_PAGE_SIZE);
        assert_eq!(bb_page_plan(0, 120).page_size, BB_PAGE_SIZE);
    }

    #[test]
    fn degenerate_inputs_are_clamped() {
        assert_eq!(bb_page_plan(-5, 0), bb_page_plan(0, 1));
    }

    #[test]
    fn window_spanning_two_pages_with_an_exactly_full_first_page_keeps_it() {
        // offset 45, limit 10 → pages 1..=2 of 50; the list has exactly 50
        // items, so page 2 is past the end. A server that answers it with an
        // error must not drop the five valid items of page 1.
        let plan = bb_page_plan(45, 10);
        let mut requested = Vec::new();
        let got = bb_collect_pages(&plan, |page| {
            requested.push(page);
            if page == 1 {
                // Full page that (wrongly or not) still advertises `next`.
                Ok(json!({ "values": (0..50).collect::<Vec<i64>>(), "next": "https://x/?page=2" }))
            } else {
                Err("Bitbucket API error: HTTP 404".to_string())
            }
        })
        .unwrap();
        assert_eq!(requested, vec![1, 2]);
        let window: Vec<i64> = bb_select_window(got, plan.skip, 10)
            .iter()
            .map(|v| v.as_i64().unwrap())
            .collect();
        assert_eq!(window, (45..50).collect::<Vec<_>>());
    }

    #[test]
    fn a_full_page_without_next_stops_without_requesting_more() {
        let plan = bb_page_plan(45, 10);
        let mut requested = Vec::new();
        let got = bb_collect_pages(&plan, |page| {
            requested.push(page);
            Ok(json!({ "values": (0..50).collect::<Vec<i64>>() }))
        })
        .unwrap();
        assert_eq!(requested, vec![1]);
        assert_eq!(got.len(), 50);
    }

    #[test]
    fn an_error_on_the_first_page_propagates() {
        let plan = bb_page_plan(45, 10);
        let err = bb_collect_pages(&plan, |_| Err("Bitbucket API error: HTTP 401".to_string()))
            .unwrap_err();
        assert_eq!(err, "Bitbucket API error: HTTP 401");

        // Same when the first fetched page is not page 1.
        let plan = bb_page_plan(95, 10);
        assert_eq!(plan.first_page, 2);
        assert!(bb_collect_pages(&plan, |_| Err("boom".to_string())).is_err());
    }

    #[test]
    fn a_malformed_first_page_errors_but_a_malformed_later_page_ends_the_loop() {
        let plan = bb_page_plan(45, 10);
        assert!(bb_collect_pages(&plan, |_| Ok(json!({ "oops": true }))).is_err());

        let got = bb_collect_pages(&plan, |page| {
            if page == 1 {
                Ok(json!({ "values": (0..50).collect::<Vec<i64>>(), "next": "n" }))
            } else {
                Ok(json!({ "oops": true }))
            }
        })
        .unwrap();
        assert_eq!(got.len(), 50);
    }
}

#[cfg(test)]
mod bb_http_error_tests {
    use super::{bb_http_error, bb_is_forbidden_or_missing};

    #[test]
    fn keeps_the_bare_form_and_prefixes_messages_with_the_code() {
        assert_eq!(
            bb_http_error(404, "HTTP 404"),
            "Bitbucket API error: HTTP 404"
        );
        assert_eq!(
            bb_http_error(403, "Access denied"),
            "Bitbucket API error: HTTP 403: Access denied"
        );
    }

    #[test]
    fn forbidden_or_missing_whatever_the_message() {
        assert!(bb_is_forbidden_or_missing(&bb_http_error(
            403,
            "Access denied"
        )));
        assert!(bb_is_forbidden_or_missing(&bb_http_error(404, "HTTP 404")));
        assert!(!bb_is_forbidden_or_missing(&bb_http_error(500, "boom")));
        assert!(!bb_is_forbidden_or_missing(&bb_http_error(429, "HTTP 429")));
    }
}

/// The refusal goes to the interface and its reports: the address of `origin`
/// may hold a password or a token anywhere.
#[cfg(test)]
mod bb_origin_tests {
    use crate::worktree::test_support::TempRepo;

    #[test]
    fn an_origin_that_is_not_understood_is_not_repeated() {
        let repo = TempRepo::new();
        repo.git(&["remote", "add", "origin", "x"]);
        for address in [
            "https://user:s3cret@127.0.0.1:9/x",
            "https://127.0.0.1:9/?private_token=s3cret",
            "s3cret@127.0.0.1/x",
        ] {
            repo.git(&["remote", "set-url", "origin", address]);
            let refused = super::parse_workspace_slug(repo.path.to_str().unwrap()).err();
            assert_eq!(
                refused.as_deref(),
                Some("The address of 'origin' is not a Bitbucket repository."),
                "{address}"
            );
        }
    }
}
