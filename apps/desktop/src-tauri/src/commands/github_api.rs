//! GitHub REST/OAuth Tauri commands — tokenless PR workflow.
//!
//! ## Why this exists
//!
//! The historical GitHub integration (`gh.rs`, `ops.rs`) shells out to the
//! `gh` CLI. That requires the user to install and `gh auth login` from a
//! terminal — a friction point for non-CLI users. This module adds a second,
//! self-contained auth path:
//!
//!   1. **OAuth device flow** (`github_device_start` / `github_device_poll`):
//!      "Sign in with GitHub" from Settings → Accounts. The resulting token is
//!      stored in the OS keychain under `service = "gitwand:github"`,
//!      `account = "oauth"`.
//!   2. **REST API calls** via `curl` (mirrors `bitbucket.rs`): when a keychain
//!      token is present, the `gh_*` commands route here instead of spawning
//!      `gh`, so the `gh` binary is no longer required.
//!
//! ## Routing rule (see `settings_github_token`)
//!
//! REST is used **only** when an explicit Settings token exists in the keychain.
//! The ambient `GH_TOKEN` / `GITHUB_TOKEN` env vars (auto-populated from
//! `gh auth token` on macOS, see `shell_env.rs`) keep driving the `gh` CLI path
//! exactly as before — we never silently change behaviour for existing `gh`
//! users. Token in keychain ⇒ REST; otherwise ⇒ `gh`.
//!
//! ## Scope
//!
//! Core PR workflow only: current-user, list, count, detail, diff, checks,
//! files, create, merge, checkout, ready. Comments / reviews / reviewer
//! candidates / intelligence keep the `gh` path (or degrade gracefully).
//!
//! ## Security note
//!
//! The token is injected via the `Authorization` header in `curl` process
//! arguments — same exposure profile as `bitbucket.rs` (acceptable for now;
//! harden via `curl --config -` stdin piping in a follow-up). The token is
//! never logged or included in error messages.

use super::curl_util::{
    bearer_config, curl_with_headers, curl_with_status, curl_with_status_bounded, RequestOpts,
};
use crate::git::{git_cmd, hidden_cmd, PATCH_CONFIG, PATCH_FLAGS};
use crate::types::*;
use rayon::prelude::*;
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

// ─── Constants ──────────────────────────────────────────────────────────────

/// Keychain service for the Settings-managed GitHub token.
pub(crate) const GH_SERVICE: &str = "gitwand:github";
/// Keychain account key — fixed, since the REST helpers resolve the token
/// without knowing the login up front.
pub(crate) const GH_ACCOUNT: &str = "oauth";

/// GitHub OAuth App client_id (public, not a secret — safe to ship).
///
/// GitWand's registered OAuth App (device flow enabled). Overridable via
/// `GITWAND_GH_CLIENT_ID` at runtime or build time for self-hosted deployments.
///
/// Resolution order:
///   1. `GITWAND_GH_CLIENT_ID` at **runtime** (env var of the running app) —
///      lets `GITWAND_GH_CLIENT_ID=… pnpm tauri dev` work without fighting
///      cargo's build cache.
///   2. `GITWAND_GH_CLIENT_ID` baked in at **build time** (release builds).
///   3. Built-in default — GitWand's registered OAuth App.
fn client_id() -> String {
    if let Ok(v) = std::env::var("GITWAND_GH_CLIENT_ID") {
        let v = v.trim().to_string();
        if !v.is_empty() {
            return v;
        }
    }
    option_env!("GITWAND_GH_CLIENT_ID")
        // GitWand's registered GitHub OAuth App (device flow enabled). Public
        // client_id — not a secret, safe to ship.
        .unwrap_or("Ov23li1JPkwPsqdFrJ76")
        .to_string()
}

const API_BASE: &str = "https://api.github.com";

// ─── Token resolution ───────────────────────────────────────────────────────

/// Read the Settings-managed GitHub token from the OS keychain.
///
/// Returns `Some(token)` only when the user has explicitly signed in via
/// Settings > Accounts. Ambient env tokens are intentionally ignored here so
/// existing `gh` users are unaffected (see module docs).
pub(crate) fn settings_github_token() -> Option<String> {
    let entry = keyring::Entry::new(GH_SERVICE, GH_ACCOUNT).ok()?;
    let tok = entry.get_password().ok()?;
    let tok = tok.trim().to_string();
    if tok.is_empty() {
        None
    } else {
        Some(tok)
    }
}

// ─── Organizations that restrict OAuth apps ────────────────────────────────
//
// An organization can enable "OAuth App access restrictions": every OAuth app
// it has not approved gets a 403 on its data, even with a valid token. The
// GitWand sign-in is such an app, while the `gh` CLI (its own OAuth app) is
// often approved. So when the GitWand token is refused that way for a
// repository and `gh` is signed in, that repository uses the `gh` path for the
// rest of the session; other repositories keep the GitWand token.

/// Repositories (by working directory) whose organization refused the
/// GitWand token. Process-lifetime: a restart tries the GitWand token again.
static OAUTH_RESTRICTED_REPOS: OnceLock<Mutex<std::collections::HashSet<String>>> = OnceLock::new();

fn repo_key(cwd: &str) -> String {
    cwd.trim_end_matches(['/', '\\']).to_string()
}

fn restricted_repos() -> &'static Mutex<std::collections::HashSet<String>> {
    OAUTH_RESTRICTED_REPOS.get_or_init(|| Mutex::new(std::collections::HashSet::new()))
}

fn is_marked_restricted(cwd: &str) -> bool {
    restricted_repos()
        .lock()
        .map(|set| set.contains(&repo_key(cwd)))
        .unwrap_or(false)
}

fn mark_restricted(cwd: &str) {
    if let Ok(mut set) = restricted_repos().lock() {
        set.insert(repo_key(cwd));
    }
}

/// True when a checks request was refused for good rather than failed: a 403
/// or 404 (a fine-grained token without "Checks: read", checks not visible),
/// in the REST error format (`GitHub API error (403): …`) or gh's (`… (HTTP
/// 403)`). Not a rate limit (GitHub answers those with 403 too) and not an
/// organization's OAuth app restriction, which `with_rest` retries through gh.
pub(crate) fn checks_unavailable(err: &str) -> bool {
    let code = [403, 404].iter().any(|&c| api_error_has_status(err, c));
    code && !err.to_lowercase().contains("rate limit") && !is_oauth_restricted(err)
}

/// Whether a GitHub error carries HTTP status `code`, in the REST format
/// (`GitHub API error (404): …`) or gh's (`… (HTTP 404)`); anchored on the
/// status, so a path echoed in the message (`crash (404).md`) does not count.
pub(crate) fn api_error_has_status(err: &str, code: u16) -> bool {
    err.starts_with(&format!("GitHub API error ({code})"))
        || err.contains(&format!("(HTTP {code})"))
}

/// True for GitHub's 403 "organization has enabled OAuth App access
/// restrictions" error, as `map_api_error` formats it.
pub(crate) fn is_oauth_restricted(err: &str) -> bool {
    err.contains("OAuth App access restrictions")
}

/// The error to show when the GitWand token is refused by an organization and
/// there is no `gh` CLI to fall back to: what happened and the two ways out.
pub(crate) fn oauth_restricted_message(err: &str) -> String {
    let org = err
        .split_once("the `")
        .and_then(|(_, rest)| rest.split_once("` organization"))
        .map(|(name, _)| name.to_string());
    let who = match &org {
        Some(name) => format!("The {} organization", name),
        None => "This repository's organization".to_string(),
    };
    format!(
        "{} restricts access by third-party OAuth apps and has not approved GitWand, \
         so the GitHub account signed in under Settings > Accounts cannot read it. \
         Either sign in to the GitHub CLI (`gh auth login`), which GitWand then uses \
         for this repository, or ask an organization owner to approve GitWand \
         (github.com/settings/applications > GitWand > Organization access).",
        who
    )
}

/// The GitWand token to use for `cwd`, unless its organization refused it.
fn token_for_repo(cwd: &str, settings_token: Option<String>) -> Option<String> {
    // Checked only when there is a token: an `origin` on a GitHub Enterprise
    // host goes to `gh`, which is signed in there — the Settings sign-in only
    // covers github.com.
    if settings_token.is_none() || is_marked_restricted(cwd) || super::gh::origin_is_enterprise(cwd)
    {
        None
    } else {
        settings_token
    }
}

/// Testable core of [`with_rest`]: `token` is the Settings token and
/// `gh_signed_in` says whether the `gh` CLI can take over. A refusal is
/// remembered under `key`: `cwd` itself for its `origin`, another key for a
/// call about another repository (a fork's parent), whose organization says
/// nothing about the checkout's own.
fn rest_attempt<T>(
    cwd: &str,
    key: &str,
    token: Option<String>,
    gh_signed_in: impl FnOnce() -> bool,
    call: impl FnOnce(&str) -> Result<T, String>,
) -> Option<Result<T, String>> {
    if key != cwd && is_marked_restricted(key) {
        return None;
    }
    let tok = token_for_repo(cwd, token)?;
    match call(&tok) {
        Err(e) if is_oauth_restricted(&e) => {
            if gh_signed_in() {
                mark_restricted(key);
                None
            } else {
                Some(Err(oauth_restricted_message(&e)))
            }
        }
        other => Some(other),
    }
}

/// Run `call` with the Settings token when there is one for `cwd`.
///
/// `None` tells the caller to take its `gh` path: there is no Settings token,
/// or the organization refused it (OAuth App access restrictions) and `gh` is
/// signed in, in which case the repository is remembered so later commands go
/// straight to `gh`. Without `gh`, the refusal comes back as an error that
/// explains it.
pub(crate) fn with_rest<T>(
    cwd: &str,
    call: impl FnOnce(&str) -> Result<T, String>,
) -> Option<Result<T, String>> {
    with_rest_using(cwd, settings_github_token().as_deref(), call)
}

/// [`with_rest`] with a Settings token read once by the caller, for commands
/// that loop over many repositories.
pub(crate) fn with_rest_using<T>(
    cwd: &str,
    token: Option<&str>,
    call: impl FnOnce(&str) -> Result<T, String>,
) -> Option<Result<T, String>> {
    rest_attempt(
        cwd,
        cwd,
        token.map(String::from),
        || super::gh::gh_auth_token().is_some(),
        call,
    )
}

/// [`with_rest_using`] for a call about `nwo`, another repository than `cwd`'s
/// `origin` (a fork's parent): an OAuth App refusal from its organization is
/// remembered for `nwo` (later calls about it go straight to `gh`) without
/// marking `cwd` restricted.
pub(crate) fn with_rest_other_repo_using<T>(
    cwd: &str,
    nwo: &str,
    token: Option<&str>,
    call: impl FnOnce(&str) -> Result<T, String>,
) -> Option<Result<T, String>> {
    rest_attempt(
        cwd,
        &format!("repo:{}", nwo),
        token.map(String::from),
        || super::gh::gh_auth_token().is_some(),
        call,
    )
}

/// [`with_rest`] for a call about one of the base repo's pull requests. On a
/// fork, an OAuth App refusal comes from the parent's organization: it is
/// remembered for the parent ([`with_rest_other_repo_using`]), and the
/// user's own fork keeps its REST calls. Not a fork (or no token): as
/// [`with_rest`].
pub(crate) fn with_rest_pr<T>(
    cwd: &str,
    call: impl FnOnce(&str) -> Result<T, String>,
) -> Option<Result<T, String>> {
    with_rest_pr_using(cwd, settings_github_token().as_deref(), call)
}

/// [`with_rest_pr`] with a Settings token read once by the caller, for
/// commands that loop over many repositories (the Launchpad).
pub(crate) fn with_rest_pr_using<T>(
    cwd: &str,
    token: Option<&str>,
    call: impl FnOnce(&str) -> Result<T, String>,
) -> Option<Result<T, String>> {
    if cached_fork_parent(cwd).is_none() && !fork_info_cached(cwd) {
        // Not known yet: look the fork up first — a request to `origin`
        // itself, so through the origin-keyed wrapper — and stop on its
        // error. Going on without it would let the call's own lookup succeed
        // and its parent's refusal be remembered for `cwd`.
        match with_rest_using(cwd, token, |tok| rest_fork_info(cwd, tok)) {
            None => return None,
            Some(Err(e)) => return Some(Err(e)),
            Some(Ok(_)) => {}
        }
    }
    match cached_fork_parent(cwd) {
        Some(parent) => with_rest_other_repo_using(cwd, &parent, token, call),
        None => with_rest_using(cwd, token, call),
    }
}

/// Whether `cwd`'s fork lookup is in `FORK_INFO_CACHE`.
fn fork_info_cached(cwd: &str) -> bool {
    let Ok((owner, repo)) = owner_repo(cwd) else {
        return false;
    };
    let cache = FORK_INFO_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let cached = cache
        .lock()
        .unwrap()
        .contains_key(&format!("{}/{}", owner, repo));
    cached
}

/// `cwd`'s fork parent from `FORK_INFO_CACHE`, without a request: `None` when
/// the fork has not been looked up yet, or `origin` is not a fork.
fn cached_fork_parent(cwd: &str) -> Option<String> {
    let (owner, repo) = owner_repo(cwd).ok()?;
    let cache = FORK_INFO_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    let fi = cache
        .lock()
        .unwrap()
        .get(&format!("{}/{}", owner, repo))?
        .clone();
    (fi.is_fork && !fi.parent.is_empty()).then_some(fi.parent)
}

// ─── Owner/repo resolution ──────────────────────────────────────────────────

/// Parse `(owner, repo)` from `git remote get-url origin` in `cwd`.
///
/// Same parser as the `gh` path (`gh::gh_repo_from_remote_url`), so both
/// read `origin` alike (HTTPS, SSH with any user, SSH aliases, ports). This
/// REST path only talks to api.github.com: an `origin` on another host is an
/// error, not a call to github.com for a same-named repo.
fn owner_repo(cwd: &str) -> Result<(String, String), String> {
    // Cached with `token_for_repo`'s own lookup (`gh_origin_repo`).
    let repo = match super::gh::gh_origin_repo(cwd) {
        Some(r) => r,
        None => {
            let output = hidden_cmd("git")
                .args(["remote", "get-url", "origin"])
                .current_dir(cwd)
                .output()
                .map_err(|e| format!("git remote get-url: {}", e))?;
            if !output.status.success() {
                return Err("No 'origin' remote found in this repo.".to_string());
            }
            let url = String::from_utf8_lossy(&output.stdout).trim().to_string();
            return Err(format!(
                "Could not parse GitHub owner/repo from remote URL: {}",
                redact_url_userinfo(&url)
            ));
        }
    };
    // `with_rest` sends Enterprise origins to `gh` (`token_for_repo`), but the
    // review-comment commands, which only speak REST, still get here with the
    // `gh` token (`with_review_token`).
    if let Some(host) = repo.enterprise_host() {
        return Err(format!(
            "origin is on {}: GitWand's GitHub REST requests only reach github.com",
            host
        ));
    }
    let (owner, name) = repo
        .nwo
        .split_once('/')
        .ok_or_else(|| "Could not parse GitHub owner/repo from origin".to_string())?;
    Ok((owner.to_string(), name.to_string()))
}

/// `url` without the `user[:password]@` of a `scheme://` URL, which can carry
/// a token (`https://oauth2:glpat-…@host/…`): safe to show in an error.
fn redact_url_userinfo(url: &str) -> String {
    match url.split_once("://") {
        Some((scheme, rest)) => {
            let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
            let host = authority.rsplit_once('@').map_or(authority, |(_, h)| h);
            if path.is_empty() && !rest.contains('/') {
                format!("{}://{}", scheme, host)
            } else {
                format!("{}://{}/{}", scheme, host, path)
            }
        }
        None => url.to_string(),
    }
}

/// Current branch name (`git rev-parse --abbrev-ref HEAD`).
fn current_branch(cwd: &str) -> Result<String, String> {
    let output = hidden_cmd("git")
        .args(["rev-parse", "--abbrev-ref", "HEAD"])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("git rev-parse: {}", e))?;
    if !output.status.success() {
        return Err("Could not determine current branch.".to_string());
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim().to_string())
}

// ─── HTTP transport (curl) ──────────────────────────────────────────────────

/// Run a GitHub `curl` request and return `(http_status, body_text)`.
///
/// `accept` selects the representation (`application/vnd.github+json` for JSON,
/// `application/vnd.github.v3.diff` for raw diffs).
fn curl_raw(
    method: &str,
    url: &str,
    token: Option<&str>,
    body_json: Option<&str>,
    accept: &str,
) -> Result<(i32, String), String> {
    curl_with_status(
        method,
        url,
        token.map(bearer_config).as_deref(),
        body_json,
        &["User-Agent: GitWand", "X-GitHub-Api-Version: 2022-11-28"],
        accept,
    )
}

/// Map an HTTP ≥ 400 response to a user-facing error, preferring GitHub's
/// `message` field over the bare status code.
pub(crate) fn map_api_error(status: i32, body: &str) -> String {
    let v = serde_json::from_str::<serde_json::Value>(body.trim()).ok();
    let msg = v
        .as_ref()
        .and_then(|v| v.get("message").and_then(|m| m.as_str()).map(String::from))
        .unwrap_or_else(|| format!("HTTP {}", status));
    // A 422 says which field it refused in `errors[]` ("Validation Failed"
    // alone does not tell an invalid assignee from an unknown milestone).
    let details: Vec<String> = v
        .as_ref()
        .and_then(|v| v.get("errors"))
        .and_then(|e| e.as_array())
        .map(|errs| {
            errs.iter()
                .filter_map(|e| {
                    let s = |k: &str| e.get(k).and_then(|x| x.as_str()).filter(|x| !x.is_empty());
                    s("message")
                        .map(String::from)
                        .or_else(|| match (s("field"), s("code")) {
                            (Some(f), Some(c)) => Some(format!("{}: {}", f, c)),
                            (None, Some(c)) => Some(c.to_string()),
                            _ => None,
                        })
                })
                .collect()
        })
        .unwrap_or_default();
    if details.is_empty() {
        format!("GitHub API error ({}): {}", status, msg)
    } else {
        format!(
            "GitHub API error ({}): {} ({})",
            status,
            msg,
            details.join("; ")
        )
    }
}

/// Parse a (possibly empty) JSON response body. An empty body maps to `Null` so
/// no-content responses (e.g. 204) don't fail the JSON parser.
fn parse_json_body(body: &str) -> Result<serde_json::Value, String> {
    let t = body.trim();
    if t.is_empty() {
        return Ok(serde_json::Value::Null);
    }
    serde_json::from_str(t).map_err(|e| format!("Failed to parse GitHub response: {}", e))
}

/// Perform a GitHub JSON API call. Maps HTTP ≥ 400 to a user-facing error,
/// preferring GitHub's `message` field.
fn api_json(
    method: &str,
    url: &str,
    token: &str,
    body_json: Option<&str>,
) -> Result<serde_json::Value, String> {
    let (status, body) = curl_raw(
        method,
        url,
        Some(token),
        body_json,
        "application/vnd.github+json",
    )?;
    if status >= 400 {
        return Err(map_api_error(status, &body));
    }
    parse_json_body(&body)
}

/// ETag cache for conditional GETs: `url → (etag, response_body)`.
///
/// GitHub does **not** count `304 Not Modified` responses against the REST rate
/// limit, so re-fetching an unchanged resource via `If-None-Match` is free. The
/// PR list poller hits the same per-PR detail / check-run URLs every few minutes;
/// once cached, unchanged PRs cost zero quota. It holds full PR bodies
/// (get_pr_json) too, so it is bounded: least recently used entries go first,
/// and the live CI tab's few entries, used every poll, stay.
static ETAG_CACHE: OnceLock<Mutex<EtagCache>> = OnceLock::new();
const ETAG_CACHE_MAX: usize = 512;

/// A small LRU of `(etag, body)` by key. Eviction scans for the least recently
/// used entry: O(n) on insert into a full cache, fine at this size.
struct EtagCache {
    map: HashMap<String, (String, String, u64)>,
    clock: u64,
    max: usize,
}

impl EtagCache {
    fn new(max: usize) -> Self {
        EtagCache {
            map: HashMap::new(),
            clock: 0,
            max,
        }
    }

    fn get(&mut self, key: &str) -> Option<(String, String)> {
        self.clock += 1;
        let now = self.clock;
        self.map.get_mut(key).map(|e| {
            e.2 = now;
            (e.0.clone(), e.1.clone())
        })
    }

    fn insert(&mut self, key: String, etag: String, body: String) {
        self.clock += 1;
        if self.map.len() >= self.max && !self.map.contains_key(&key) {
            if let Some(oldest) = self
                .map
                .iter()
                .min_by_key(|(_, e)| e.2)
                .map(|(k, _)| k.clone())
            {
                self.map.remove(&oldest);
            }
        }
        self.map.insert(key, (etag, body, self.clock));
    }
}

/// ETAG_CACHE key: the URL and a fingerprint of the token, so a body fetched
/// with one account is never served on a 304 to another. The token itself is
/// not kept.
fn etag_key(url: &str, token: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    token.hash(&mut h);
    format!("{:016x} {}", h.finish(), url)
}

/// `method {API_BASE}/{path}` with `token`, for callers outside this module
/// (`path` without a leading slash, e.g. `repos/o/r/labels`).
pub(crate) fn rest_api_json(
    method: &str,
    path: &str,
    token: &str,
    body_json: Option<&str>,
    max_time_secs: Option<u32>,
) -> Result<serde_json::Value, String> {
    let url = format!("{}/{}", API_BASE, path);
    let (status, body) = curl_with_status_bounded(
        method,
        &url,
        Some(&bearer_config(token)),
        body_json,
        &["User-Agent: GitWand", "X-GitHub-Api-Version: 2022-11-28"],
        "application/vnd.github+json",
        RequestOpts {
            max_time_secs,
            // A renamed or transferred repository answers a read with a 301
            // to its new name, which the `gh` path follows too. A write is
            // never re-sent to another address.
            follow_redirects: method == "GET",
            ..RequestOpts::default()
        },
    )?;
    if status >= 400 {
        return Err(map_api_error(status, &body));
    }
    parse_json_body(&body)
}

/// [`api_json_cached`] for callers outside this module (`path` without a
/// leading slash).
pub(crate) fn rest_api_json_cached(path: &str, token: &str) -> Result<serde_json::Value, String> {
    api_json_cached(&format!("{}/{}", API_BASE, path), token, None)
}

/// `rest_api_json_cached` bounded at `secs` (curl `--max-time`): a read the
/// form waits on must not hang on a stalled transfer.
pub(crate) fn rest_api_json_cached_within(
    path: &str,
    token: &str,
    secs: u32,
) -> Result<serde_json::Value, String> {
    api_json_cached(&format!("{}/{}", API_BASE, path), token, Some(secs))
}

/// GET a GitHub JSON endpoint with ETag-based conditional requests.
///
/// Sends `If-None-Match` when a cached ETag exists; a `304` serves the cached
/// body without spending rate-limit quota. A `200` refreshes the cache from the
/// response `ETag`. Falls back to a plain fetch when no ETag is returned.
fn api_json_cached(
    url: &str,
    token: &str,
    max_time_secs: Option<u32>,
) -> Result<serde_json::Value, String> {
    let (status, body) = get_cached_raw(url, token, max_time_secs)?;
    if status >= 400 {
        return Err(map_api_error(status, &body));
    }
    parse_json_body(&body)
}

/// A conditional GET (`If-None-Match` from ETAG_CACHE): a 304 costs nothing
/// against the rate limit and answers `(200, cached body)`. Other answers come
/// back as they are; a 2xx with an ETag is cached. The live CI tab polls
/// through this, so a long matrix doesn't drain the hourly budget.
fn get_cached_raw(
    url: &str,
    token: &str,
    max_time_secs: Option<u32>,
) -> Result<(i32, String), String> {
    let cache = ETAG_CACHE.get_or_init(|| Mutex::new(EtagCache::new(ETAG_CACHE_MAX)));
    let key = etag_key(url, token);
    let cached = cache.lock().unwrap().get(&key);

    let auth = bearer_config(token);
    let inm = cached
        .as_ref()
        .map(|(etag, _)| format!("If-None-Match: {}", etag));
    let mut headers: Vec<&str> = vec!["User-Agent: GitWand", "X-GitHub-Api-Version: 2022-11-28"];
    if let Some(h) = &inm {
        headers.push(h);
    }

    let (status, resp_headers, body) = curl_with_headers(
        "GET",
        url,
        Some(auth.as_str()),
        None,
        &headers,
        "application/vnd.github+json",
        max_time_secs,
    )?;

    if status == 304 {
        // Unchanged — serve the cached body. We only send If-None-Match when a
        // cache entry exists, so `cached` is Some here; if it's somehow not,
        // fail loudly rather than silently parsing an empty body as data.
        return match cached {
            Some((_, cached_body)) => Ok((200, cached_body)),
            None => Err(format!(
                "304 Not Modified received for {url} with no cached body"
            )),
        };
    }
    if status < 400 {
        if let Some(etag) = resp_headers.get("etag") {
            if !etag.is_empty() {
                cache
                    .lock()
                    .unwrap()
                    .insert(key, etag.clone(), body.clone());
            }
        }
    }
    Ok((status, body))
}

// ─── JSON field helpers ─────────────────────────────────────────────────────

fn js(v: &serde_json::Value, key: &str) -> String {
    v.get(key)
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string()
}

/// Percent-encode an `owner/repo` slug for use inside a search query value,
/// keeping the `/` separator literal. GitHub.com names only use unreserved
/// characters, but GitHub Enterprise can surface unexpected ones; encoding
/// here avoids a malformed query that would silently return wrong counts.
fn enc_nwo(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}

fn ji(v: &serde_json::Value, key: &str) -> i64 {
    v.get(key).and_then(|x| x.as_i64()).unwrap_or(0)
}

fn jb(v: &serde_json::Value, key: &str) -> bool {
    v.get(key).and_then(|x| x.as_bool()).unwrap_or(false)
}

/// `obj[outer][inner]` as a string.
fn jnested(v: &serde_json::Value, outer: &str, inner: &str) -> String {
    v.get(outer)
        .and_then(|o| o.get(inner))
        .and_then(|s| s.as_str())
        .unwrap_or("")
        .to_string()
}

/// Collect `[{ key: "..." }]` string fields into a Vec.
fn jlogins(v: &serde_json::Value, arr_key: &str, field: &str) -> Vec<String> {
    v.get(arr_key)
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|u| u.get(field).and_then(|s| s.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default()
}

// ─── Mapping ────────────────────────────────────────────────────────────────

/// Translate the REST pull-request object's `auto_merge` field (an object
/// when a merge is queued, `null` otherwise) into the shape
/// `gh_auto_merge_state` expects and is tested against, so both the `gh` CLI
/// path (`git/parse.rs`) and this tokenless REST path funnel through the same
/// mapping function rather than duplicating its logic under a second name.
fn rest_pr_auto_merge_state(pr: &serde_json::Value) -> crate::types::AutoMergeState {
    crate::commands::gh::gh_auto_merge_state(&serde_json::json!({
        "autoMergeRequest": pr.get("auto_merge")
    }))
}

/// Same translation as `rest_pr_auto_merge_state`, for the repository-level
/// setting: REST's `allow_auto_merge` is `autoMergeAllowed` on GitHub's
/// GraphQL `Repository` type, reachable via `gh api graphql` (NOT `gh repo
/// view --json autoMergeAllowed`, which `gh repo view` rejects with "Unknown
/// JSON field").
fn rest_repo_auto_merge_support(repo: &serde_json::Value) -> crate::types::AutoMergeSupport {
    crate::commands::gh::gh_auto_merge_support(&serde_json::json!({
        "autoMergeAllowed": repo.get("allow_auto_merge")
    }))
}

/// Map a GitHub REST pull-request object to `PullRequest`.
fn json_to_pr(pr: &serde_json::Value) -> PullRequest {
    let merged = pr.get("merged_at").map(|m| !m.is_null()).unwrap_or(false);
    let state = if merged {
        "merged".to_string()
    } else {
        js(pr, "state")
    };
    let review_requested = jlogins(pr, "requested_reviewers", "login");
    // REST has no review-decision field (that's GraphQL). Use the requested
    // reviewers as a cheap proxy: GitHub removes a reviewer from this list once
    // they approve, so a non-empty list ⇒ still waiting on review. Lets the PR
    // sidebar flag the PR (yellow dot) without a per-PR roundtrip.
    let review_decision = if !review_requested.is_empty() {
        "REVIEW_REQUIRED".to_string()
    } else {
        String::new()
    };
    PullRequest {
        number: ji(pr, "number"),
        title: js(pr, "title"),
        state,
        author: jnested(pr, "user", "login"),
        branch: jnested(pr, "head", "ref"),
        base: jnested(pr, "base", "ref"),
        draft: jb(pr, "draft"),
        created_at: js(pr, "created_at"),
        updated_at: js(pr, "updated_at"),
        url: js(pr, "html_url"),
        additions: ji(pr, "additions"),
        deletions: ji(pr, "deletions"),
        labels: jlogins(pr, "labels", "name"),
        assignees: jlogins(pr, "assignees", "login"),
        review_requested,
        review_decision,
        merge_state_status: js(pr, "mergeable_state").to_uppercase(),
        checks_rollup: String::new(),
        comment_count: ji(pr, "comments"),
        auto_merge: rest_pr_auto_merge_state(pr),
        cross_repo: rest_pr_cross_repo(pr),
    }
}

/// Whether a REST pull-request object's head is in another repository than its
/// base (a fork's PR). A deleted fork (`head.repo` null) was one too.
fn rest_pr_cross_repo(pr: &serde_json::Value) -> bool {
    let full_name = |side: &str| {
        pr.get(side)
            .and_then(|s| s.get("repo"))
            .and_then(|r| r.get("full_name"))
            .and_then(|n| n.as_str())
            .map(str::to_lowercase)
    };
    match (full_name("head"), full_name("base")) {
        (Some(h), Some(b)) => h != b,
        (None, Some(_)) => pr.get("head").is_some_and(|h| h.get("repo").is_some()),
        _ => false,
    }
}

/// Map a GitHub REST pull-request object to `PullRequestDetail`.
fn json_to_detail(pr: &serde_json::Value) -> PullRequestDetail {
    let merged_at = pr
        .get("merged_at")
        .and_then(|m| m.as_str())
        .unwrap_or("")
        .to_string();
    let merged = !merged_at.is_empty();
    let state = if merged {
        "merged".to_string()
    } else {
        js(pr, "state")
    };
    // GitHub `mergeable`: true / false / null (still computing).
    let mergeable = match pr.get("mergeable").and_then(|m| m.as_bool()) {
        Some(true) => "MERGEABLE".to_string(),
        Some(false) => "CONFLICTING".to_string(),
        None => "UNKNOWN".to_string(),
    };
    PullRequestDetail {
        number: ji(pr, "number"),
        title: js(pr, "title"),
        body: js(pr, "body"),
        state,
        author: jnested(pr, "user", "login"),
        branch: jnested(pr, "head", "ref"),
        base: jnested(pr, "base", "ref"),
        draft: jb(pr, "draft"),
        created_at: js(pr, "created_at"),
        updated_at: js(pr, "updated_at"),
        merged_at,
        url: js(pr, "html_url"),
        additions: ji(pr, "additions"),
        deletions: ji(pr, "deletions"),
        changed_files: ji(pr, "changed_files"),
        comments: ji(pr, "comments"),
        review_comments: ji(pr, "review_comments"),
        labels: jlogins(pr, "labels", "name"),
        reviewers: jlogins(pr, "requested_reviewers", "login"),
        mergeable,
        merge_state_status: js(pr, "mergeable_state").to_uppercase(),
        checks_status: String::new(),
        // Filled in by rest_pr_detail via an explicit repo lookup — the pulls
        // response does not embed `permissions` on the nested base repo.
        can_merge: None,
        head_sha: jnested(pr, "head", "sha"),
        auto_merge: rest_pr_auto_merge_state(pr),
        // Populated by the caller (rest_pr_detail): needs the base repo's own
        // JSON object, which this per-PR payload doesn't embed.
        auto_merge_support: Default::default(),
    }
}

// ─── REST PR workflow ───────────────────────────────────────────────────────

pub(crate) fn rest_current_user(token: &str) -> Result<String, String> {
    let v = api_json("GET", &format!("{}/user", API_BASE), token, None)?;
    let login = v
        .get("login")
        .and_then(|l| l.as_str())
        .unwrap_or("")
        .to_string();
    if login.is_empty() {
        return Err("GitHub returned an empty login for this token.".to_string());
    }
    Ok(login)
}

/// Merged pull requests of `repo`, most recently updated first, from
/// search-API pages of `per_page` starting at `first_page`: `count` of them
/// after skipping `skip`, each read as a pull-request object. Past the search
/// API's 1 000-result window the list ends there.
fn merged_prs_page(
    repo: &str,
    per_page: usize,
    first_page: usize,
    skip: usize,
    count: usize,
    token: &str,
) -> Result<Vec<serde_json::Value>, String> {
    /// The search API serves its first 1 000 results only (422 past them).
    const SEARCH_WINDOW: usize = 1_000;
    let mut numbers: Vec<i64> = Vec::new();
    for n in first_page.. {
        if (n - 1) * per_page >= SEARCH_WINDOW {
            break;
        }
        let v = api_json_cached(
            &format!(
                "{}/search/issues?q=repo:{}+type:pr+is:merged&sort=updated&order=desc&per_page={}&page={}",
                API_BASE,
                enc_nwo(repo),
                per_page,
                n
            ),
            token,
            None,
        )?;
        let items = v
            .get("items")
            .and_then(|i| i.as_array())
            .cloned()
            .unwrap_or_default();
        let short = items.len() < per_page;
        numbers.extend(
            items
                .iter()
                .filter_map(|i| i.get("number").and_then(|x| x.as_i64())),
        );
        if short || numbers.len() >= skip + count {
            break;
        }
    }
    // Only the numbers the slice keeps are read as pull requests, in
    // parallel; one that cannot be read is left out rather than failing the
    // page.
    let wanted: Vec<i64> = numbers.into_iter().skip(skip).take(count).collect();
    Ok(wanted
        .par_iter()
        .filter_map(|num| {
            api_json_cached(
                &format!("{}/repos/{}/pulls/{}", API_BASE, repo, num),
                token,
                None,
            )
            .ok()
        })
        .collect())
}

/// How `rest_list_prs` pages through `offset + limit` PRs: `(per_page,
/// first_page, PRs on the pages skipped before it)`. Up to 100, one page of
/// exactly that size (as before); past 100, pages of 100, starting at the
/// page holding `offset` (the search API pages merged PRs the same way).
fn list_page_plan(offset: usize, limit: usize) -> (usize, usize, usize) {
    let per_page = (offset + limit).clamp(1, 100);
    let first_page = offset / per_page + 1;
    (per_page, first_page, (first_page - 1) * per_page)
}

pub(crate) fn rest_list_prs(
    cwd: &str,
    state: &str,
    limit: i64,
    offset: i64,
    token: &str,
) -> Result<Vec<PullRequest>, String> {
    /// Pages read at most for one list call.
    const LIST_PRS_MAX_PAGES: usize = 10;
    // The base repo, or the fork lookup's error: a list built from origin
    // would show numbers every PR action then resolves in the parent (#262).
    let base = base_owner_repo(cwd, token)?;

    let page = limit.max(1);
    let off = offset.max(0);
    // "merged" is not a native GitHub pulls state — fetch closed and filter.
    let api_state = match state {
        "closed" => "closed",
        "merged" => "closed",
        "all" => "all",
        _ => "open",
    };
    let keep = |pr: &serde_json::Value| {
        state != "merged" || pr.get("merged_at").map(|m| !m.is_null()).unwrap_or(false)
    };

    // Fetch PRs from the base repository (matches `gh pr list` behavior):
    // `offset + limit` kept PRs, then the slice. Up to 100 that is one page of
    // exactly that size (as before); past 100, pages of 100 until enough are
    // kept or the list ends — a single page capped at 100 returned nothing at
    // offset 100 and stopped "load more" there.
    let want = (page + off) as usize;
    let merged = state == "merged";
    let (per_page, first_page, skip_in_pages) = list_page_plan(off as usize, page as usize);
    let mut raw: Vec<serde_json::Value> = Vec::new();
    if merged {
        // Merged PRs come from the search API (`is:merged`, like the count),
        // which pages them directly: closed pages filtered client-side hit a
        // page cap, then an empty page that ended "load more". Each number is
        // then read as a pull request (the enrichment below reads the same
        // URL, so the ETag cache answers it).
        let local_skip = off as usize - skip_in_pages;
        raw = merged_prs_page(
            &base,
            per_page,
            first_page,
            local_skip,
            page as usize,
            token,
        )?;
    }
    for n in first_page..first_page + LIST_PRS_MAX_PAGES {
        if merged {
            break;
        }
        let chunk: Vec<serde_json::Value> = api_json_cached(
            &format!(
                "{}/repos/{}/pulls?state={}&per_page={}&page={}&sort=updated&direction=desc",
                API_BASE, base, api_state, per_page, n
            ),
            token,
            None,
        )?
        .as_array()
        .cloned()
        .unwrap_or_default();
        let short = chunk.len() < per_page;
        raw.extend(chunk);
        if short {
            break;
        }
        if skip_in_pages + raw.iter().filter(|pr| keep(pr)).count() >= want {
            break;
        }
    }
    let mut prs: Vec<PullRequest> = raw.iter().filter(|pr| keep(pr)).map(json_to_pr).collect();
    // `merged` already read only its window.
    let skip = if merged {
        0
    } else {
        (off as usize).saturating_sub(skip_in_pages).min(prs.len())
    };
    prs.drain(..skip);
    prs.truncate(page as usize);

    // The list endpoint omits additions/deletions and returns a null/unknown
    // mergeable_state (GitHub computes both lazily and only exposes them on the
    // per-PR detail endpoint). Both live in the SAME `GET /pulls/{n}` payload, so
    // fetch that endpoint ONCE per PR and pull +/- and mergeable_state out of the
    // one response — issuing two separate requests to the identical URL doubled
    // the per-list request count and was a primary rate-limit contributor.
    //
    // GitHub computes the diff server-side, so +/- is correct for cross-fork PRs
    // whose head branch lives in the contributor's fork — a local `git diff`
    // against `origin/<branch>` would read 0/0 because that ref isn't present
    // locally.
    //
    // The REST list also carries no CI status. Resolve each PR's head SHA from
    // the raw list payload (free — already in hand), then aggregate its
    // check-runs so the sidebar can colour the dot (red = failing, yellow =
    // pending, green = passing). We use the REST check-runs endpoint — not
    // GraphQL `statusCheckRollup` — because fine-grained / GitHub-App tokens can
    // read check-runs but often can't read the GraphQL rollup field, which would
    // silently leave every dot green.
    if !prs.is_empty() {
        let sha_by_num: std::collections::HashMap<i64, String> = raw
            .iter()
            .filter_map(|pr| {
                let n = pr.get("number").and_then(|x| x.as_i64())?;
                Some((n, jnested(pr, "head", "sha")))
            })
            .collect();
        // One rayon task per PR issues at most two requests: the per-PR detail
        // (adds/dels + mergeable_state) and, if a head SHA is known, the
        // check-runs rollup.
        let enrich: std::collections::HashMap<i64, (i64, i64, String, String)> = prs
            .par_iter()
            .map(|pr| {
                let (adds, dels, merge_state) = rest_pr_detail_enrich(&base, pr.number, token)
                    .unwrap_or((pr.additions, pr.deletions, String::new()));
                let sha = sha_by_num.get(&pr.number).map(|s| s.as_str()).unwrap_or("");
                let rollup = if sha.is_empty() {
                    String::new()
                } else {
                    rest_rollup_for_sha(&base, sha, token)
                };
                (pr.number, (adds, dels, rollup, merge_state))
            })
            .collect();
        for pr in &mut prs {
            if let Some((adds, dels, rollup, merge_state)) = enrich.get(&pr.number) {
                pr.additions = *adds;
                pr.deletions = *dels;
                if !rollup.is_empty() {
                    pr.checks_rollup = rollup.clone();
                }
                if !merge_state.is_empty() {
                    pr.merge_state_status = merge_state.clone();
                }
            }
        }
    }
    Ok(prs)
}

/// Pure extraction of `(number, updated_at)` from a REST `GET .../pulls` JSON
/// array already sorted `updated desc` — the first element is the signal.
/// Split out from `rest_pr_freshness_signal` so it's unit-testable without an
/// HTTP call (mirrors `json_to_pr`'s separation of parsing from I/O).
fn top_pr_from_rest_json(raw: &[serde_json::Value]) -> Option<(i64, String)> {
    let top = raw.first()?;
    let updated_at = js(top, "updated_at");
    if updated_at.is_empty() {
        return None;
    }
    Some((ji(top, "number"), updated_at))
}

/// Cheap "has the open-PR list changed?" probe: the single most-recently
/// updated open PR (`per_page=1&sort=updated&direction=desc`, no per-PR
/// enrichment — unlike `rest_list_prs` this never calls the detail/check-runs
/// endpoints) plus the open PR count (`rest_pr_count`, already a single
/// `/search/issues` call). `Ok(None)` means the repo currently has zero open
/// PRs.
pub(crate) fn rest_pr_freshness_signal(
    cwd: &str,
    token: &str,
) -> Result<Option<PrFreshnessSignal>, String> {
    // Same repo, and same failure, as the list.
    let base = base_owner_repo(cwd, token)?;
    let raw: Vec<serde_json::Value> = api_json_cached(
        &format!(
            "{}/repos/{}/pulls?state=open&per_page=1&page=1&sort=updated&direction=desc",
            API_BASE, base
        ),
        token,
        None,
    )?
    .as_array()
    .cloned()
    .unwrap_or_default();
    let (number, updated_at) = match top_pr_from_rest_json(&raw) {
        Some(pair) => pair,
        None => return Ok(None),
    };
    let open_count = rest_pr_count(cwd, "open", token)?;
    Ok(Some(PrFreshnessSignal {
        number,
        updated_at,
        open_count,
    }))
}

/// Aggregate the check-runs of commit `sha` in `repo` ("owner/name") into a
/// single rollup state: `FAILURE` / `PENDING` / `SUCCESS`, or `""` when the
/// commit has no checks configured. Best effort — any HTTP error yields `""`.
///
/// Uses the REST check-runs endpoint (the same one that powers the CI tab's
/// per-check list) rather than GraphQL `statusCheckRollup`, so it keeps working
/// with fine-grained / GitHub-App tokens that can't read the GraphQL field.
fn rest_rollup_for_sha(repo: &str, sha: &str, token: &str) -> String {
    if sha.is_empty() {
        return String::new();
    }
    // per_page=100 like the CI tab's own fetch: a big matrix must not look
    // finished on its first 30 runs.
    let url = format!(
        "{}/repos/{}/commits/{}/check-runs?per_page=100",
        API_BASE, repo, sha
    );
    let v = match api_json_cached(&url, token, None) {
        Ok(v) => v,
        Err(_) => return String::new(),
    };
    let runs = v
        .get("check_runs")
        .and_then(|r| r.as_array())
        .cloned()
        .unwrap_or_default();
    rollup_from_check_runs(&runs)
}

/// Fetch a single PR's detail once and extract the three fields the list view
/// enriches lazily: `(additions, deletions, mergeable_state)`. All three live in
/// the same `GET /pulls/{n}` payload — fetching it once instead of once per field
/// halves the per-list request count.
///
/// `mergeable_state` is uppercased and normalised: an empty or `"unknown"` value
/// (GitHub hasn't computed it yet) collapses to `""`. Additions/deletions are
/// correct even for cross-fork PRs since GitHub computes the diff server-side.
/// Best effort — returns `None` on any error so the row keeps its current values.
fn rest_pr_detail_enrich(repo: &str, number: i64, token: &str) -> Option<(i64, i64, String)> {
    let url = format!("{}/repos/{}/pulls/{}", API_BASE, repo, number);
    let v = api_json_cached(&url, token, None).ok()?;
    let state = js(&v, "mergeable_state").to_uppercase();
    let merge_state = if state.is_empty() || state == "UNKNOWN" {
        String::new()
    } else {
        state
    };
    Some((ji(&v, "additions"), ji(&v, "deletions"), merge_state))
}

/// Reduce a set of check-run objects to one rollup state.
/// Precedence: any failure ⇒ `FAILURE`, else any still-running ⇒ `PENDING`,
/// else `SUCCESS`. Empty input ⇒ `""`.
fn rollup_from_check_runs(runs: &[serde_json::Value]) -> String {
    if runs.is_empty() {
        return String::new();
    }
    let mut pending = false;
    for run in runs {
        // `status`: QUEUED / IN_PROGRESS / COMPLETED.
        // `conclusion`: only meaningful once COMPLETED.
        if js(run, "status").to_uppercase() != "COMPLETED" {
            pending = true;
            continue;
        }
        match js(run, "conclusion").to_uppercase().as_str() {
            "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
            | "STALE" => return "FAILURE".to_string(),
            "SUCCESS" | "NEUTRAL" | "SKIPPED" => {}
            _ => pending = true,
        }
    }
    if pending {
        "PENDING".to_string()
    } else {
        "SUCCESS".to_string()
    }
}

/// `git diff --numstat origin/base...origin/head` → (additions, deletions).
/// Returns zeros when the refs aren't available locally.
pub(crate) fn diff_numstat(cwd: &str, head: &str, base: &str) -> (i64, i64) {
    if head.is_empty() || base.is_empty() {
        return (0, 0);
    }
    let range = format!("origin/{}...origin/{}", base, head);
    let out = match hidden_cmd("git")
        .args(PATCH_CONFIG)
        .args(["diff", "--numstat", "--no-textconv"])
        .args(PATCH_FLAGS)
        .arg(&range)
        .current_dir(cwd)
        .output()
    {
        Ok(o) if o.status.success() => o,
        _ => return (0, 0),
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let (mut adds, mut dels) = (0i64, 0i64);
    for line in text.lines() {
        let mut cols = line.split('\t');
        adds += cols.next().unwrap_or("").parse::<i64>().unwrap_or(0);
        dels += cols.next().unwrap_or("").parse::<i64>().unwrap_or(0);
    }
    (adds, dels)
}

/// Fetch PR `number` from the base repo — the fork parent for a fork, else
/// `origin` — and return that `owner/repo` alongside its JSON, so callers
/// issue follow-up requests against the same repo. Every PR read and
/// comment/review write goes through here.
///
/// Every number the app acts on comes from the base repo: the PR list
/// (`rest_list_prs`) and a branch's PR (`rest_branch_pr`); a PR created into
/// the fork itself only shows its number in the success message (the list
/// then reloads from the base repo). Asking
/// `origin` would read, or write on, the fork's own same-numbered PR (#262),
/// so it is not asked at all — as the `gh` commands, which name the base repo
/// (`gh_base_repo`, #300). A failed fork lookup is an error, never a guess,
/// and every other refusal (an OAuth App restriction included) reaches
/// `rest_attempt` as is.
fn get_pr_json(cwd: &str, number: i64, token: &str) -> Result<(String, serde_json::Value), String> {
    let repo = base_repo_of(&rest_fork_info(cwd, token)?);
    // Conditional: the live CI tab reads the PR's head on every poll.
    let (st, body) = get_cached_raw(
        &format!("{}/repos/{}/pulls/{}", API_BASE, repo, number),
        token,
        None,
    )?;
    if st >= 400 {
        return Err(format!(
            "{} (fetching PR #{})",
            map_api_error(st, &body),
            number
        ));
    }
    let v = serde_json::from_str(body.trim()).map_err(|e| format!("parse PR: {}", e))?;
    Ok((repo, v))
}

pub(crate) fn rest_pr_count(cwd: &str, state: &str, token: &str) -> Result<i64, String> {
    // Same repo, and same failure, as the list.
    let base = base_owner_repo(cwd, token)?;
    let qualifier = match state.to_lowercase().as_str() {
        "closed" => "+state:closed",
        "merged" => "+is:merged",
        "all" => "",
        _ => "+state:open",
    };
    // /search/issues returns total_count without expanding every item.
    let url = format!(
        "{}/search/issues?q=repo:{}+type:pr{}&per_page=1",
        API_BASE,
        enc_nwo(&base),
        qualifier
    );
    let v = api_json("GET", &url, token, None)?;
    Ok(v.get("total_count").and_then(|c| c.as_i64()).unwrap_or(0))
}

pub(crate) fn rest_pr_detail(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<PullRequestDetail, String> {
    let (repo, v) = get_pr_json(cwd, number, token)?;
    let mut detail = json_to_detail(&v);
    // The REST PR object carries no CI status; aggregate the head commit's
    // check-runs so the CI tab can colour itself (red / yellow / green).
    let sha = jnested(&v, "head", "sha");
    detail.checks_status = rest_rollup_for_sha(&repo, &sha, token);
    // The nested `base.repo` in a pulls response omits the `permissions` block
    // (and `allow_auto_merge`): only the top-level repo endpoint returns
    // them. `repo` is the *base* repo (upstream for a fork), so this checks
    // merge rights and the auto-merge setting on the right side.
    let (can_push, auto_merge_support) = rest_repo_can_push_and_auto_merge_support(&repo, token);
    if let Some(cm) = can_push {
        detail.can_merge = Some(cm);
    }
    detail.auto_merge_support = auto_merge_support;
    Ok(detail)
}

/// Whether the authenticated user has push (= merge) access to `repo`
/// (`owner/name`), and whether the repo allows forge-side auto-merge, both
/// read off the single `GET /repos/{repo}` response so the auto-merge check
/// doesn't cost a second round trip per PR detail open. `can_merge` is `None`
/// on any failure so the UI falls back to error-only gating; auto-merge
/// support fails closed to "unsupported" on the same failure.
fn rest_repo_can_push_and_auto_merge_support(
    repo: &str,
    token: &str,
) -> (Option<bool>, crate::types::AutoMergeSupport) {
    let url = format!("{}/repos/{}", API_BASE, repo);
    let v = match api_json("GET", &url, token, None) {
        Ok(v) => v,
        Err(_) => return (None, rest_repo_auto_merge_support(&serde_json::Value::Null)),
    };
    let can_push = v
        .get("permissions")
        .and_then(|p| p.get("push"))
        .and_then(|b| b.as_bool());
    (can_push, rest_repo_auto_merge_support(&v))
}

pub(crate) fn rest_pr_diff(cwd: &str, number: i64, token: &str) -> Result<String, String> {
    // Resolve which repo the PR lives in (origin or upstream parent), then fetch
    // its diff from there.
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let url = format!("{}/repos/{}/pulls/{}", API_BASE, repo, number);
    let (status, body) = curl_raw(
        "GET",
        &url,
        Some(token),
        None,
        "application/vnd.github.v3.diff",
    )?;
    if status >= 400 {
        return Err(format!("GitHub diff failed (HTTP {})", status));
    }
    Ok(body)
}

pub(crate) fn rest_pr_checks(cwd: &str, number: i64, token: &str) -> Result<Vec<CICheck>, String> {
    // Resolve repo + head SHA, then list check-runs for that commit.
    let (repo, pr) = get_pr_json(cwd, number, token)?;
    let sha = jnested(&pr, "head", "sha");
    if sha.is_empty() {
        return Ok(Vec::new());
    }
    // per_page=100 like the gh path and the dev-server: the default 30 would
    // let a big matrix look finished while its later runs still go.
    let url = format!(
        "{}/repos/{}/commits/{}/check-runs?per_page=100",
        API_BASE, repo, sha
    );
    // A commit with no checks answers 200 with an empty list; an error is a
    // failed fetch, and the CI tab must be able to tell the two apart (it
    // keeps a running list on screen through a failure, but not through "none").
    // A token that may not read checks (403/404) just has none to show.
    let v = match api_json_cached(&url, token, None) {
        Ok(v) => v,
        Err(e) if checks_unavailable(&e) => return Ok(Vec::new()),
        Err(e) => return Err(e),
    };
    let runs = v
        .get("check_runs")
        .and_then(|r| r.as_array())
        .cloned()
        .unwrap_or_default();
    let checks = runs
        .iter()
        .map(|run| CICheck {
            name: js(run, "name"),
            state: js(run, "status"),
            conclusion: js(run, "conclusion"),
            details_url: js(run, "html_url"),
            commit_sha: sha.clone(),
        })
        .collect();
    Ok(checks)
}

pub(crate) fn rest_pr_files(cwd: &str, number: i64, token: &str) -> Result<Vec<String>, String> {
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let url = format!(
        "{}/repos/{}/pulls/{}/files?per_page=100",
        API_BASE, repo, number
    );
    let v = api_json("GET", &url, token, None)?;
    let files = v
        .as_array()
        .map(|arr| {
            arr.iter()
                .map(|f| js(f, "filename"))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    Ok(files)
}

/// List branch names (heads) for the repo via the REST API (tokenless path).
/// Paginated at 100/page, deduped, case-insensitively sorted.
pub(crate) fn rest_branches(cwd: &str, token: &str) -> Result<Vec<String>, String> {
    let (owner, repo) = owner_repo(cwd)?;
    let mut names: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    for page in 1..=10 {
        let url = format!(
            "{}/repos/{}/{}/branches?per_page=100&page={}",
            API_BASE, owner, repo, page
        );
        let v = api_json("GET", &url, token, None)?;
        let arr = match v.as_array() {
            Some(a) if !a.is_empty() => a,
            _ => break,
        };
        let count = arr.len();
        for b in arr {
            let name = js(b, "name");
            if name.is_empty() || !seen.insert(name.clone()) {
                continue;
            }
            names.push(name);
        }
        if count < 100 {
            break;
        }
    }
    names.sort_by_key(|a| a.to_lowercase());
    Ok(names)
}

/// Map a GitHub comment object to the snake_case shape the frontend
/// `PrReviewComment` interface expects. `issue_level` flags conversation
/// comments (not anchored to a diff line) so their path/line fields are nulled.
pub(crate) fn map_comment(c: &serde_json::Value, issue_level: bool) -> serde_json::Value {
    use serde_json::Value;
    let side = {
        let s = js(c, "side");
        if s.is_empty() {
            "RIGHT".to_string()
        } else {
            s
        }
    };
    serde_json::json!({
        "id": ji(c, "id"),
        "body": js(c, "body"),
        "author": jnested(c, "user", "login"),
        "created_at": js(c, "created_at"),
        "updated_at": js(c, "updated_at"),
        "path": if issue_level { String::new() } else { js(c, "path") },
        "line": if issue_level { Value::Null } else { c.get("line").cloned().unwrap_or(Value::Null) },
        "original_line": if issue_level { Value::Null } else { c.get("original_line").cloned().unwrap_or(Value::Null) },
        "side": if issue_level { "RIGHT".to_string() } else { side },
        "start_line": if issue_level { Value::Null } else { c.get("start_line").cloned().unwrap_or(Value::Null) },
        "start_side": if issue_level { Value::Null } else { c.get("start_side").cloned().unwrap_or(Value::Null) },
        "in_reply_to_id": if issue_level { Value::Null } else { c.get("in_reply_to_id").cloned().unwrap_or(Value::Null) },
        "diff_hunk": if issue_level { String::new() } else { js(c, "diff_hunk") },
        "url": js(c, "html_url"),
    })
}

/// Map a JSON array of GitHub comments into frontend `PrReviewComment` shape.
pub(crate) fn map_comments(v: &serde_json::Value, issue_level: bool) -> Vec<serde_json::Value> {
    v.as_array()
        .map(|arr| arr.iter().map(|c| map_comment(c, issue_level)).collect())
        .unwrap_or_default()
}

/// List inline review comments (anchored to diff lines) for a PR (REST).
pub(crate) fn rest_pr_comments(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let url = format!(
        "{}/repos/{}/pulls/{}/comments?per_page=100",
        API_BASE, repo, number
    );
    let v = api_json("GET", &url, token, None)?;
    Ok(map_comments(&v, false))
}

/// List issue-level (conversation) comments for a PR (REST).
pub(crate) fn rest_pr_issue_comments(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let url = format!(
        "{}/repos/{}/issues/{}/comments?per_page=100",
        API_BASE, repo, number
    );
    let v = api_json("GET", &url, token, None)?;
    Ok(map_comments(&v, true))
}

/// Create an inline review comment, or a reply when `params.in_reply_to_id`
/// is set. `params` is the frontend `CreatePrCommentParams` object; a new
/// thread is anchored to the PR head commit, as GitHub requires.
pub(crate) fn rest_pr_create_comment(
    cwd: &str,
    number: i64,
    params: &serde_json::Value,
    token: &str,
) -> Result<serde_json::Value, String> {
    let (repo, pr) = get_pr_json(cwd, number, token)?;
    let body = js(params, "body");
    if body.trim().is_empty() {
        return Err("Comment body is empty".to_string());
    }
    // REST names the reply target `in_reply_to`, not `in_reply_to_id`.
    let payload = match params.get("in_reply_to_id").and_then(|v| v.as_i64()) {
        Some(reply_to) => serde_json::json!({ "body": body, "in_reply_to": reply_to }),
        None => {
            let mut p = serde_json::json!({
                "body": body,
                "commit_id": jnested(&pr, "head", "sha"),
                "path": js(params, "path"),
                "line": params.get("line").and_then(|v| v.as_i64()).unwrap_or(1),
                "side": params.get("side").and_then(|v| v.as_str()).unwrap_or("RIGHT"),
            });
            if let Some(start) = params.get("start_line").and_then(|v| v.as_i64()) {
                p["start_line"] = start.into();
                p["start_side"] = params
                    .get("start_side")
                    .and_then(|v| v.as_str())
                    .unwrap_or("RIGHT")
                    .into();
            }
            p
        }
    };
    let url = format!("{}/repos/{}/pulls/{}/comments", API_BASE, repo, number);
    let v = api_json("POST", &url, token, Some(&payload.to_string()))?;
    Ok(map_comment(&v, false))
}

/// Edit the body of an inline review comment.
pub(crate) fn rest_pr_update_comment(
    cwd: &str,
    number: i64,
    comment_id: i64,
    body: &str,
    token: &str,
) -> Result<(), String> {
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let url = format!("{}/repos/{}/pulls/comments/{}", API_BASE, repo, comment_id);
    let payload = serde_json::json!({ "body": body });
    api_json("PATCH", &url, token, Some(&payload.to_string()))?;
    Ok(())
}

/// Delete an inline review comment.
pub(crate) fn rest_pr_delete_comment(
    cwd: &str,
    number: i64,
    comment_id: i64,
    token: &str,
) -> Result<(), String> {
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let url = format!("{}/repos/{}/pulls/comments/{}", API_BASE, repo, comment_id);
    api_json("DELETE", &url, token, None)?;
    Ok(())
}

// ─── Issues (REST) ───────────────────────────────────────────────────────────
//
// Issues live in `origin` (they are never cross-fork like PRs), so the `nwo` is
// always the origin's owner/repo — no upstream fallback needed.

/// Map a GitHub REST issue object into the `IssueDetail` IPC shape.
fn json_to_issue_detail(v: &serde_json::Value) -> IssueDetail {
    let assignees = v
        .get("assignees")
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .map(|u| js(u, "login"))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let labels = v
        .get("labels")
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .map(|l| js(l, "name"))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    // `milestone` is null when unset — js() on a non-object yields "".
    let milestone = v
        .get("milestone")
        .map(|m| js(m, "title"))
        .unwrap_or_default();
    IssueDetail {
        number: ji(v, "number"),
        title: js(v, "title"),
        body: js(v, "body"),
        state: js(v, "state"),
        author: jnested(v, "user", "login"),
        assignees,
        labels,
        url: js(v, "html_url"),
        created_at: js(v, "created_at"),
        updated_at: js(v, "updated_at"),
        milestone,
        comments: ji(v, "comments"),
    }
}

/// Fetch a single issue's detail (REST).
pub(crate) fn rest_issue_detail(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<IssueDetail, String> {
    let (owner, repo) = owner_repo(cwd)?;
    let url = format!("{}/repos/{}/{}/issues/{}", API_BASE, owner, repo, number);
    let v = api_json("GET", &url, token, None)?;
    Ok(json_to_issue_detail(&v))
}

/// Map a GitHub REST issue object into the lightweight `Issue` list IPC shape
/// (no body / comment-count — that's `IssueDetail`).
fn json_to_issue(v: &serde_json::Value) -> Issue {
    let assignees = v
        .get("assignees")
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .map(|u| js(u, "login"))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let labels = v
        .get("labels")
        .and_then(|a| a.as_array())
        .map(|arr| {
            arr.iter()
                .map(|l| js(l, "name"))
                .filter(|s| !s.is_empty())
                .collect()
        })
        .unwrap_or_default();
    let milestone = v
        .get("milestone")
        .map(|m| js(m, "title"))
        .unwrap_or_default();
    Issue {
        number: ji(v, "number"),
        title: js(v, "title"),
        state: js(v, "state"),
        author: jnested(v, "user", "login"),
        assignees,
        labels,
        url: js(v, "html_url"),
        created_at: js(v, "created_at"),
        updated_at: js(v, "updated_at"),
        milestone,
    }
}

/// List a repo's open issues (REST), mirroring `gh issue list`'s `--state open`
/// behaviour and its `assigned` / `created` / `mentioned` filters.
///
/// `me` is the authenticated login, required for the filtered modes; pass `""`
/// for the unfiltered list (or when the login could not be resolved — the
/// filter then degrades to "all open" rather than returning nothing).
///
/// The REST `/issues` endpoint returns pull requests as issues (each carries a
/// `pull_request` key); we drop those so the Launchpad's Issues tab matches
/// `gh issue list`, which never includes PRs.
pub(crate) fn rest_list_issues(
    cwd: &str,
    filter: &str,
    me: &str,
    limit: i64,
    token: &str,
) -> Result<Vec<Issue>, String> {
    let (owner, repo) = owner_repo(cwd)?;
    let per_page = limit.clamp(1, 100);
    let mut url = format!(
        "{}/repos/{}/{}/issues?state=open&per_page={}&sort=updated&direction=desc",
        API_BASE, owner, repo, per_page
    );
    if !me.is_empty() {
        match filter {
            "assigned" => url.push_str(&format!("&assignee={}", me)),
            "created" => url.push_str(&format!("&creator={}", me)),
            "mentioned" => url.push_str(&format!("&mentioned={}", me)),
            _ => {}
        }
    }
    let raw = api_json("GET", &url, token, None)?
        .as_array()
        .cloned()
        .unwrap_or_default();
    let issues = raw
        .iter()
        .filter(|v| v.get("pull_request").is_none())
        .map(json_to_issue)
        .collect();
    Ok(issues)
}

/// List conversation comments for an issue (REST).
pub(crate) fn rest_issue_comments(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let (owner, repo) = owner_repo(cwd)?;
    let url = format!(
        "{}/repos/{}/{}/issues/{}/comments?per_page=100",
        API_BASE, owner, repo, number
    );
    let v = api_json("GET", &url, token, None)?;
    Ok(map_comments(&v, true))
}

/// Add a comment to an issue (REST). Returns the created comment, mapped.
pub(crate) fn rest_issue_add_comment(
    cwd: &str,
    number: i64,
    body: &str,
    token: &str,
) -> Result<serde_json::Value, String> {
    let (owner, repo) = owner_repo(cwd)?;
    let url = format!(
        "{}/repos/{}/{}/issues/{}/comments",
        API_BASE, owner, repo, number
    );
    let payload = serde_json::json!({ "body": body });
    let v = api_json("POST", &url, token, Some(&payload.to_string()))?;
    Ok(map_comment(&v, true))
}

/// Comment on the conversation of PR `number` (REST), in the repo the PR
/// lives in (`get_pr_json`: the base repo). Returns the created comment.
pub(crate) fn rest_pr_add_conversation_comment(
    cwd: &str,
    number: i64,
    body: &str,
    token: &str,
) -> Result<serde_json::Value, String> {
    let (repo, _) = get_pr_json(cwd, number, token)?;
    let url = format!("{}/repos/{}/issues/{}/comments", API_BASE, repo, number);
    let payload = serde_json::json!({ "body": body });
    let v = api_json("POST", &url, token, Some(&payload.to_string()))?;
    Ok(map_comment(&v, true))
}

/// Close or reopen an issue (REST). `state` is "closed" or "open".
pub(crate) fn rest_issue_set_state(
    cwd: &str,
    number: i64,
    state: &str,
    token: &str,
) -> Result<(), String> {
    let (owner, repo) = owner_repo(cwd)?;
    let url = format!("{}/repos/{}/{}/issues/{}", API_BASE, owner, repo, number);
    let payload = serde_json::json!({ "state": state });
    api_json("PATCH", &url, token, Some(&payload.to_string()))?;
    Ok(())
}

/// Map a GitHub review object to the snake_case shape the frontend `PrReview`
/// interface expects.
pub(crate) fn map_review(r: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "id": ji(r, "id"),
        "state": js(r, "state"),
        "body": js(r, "body"),
        "user": {
            "login": jnested(r, "user", "login"),
            "avatar_url": jnested(r, "user", "avatar_url"),
        },
        "submitted_at": js(r, "submitted_at"),
        "html_url": js(r, "html_url"),
    })
}

/// Map a JSON array of GitHub reviews into frontend `PrReview` shape.
pub(crate) fn map_reviews(v: &serde_json::Value) -> Vec<serde_json::Value> {
    v.as_array()
        .map(|arr| arr.iter().map(map_review).collect())
        .unwrap_or_default()
}

/// List submitted reviews for a PR (REST).
pub(crate) fn rest_pr_reviews(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let url = format!(
        "{}/repos/{}/pulls/{}/reviews?per_page=100",
        API_BASE, repo, number
    );
    let v = api_json("GET", &url, token, None)?;
    Ok(map_reviews(&v))
}

/// Process-lifetime cache of a repo's fork relationship, keyed by origin
/// `owner/repo`. The fork status of a repo doesn't change during a session, yet
/// `base_owner_repo` resolves it on every PR-list refresh and `get_pr_json` on every PR read or write, the live CI poll included — so
/// without this the poller spent one `GET /repos/{o}/{r}` per tick for a value
/// that never moves (same lifetime model as `GIT_DIR_CACHE`).
static FORK_INFO_CACHE: OnceLock<Mutex<HashMap<String, ForkInfo>>> = OnceLock::new();

/// Resolve the current repo's fork relationship (REST), cached per session.
pub(crate) fn rest_fork_info(cwd: &str, token: &str) -> Result<ForkInfo, String> {
    let (owner, repo) = owner_repo(cwd)?;
    let origin = format!("{}/{}", owner, repo);

    let cache = FORK_INFO_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(cached) = cache.lock().unwrap().get(&origin) {
        return Ok(cached.clone());
    }

    let info = api_json(
        "GET",
        &format!("{}/repos/{}/{}", API_BASE, owner, repo),
        token,
        None,
    )?;
    let is_fork = info.get("fork").and_then(|f| f.as_bool()).unwrap_or(false);
    let parent = info
        .get("parent")
        .and_then(|p| p.get("full_name"))
        .and_then(|n| n.as_str())
        .unwrap_or("")
        .to_string();
    let fi = ForkInfo {
        is_fork,
        origin: origin.clone(),
        parent,
    };
    cache.lock().unwrap().insert(origin, fi.clone());
    Ok(fi)
}

/// The canonical base `owner/repo` for PRs. For a fork, this is the upstream
/// parent. For a regular repo, it's the repo itself.
pub(crate) fn base_owner_repo(cwd: &str, token: &str) -> Result<String, String> {
    let fi = rest_fork_info(cwd, token)?;
    Ok(base_repo_of(&fi))
}

/// The base repo a `ForkInfo` points at: the upstream parent for a fork, the
/// origin otherwise.
fn base_repo_of(fi: &ForkInfo) -> String {
    if fi.is_fork && !fi.parent.is_empty() {
        fi.parent.clone()
    } else {
        fi.origin.clone()
    }
}

/// `get_pr_json`, for the write actions (merge, ready, auto-merge, reviewers):
/// the base repo, or the fork lookup's error — never a guess at origin.
fn get_base_pr_json(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<(String, serde_json::Value), String> {
    get_pr_json(cwd, number, token)
}

// Bundling these into a params struct is a real API-shape decision (one
// caller today, but the sibling `azure.rs`/`bitbucket.rs` "create PR"
// helpers share this exact parameter list) — deferred rather than done as
// a drive-by in a chore(ci) PR. See PR1 clippy cleanup notes.
#[allow(clippy::too_many_arguments)]
pub(crate) fn rest_create_pr(
    cwd: &str,
    title: String,
    body: String,
    base: String,
    base_repo: Option<String>,
    draft: bool,
    reviewers: Option<Vec<String>>,
    token: &str,
) -> Result<PullRequest, String> {
    let (owner, repo) = owner_repo(cwd)?;
    let head_branch = current_branch(cwd)?;
    let origin = format!("{}/{}", owner, repo);

    // Target repo: caller-supplied (cross-fork) or origin. A cross-fork PR must
    // qualify the head ref as "fork-owner:branch".
    let target = match base_repo {
        Some(r) if !r.trim().is_empty() => r.trim().to_string(),
        _ => origin.clone(),
    };
    let is_cross = target != origin;
    let head = if is_cross {
        format!("{}:{}", owner, head_branch)
    } else {
        head_branch
    };

    // Resolve base from the *target* repo's default branch when left empty.
    let base = if base.is_empty() {
        let repo_info = api_json(
            "GET",
            &format!("{}/repos/{}", API_BASE, target),
            token,
            None,
        )?;
        let default = js(&repo_info, "default_branch");
        if default.is_empty() {
            "main".to_string()
        } else {
            default
        }
    } else {
        base
    };

    let payload = serde_json::json!({
        "title": title,
        "head": head,
        "base": base,
        "body": body,
        "draft": draft,
    });
    let url = format!("{}/repos/{}/pulls", API_BASE, target);
    let created = api_json("POST", &url, token, Some(&payload.to_string()))?;
    let number = ji(&created, "number");

    // Best-effort reviewer request — never fail PR creation if this errors.
    if let Some(revs) = reviewers {
        let cleaned: Vec<String> = revs
            .into_iter()
            .map(|r| r.trim().trim_start_matches('@').to_string())
            .filter(|r| !r.is_empty())
            .collect();
        if !cleaned.is_empty() && number > 0 {
            let rev_payload = serde_json::json!({ "reviewers": cleaned });
            let rev_url = format!(
                "{}/repos/{}/pulls/{}/requested_reviewers",
                API_BASE, target, number
            );
            let _ = api_json("POST", &rev_url, token, Some(&rev_payload.to_string()));
        }
    }

    Ok(json_to_pr(&created))
}

/// The body of `PUT .../merge`. `sha` makes GitHub refuse (409) a PR whose
/// head is no longer that commit.
fn rest_merge_payload(method: &str, pin: Option<&str>) -> serde_json::Value {
    let merge_method = match method {
        "squash" => "squash",
        "rebase" => "rebase",
        _ => "merge",
    };
    let mut payload = serde_json::json!({ "merge_method": merge_method });
    if let Some(sha) = pin {
        payload["sha"] = serde_json::Value::String(sha.to_string());
    }
    payload
}

pub(crate) fn rest_merge_pr(
    cwd: &str,
    number: i64,
    method: &str,
    pin: Option<&str>,
    keep_branch: bool,
    token: &str,
) -> Result<(), String> {
    // Resolve the base repo (where the merge happens) and the head branch.
    let (repo, pr) = get_base_pr_json(cwd, number, token)?;
    let cleanup = if keep_branch {
        None
    } else {
        head_branch_to_delete(&pr)
    };

    let payload = rest_merge_payload(method, pin);
    let url = format!("{}/repos/{}/pulls/{}/merge", API_BASE, repo, number);
    api_json("PUT", &url, token, Some(&payload.to_string()))?;

    // Best-effort branch deletion (mirrors `gh pr merge --delete-branch`,
    // which leaves a fork PR's branch alone).
    if let Some((head_repo, branch)) = cleanup {
        let ref_url = format!("{}/repos/{}/git/refs/heads/{}", API_BASE, head_repo, branch);
        let _ = api_json("DELETE", &ref_url, token, None);
    }
    Ok(())
}

/// The `(repo, branch)` whose ref a post-merge cleanup should delete.
///
/// Only a same-repo PR is cleaned up, like `gh pr merge --delete-branch`.
/// A fork PR's head branch lives in the fork: deleting `head.ref` in the
/// base repo would remove an unrelated upstream branch that shares its name,
/// and deleting it in the fork would remove a contributor's branch whenever
/// the token can push there. `head.repo` is null when the fork was deleted.
fn head_branch_to_delete(pr: &serde_json::Value) -> Option<(String, String)> {
    let full_name = |side: &str| {
        pr.get(side)
            .and_then(|h| h.get("repo"))
            .and_then(|r| r.get("full_name"))
            .and_then(|n| n.as_str())
            .unwrap_or("")
            .to_string()
    };
    let branch = jnested(pr, "head", "ref");
    let head_repo = full_name("head");
    if branch.is_empty() || head_repo.is_empty() || head_repo != full_name("base") {
        return None;
    }
    Some((head_repo.to_string(), branch))
}

/// Dismiss a submitted review (B4, v3.6.0).
pub(crate) fn rest_dismiss_review(
    cwd: &str,
    number: i64,
    review_id: i64,
    message: &str,
    token: &str,
) -> Result<(), String> {
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let url = format!(
        "{}/repos/{}/pulls/{}/reviews/{}/dismissals",
        API_BASE, repo, number, review_id
    );
    let payload = serde_json::json!({ "message": message, "event": "DISMISS" });
    api_json("PUT", &url, token, Some(&payload.to_string()))?;
    Ok(())
}

/// List a PR's review threads (GraphQL-only: REST has no thread concept).
/// Each entry maps the REST id of the comment that opened the thread to the
/// thread's node id and resolution state:
/// `{ thread_id, root_comment_id, resolved }`.
pub(crate) fn gql_pr_review_threads(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let (repo, _pr) = get_pr_json(cwd, number, token)?;
    let (owner, name) = repo
        .split_once('/')
        .ok_or_else(|| format!("Invalid repo slug: {}", repo))?;
    let query = "query($owner: String!, $name: String!, $n: Int!, $after: String) { repository(owner: $owner, name: $name) { pullRequest(number: $n) { reviewThreads(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { id isResolved comments(first: 1) { nodes { databaseId } } } } } } }";
    let mut out = Vec::new();
    let mut after = serde_json::Value::Null;
    // 20 pages × 100 threads — far beyond any reviewable PR; bounds a runaway loop.
    for _ in 0..20 {
        let v = graphql(
            token,
            query,
            serde_json::json!({ "owner": owner, "name": name, "n": number, "after": after }),
        )?;
        let threads = v
            .pointer("/data/repository/pullRequest/reviewThreads")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        for t in threads
            .get("nodes")
            .and_then(|n| n.as_array())
            .into_iter()
            .flatten()
        {
            let Some(root) = t
                .pointer("/comments/nodes/0/databaseId")
                .and_then(|x| x.as_i64())
            else {
                continue;
            };
            out.push(serde_json::json!({
                "thread_id": js(t, "id"),
                "root_comment_id": root,
                "resolved": t.get("isResolved").and_then(|b| b.as_bool()).unwrap_or(false),
            }));
        }
        let has_next = threads
            .pointer("/pageInfo/hasNextPage")
            .and_then(|b| b.as_bool())
            .unwrap_or(false);
        if !has_next {
            break;
        }
        after = threads
            .pointer("/pageInfo/endCursor")
            .cloned()
            .unwrap_or(serde_json::Value::Null);
    }
    Ok(out)
}

/// Resolve or unresolve a PR review thread by its GraphQL node id.
pub(crate) fn gql_set_review_thread_resolved(
    thread_id: &str,
    resolved: bool,
    token: &str,
) -> Result<(), String> {
    let query = if resolved {
        "mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }"
    } else {
        "mutation($id: ID!) { unresolveReviewThread(input: { threadId: $id }) { thread { id } } }"
    };
    graphql(token, query, serde_json::json!({ "id": thread_id }))?;
    Ok(())
}

/// Request reviewers on an existing PR (B4, v3.6.0).
pub(crate) fn rest_request_reviewers(
    cwd: &str,
    number: i64,
    logins: &[String],
    token: &str,
) -> Result<(), String> {
    let (repo, _pr) = get_base_pr_json(cwd, number, token)?;
    let url = format!(
        "{}/repos/{}/pulls/{}/requested_reviewers",
        API_BASE, repo, number
    );
    let payload = serde_json::json!({ "reviewers": logins });
    api_json("POST", &url, token, Some(&payload.to_string()))?;
    Ok(())
}

pub(crate) fn rest_pr_ready(cwd: &str, number: i64, token: &str) -> Result<(), String> {
    // Draft→ready is GraphQL-only; resolve the PR node_id first, from the base
    // repo the PR list shows (not origin: a fork may have a same-numbered PR).
    let (_repo, pr) = get_base_pr_json(cwd, number, token)?;
    let node_id = js(&pr, "node_id");
    if node_id.is_empty() {
        return Err("Could not resolve PR node_id for ready conversion.".to_string());
    }
    // Pass node_id as a GraphQL variable instead of interpolating it into the
    // query string, so a value with quotes/backslashes can never break out of
    // the mutation (node IDs are opaque API-supplied values — treat as untrusted).
    let query = "mutation($id: ID!) { markPullRequestReadyForReview(input: { pullRequestId: $id }) { pullRequest { isDraft } } }";
    graphql(token, query, serde_json::json!({ "id": node_id }))?;
    Ok(())
}

/// Edit a PR's title and/or body.
///
/// The PR number refers to the list the user is looking at, and `rest_list_prs`
/// lists the *base* repo (the upstream for a fork). Resolve the repo the same
/// way as every PR action (`get_pr_json`): the base repo, never origin, which
/// would patch the fork's own PR of the same number.
pub(crate) fn rest_pr_edit(
    cwd: &str,
    number: i64,
    title: &Option<String>,
    body: &Option<String>,
    token: &str,
) -> Result<(), String> {
    let payload = super::pr_edit::edit_payload(title, body, "body")?;
    // The number comes from the base repo's list: that repo, or the fork
    // lookup's error.
    let repo = base_owner_repo(cwd, token)?;
    let url = format!("{}/repos/{}/pulls/{}", API_BASE, repo, number);
    api_json("PATCH", &url, token, Some(&payload.to_string()))?;
    Ok(())
}

/// Map one REST pull-request object to a [`BranchPr`] (`None` without a
/// number). `merged_at` is `null` for an open or closed-unmerged PR.
pub(crate) fn branch_pr_from_rest_json(v: &serde_json::Value) -> Option<crate::types::BranchPr> {
    let number = v.get("number")?.as_i64()?;
    let merged_at = v
        .get("merged_at")
        .and_then(|x| x.as_str())
        .map(String::from);
    // Only once merged: an open PR's `merge_commit_sha` is a test merge.
    let merge_commit_oid = merged_at
        .as_ref()
        .map(|_| js(v, "merge_commit_sha"))
        .filter(|o| !o.is_empty());
    Some(crate::types::BranchPr {
        number,
        base: jnested(v, "base", "ref"),
        head_ref_oid: jnested(v, "head", "sha"),
        merged_at,
        url: js(v, "html_url"),
        merge_commit_oid,
        is_draft: v.get("draft").and_then(|x| x.as_bool()).unwrap_or(false),
    })
}

/// The PR list URL for `branch` pushed by `owner`, in the base repo `repo`.
/// A merged PR is a closed one, so `merged` and `closed` list `closed` (100 per
/// page: the merged PR can sit behind many closed ones).
fn branch_pr_url(repo: &str, owner: &str, branch: &str, state: &str) -> String {
    format!(
        "{}/repos/{}/pulls?state={}&head={}&per_page=100",
        API_BASE,
        repo,
        if state == "open" { "open" } else { "closed" },
        enc_nwo(&format!("{}:{}", owner, branch)),
    )
}

/// The PR of `branch` in the base repo (the fork's parent for a fork), by REST.
/// `merged` and `closed` list closed PRs, then `pick_branch_pr` chooses (the
/// newest merged one; the first that did not merge). The head filter names the
/// `origin` owner: that is where the branch is pushed.
pub(crate) fn rest_branch_pr(
    cwd: &str,
    branch: &str,
    state: &str,
    token: &str,
) -> Result<Option<crate::types::BranchPr>, String> {
    let (owner, _) = owner_repo(cwd)?;
    let repo = base_owner_repo(cwd, token)?;
    let url = branch_pr_url(&repo, &owner, branch, state);
    let list = api_json("GET", &url, token, None)?;
    let prs: Vec<crate::types::BranchPr> = list
        .as_array()
        .map(|a| a.iter().filter_map(branch_pr_from_rest_json).collect())
        .unwrap_or_default();
    Ok(super::gh::pick_branch_pr(prs, state))
}

/// The PATCH payload that retargets a PR.
pub(crate) fn set_base_payload(base: &str) -> Result<serde_json::Value, String> {
    super::gh::check_pr_base(base)?;
    Ok(serde_json::json!({ "base": base }))
}

/// Retarget PR `number` of the base repo onto `base`. Same repo resolution as
/// `rest_pr_edit`: the number comes from the base repo's list.
pub(crate) fn rest_pr_set_base(
    cwd: &str,
    number: i64,
    base: &str,
    token: &str,
) -> Result<(), String> {
    let payload = set_base_payload(base)?;
    // An automatic write: never fall back to origin when the fork lookup fails.
    let repo = base_owner_repo(cwd, token)?;
    let url = format!("{}/repos/{}/pulls/{}", API_BASE, repo, number);
    api_json("PATCH", &url, token, Some(&payload.to_string()))?;
    Ok(())
}

/// GraphQL equivalent of `gh pr merge --auto`, for the configured-token path.
///
/// `enablePullRequestAutoMerge` takes the PR's node id, resolved the same way
/// `rest_pr_ready` resolves it above: fetch the PR through the existing REST
/// path (`get_base_pr_json`), read its `node_id`, and error out explicitly if
/// it is missing rather than sending an empty id to GraphQL.
///
/// Known limitation, not fixed here: `gh_enable_auto_merge_inner`'s CLI path
/// passes `--delete-branch` when arming. `enablePullRequestAutoMerge` has no
/// branch-deletion parameter, so this mutation cannot request one; a token
/// user and a `gh`-CLI user may see different branch cleanup after the same
/// button. There is nothing to delete yet at the time this command runs
/// either way (the merge itself hasn't happened), so a best-effort delete
/// here would be premature, not just missing.
///
/// Also unverified, and not something this comment can settle: whether
/// `gh pr merge --auto --delete-branch` actually deletes the branch once the
/// deferred merge later fires, or whether `gh` only honours `--delete-branch`
/// on an immediate merge. If it turns out `gh` doesn't honour it either, the
/// two paths don't actually diverge and this note is the record of why we
/// checked. Manual verification against a real armed PR should confirm this.
pub(crate) fn rest_enable_auto_merge(
    cwd: &str,
    number: i64,
    method: &str,
    token: &str,
) -> Result<(), String> {
    let (_repo, pr) = get_base_pr_json(cwd, number, token)?;
    let node_id = js(&pr, "node_id");
    if node_id.is_empty() {
        return Err("Could not resolve PR node_id for auto-merge.".to_string());
    }
    let merge_method = match method {
        "squash" => "SQUASH",
        "rebase" => "REBASE",
        _ => "MERGE",
    };
    let query = "mutation($id: ID!, $method: PullRequestMergeMethod!) { enablePullRequestAutoMerge(input: {pullRequestId: $id, mergeMethod: $method}) { clientMutationId } }";
    graphql(
        token,
        query,
        serde_json::json!({ "id": node_id, "method": merge_method }),
    )?;
    Ok(())
}

/// GraphQL equivalent of `gh pr merge --disable-auto`.
pub(crate) fn rest_disable_auto_merge(cwd: &str, number: i64, token: &str) -> Result<(), String> {
    let (_repo, pr) = get_base_pr_json(cwd, number, token)?;
    let node_id = js(&pr, "node_id");
    if node_id.is_empty() {
        return Err("Could not resolve PR node_id for auto-merge.".to_string());
    }
    let query = "mutation($id: ID!) { disablePullRequestAutoMerge(input: {pullRequestId: $id}) { clientMutationId } }";
    graphql(token, query, serde_json::json!({ "id": node_id }))?;
    Ok(())
}

pub(crate) fn rest_checkout_pr(cwd: &str, number: i64, token: &str) -> Result<(), String> {
    // Resolve which repo the PR actually lives in. When the local repo is a
    // fork, the listed PRs belong to the upstream *parent*, so `pull/N/head`
    // exists on the parent's refs — fetching it from `origin` (the fork) 404s.
    let (owner, repo) = owner_repo(cwd)?;
    let origin = format!("{}/{}", owner, repo);
    // The base repo (where the list's numbers come from; cached after the
    // first lookup, no per-PR request) or the fork lookup's error: a failed
    // lookup must not check out the fork's own same-numbered PR. An OAuth App
    // refusal goes back through `with_rest_pr` to `gh pr checkout`.
    let pr_repo = base_owner_repo(cwd, token)?;

    // Fetch the PR head ref. When the PR lives in `origin` use the configured
    // remote; otherwise fetch straight from the upstream repo URL (no remote is
    // configured for it). git's credential helper supplies auth for private
    // upstreams, same as the origin path — no token in process args.
    let fetch_target = if pr_repo == origin {
        "origin".to_string()
    } else {
        format!("https://github.com/{}.git", pr_repo)
    };
    checkout_pr_head(cwd, &fetch_target, number)
}

/// Fetch `pull/<number>/head` from `fetch_target` and check it out as the
/// local branch `pr-<number>` (see [`prepare_pr_branch`]), in `cwd`.
fn checkout_pr_head(cwd: &str, fetch_target: &str, number: i64) -> Result<(), String> {
    // Whether `pr-<n>` was there before: a branch this call creates and then
    // cannot check out (a dirty tree) is removed again, so a failed checkout
    // leaves nothing behind, as the former `checkout -b` did.
    let local_ref = format!("refs/heads/pr-{number}");
    let existed = git_cmd()
        .args(["show-ref", "--verify", "--quiet", &local_ref])
        .current_dir(cwd)
        .status()
        .map(|s| s.success())
        .unwrap_or(true);
    let local = prepare_pr_branch(cwd, fetch_target, number)?;
    let out = git_cmd()
        .args(["checkout", &local])
        .current_dir(cwd)
        .output()
        .map_err(|e| format!("git checkout failed: {e}"))?;
    if !out.status.success() {
        if !existed {
            // `branch -D` also drops the branch's config section (the PR head record).
            let _ = git_cmd()
                .args(["branch", "-D", "--", &local])
                .current_dir(cwd)
                .output();
        }
        return Err(format!(
            "git checkout {} failed: {}",
            local,
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }
    Ok(())
}

/// Fetch `pull/<number>/head` from `fetch_target` into the local branch
/// `pr-<number>`, whose name it returns. The fetch lands in `FETCH_HEAD`, then
/// the branch is created there or moved forward to it; it is never rewritten.
/// A `pr-<number>` holding commits the PR does not have (the PR was
/// force-pushed, or the branch came from another PR with that number — the
/// fork's own, before #262) is refused with what to do, rather than a raw
/// `non-fast-forward` from the fetch.
///
/// The branch is not checked out: the caller does that, in `cwd`
/// (`checkout_pr_head`) or in a new worktree (a v4 task). A `pr-<number>`
/// checked out in `cwd` is fast-forwarded in place; one checked out in
/// another worktree makes the move fail, which a task's caller refuses first.
pub(crate) fn prepare_pr_branch(
    cwd: &str,
    fetch_target: &str,
    number: i64,
) -> Result<String, String> {
    let git = |args: &[&str]| {
        git_cmd()
            .args(args)
            .current_dir(cwd)
            .output()
            .map_err(|e| format!("git {} failed: {}", args.first().unwrap_or(&""), e))
    };
    let fail = |what: &str, out: &std::process::Output| {
        format!(
            "{} failed: {}",
            what,
            String::from_utf8_lossy(&out.stderr).trim()
        )
    };
    let pull = format!("pull/{}/head", number);
    let fetch = git(&["fetch", fetch_target, &pull])?;
    if !fetch.status.success() {
        return Err(fail(&format!("git fetch {}", pull), &fetch));
    }
    let local = format!("pr-{}", number);
    let local_ref = format!("refs/heads/{}", local);
    // `branch.pr-<n>.gitwandPrHead`: the PR head this branch was last checked
    // out at (config, not a ref: nothing extra in the Git Tree).
    let head_key = format!("branch.{}.gitwandPrHead", local);
    // Pinned right after the fetch: every later step names this sha, so a
    // fetch run meanwhile by another tool (FETCH_HEAD rewritten) cannot move
    // `pr-<n>` to another commit.
    let pinned = git(&["rev-parse", "--verify", "FETCH_HEAD^{commit}"])?;
    if !pinned.status.success() {
        return Err(fail("git rev-parse FETCH_HEAD", &pinned));
    }
    let fetched = String::from_utf8_lossy(&pinned.stdout).trim().to_string();
    // Best effort: the branch itself has been prepared by then. A missing
    // record only makes the next checkout read `pr-<n>` ahead as local work.
    let record = || -> Result<String, String> {
        match git(&["config", &head_key, &fetched]) {
            Ok(out) if out.status.success() => {}
            Ok(out) => eprintln!("[prepare_pr_branch] {}", fail("git config", &out)),
            Err(e) => eprintln!("[prepare_pr_branch] {e}"),
        }
        Ok(local.clone())
    };
    let exists = git(&["show-ref", "--verify", "--quiet", &local_ref])?
        .status
        .success();
    if exists {
        let ancestor = |a: &str, b: &str| -> Result<bool, String> {
            Ok(git(&["merge-base", "--is-ancestor", a, b])?
                .status
                .success())
        };
        let ff = ancestor(&local_ref, &fetched)?;
        // The PR head recorded at the last checkout. `pr-<n>` ahead of a PR
        // that has not moved back since is local work (commits, a merge of
        // main, commits pushed to the PR meanwhile): used as it is.
        // Ahead of a PR whose head moved back is the PR rewound: treated as
        // diverged below. No record (a checkout before this): local work.
        let recorded = git(&["config", "--get", &head_key])?;
        let recorded = String::from_utf8_lossy(&recorded.stdout).trim().to_string();
        // A PR that moved forward (the recorded head is an ancestor of the
        // fetched one) has not been rewound either.
        let unchanged =
            recorded.is_empty() || recorded == fetched || ancestor(&recorded, &fetched)?;
        if !ff && unchanged && ancestor(fetched.as_str(), &local_ref)? {
            return record();
        }
        if !ff {
            return Err(format!(
                "the local branch {local} and PR #{number} have diverged (the PR was \
                 force-pushed or rewound, or {local} was made from another PR #{number}); \
                 {local} was left as it is: check it out to keep its commits, or rename it, \
                 then check the PR out again"
            ));
        }
        let head = git(&["symbolic-ref", "-q", "HEAD"])?;
        let on_it = String::from_utf8_lossy(&head.stdout).trim() == local_ref;
        if on_it {
            let merge = git(&["merge", "--ff-only", "-q", fetched.as_str()])?;
            return if merge.status.success() {
                record()
            } else {
                Err(fail("git merge --ff-only", &merge))
            };
        }
        let mv = git(&["branch", "-f", &local, fetched.as_str()])?;
        if !mv.status.success() {
            return Err(fail(&format!("git branch -f {}", local), &mv));
        }
        return record();
    }
    let create = git(&["branch", &local, fetched.as_str()])?;
    if !create.status.success() {
        return Err(fail(&format!("git branch {}", local), &create));
    }
    record()
}

/// Where a v4 task on a PR works.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum PrTaskStart {
    /// The PR's head is a branch of `origin`: work on `origin/<branch>`.
    SameRepo { branch: String },
    /// A fork's (or another repository's) PR: the local `pr-<n>`, prepared.
    Fork { local: String },
}

/// Resolves PR `number`'s head the way [`rest_checkout_pr`] does (the base
/// repository, which for a fork is the parent), then: a head branch in `origin`
/// itself is returned as is; anything else is fetched into `pr-<n>`.
pub(crate) fn rest_pr_task_start(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<PrTaskStart, String> {
    let (owner, repo) = owner_repo(cwd)?;
    let origin = format!("{}/{}", owner, repo);
    let (pr_repo, pr) = get_pr_json(cwd, number, token)?;
    let head_ref = jnested(&pr, "head", "ref");
    let head_repo = pr
        .get("head")
        .and_then(|h| h.get("repo"))
        .and_then(|r| r.get("full_name"))
        .and_then(|n| n.as_str())
        .unwrap_or("");
    // Same repository only when the PR's repo is `origin` itself: when the
    // local repository is a fork, the parent's branches are not in `origin`.
    if !head_ref.is_empty()
        && pr_repo.eq_ignore_ascii_case(&origin)
        && head_repo.eq_ignore_ascii_case(&pr_repo)
    {
        return Ok(PrTaskStart::SameRepo { branch: head_ref });
    }
    let fetch_target = if pr_repo.eq_ignore_ascii_case(&origin) {
        "origin".to_string()
    } else {
        format!("https://github.com/{}.git", pr_repo)
    };
    prepare_pr_branch(cwd, &fetch_target, number).map(|local| PrTaskStart::Fork { local })
}

// ─── Reactions ──────────────────────────────────────────────────────────────

pub(crate) fn map_reaction(r: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "id": ji(r, "id"),
        "content": js(r, "content"),
        "user": jnested(r, "user", "login"),
    })
}

fn reactions_url(repo: &str, target_type: &str, target_id: i64) -> String {
    match target_type {
        "pr" => format!("{}/repos/{}/issues/{}/reactions", API_BASE, repo, target_id),
        "review_comment" => format!(
            "{}/repos/{}/pulls/comments/{}/reactions",
            API_BASE, repo, target_id
        ),
        _ => format!(
            "{}/repos/{}/issues/comments/{}/reactions",
            API_BASE, repo, target_id
        ),
    }
}

fn reaction_delete_url(repo: &str, target_type: &str, target_id: i64, reaction_id: i64) -> String {
    format!(
        "{}/{}",
        reactions_url(repo, target_type, target_id),
        reaction_id
    )
}

// ── Review-summary reactions (GraphQL) ──────────────────────────────────────
// A pull-request *review* verdict isn't reactable through the REST reactions
// API (it only covers issues, issue comments and inline review comments), but
// `PullRequestReview` implements GraphQL's `Reactable`. The `"review"` target
// type routes here; everything else stays on REST above.

/// Map a REST reaction content string ("+1", "laugh"…) to the GraphQL
/// `ReactionContent` enum. Returns `None` for an unknown emoji.
fn reaction_content_to_gql(content: &str) -> Option<&'static str> {
    Some(match content {
        "+1" => "THUMBS_UP",
        "-1" => "THUMBS_DOWN",
        "laugh" => "LAUGH",
        "confused" => "CONFUSED",
        "heart" => "HEART",
        "hooray" => "HOORAY",
        "rocket" => "ROCKET",
        "eyes" => "EYES",
        _ => return None,
    })
}

/// Map a GraphQL `ReactionContent` enum back to the REST content string the
/// frontend `PrReaction` shape uses.
fn reaction_content_from_gql(content: &str) -> &str {
    match content {
        "THUMBS_UP" => "+1",
        "THUMBS_DOWN" => "-1",
        "LAUGH" => "laugh",
        "CONFUSED" => "confused",
        "HEART" => "heart",
        "HOORAY" => "hooray",
        "ROCKET" => "rocket",
        "EYES" => "eyes",
        other => other,
    }
}

/// Map a GraphQL reaction node (`{ databaseId, content, user { login } }`) into
/// the same `PrReaction` shape `map_reaction` produces for REST.
fn map_gql_reaction(r: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "id": ji(r, "databaseId"),
        "content": reaction_content_from_gql(&js(r, "content")),
        "user": jnested(r, "user", "login"),
    })
}

/// Run a GraphQL operation and surface the first `errors[]` entry as an `Err`.
fn graphql(
    token: &str,
    query: &str,
    variables: serde_json::Value,
) -> Result<serde_json::Value, String> {
    let payload = serde_json::json!({ "query": query, "variables": variables });
    let v = api_json(
        "POST",
        &format!("{}/graphql", API_BASE),
        token,
        Some(&payload.to_string()),
    )?;
    if let Some(errors) = v.get("errors").and_then(|e| e.as_array()) {
        if let Some(first) = errors.first() {
            let msg = first
                .get("message")
                .and_then(|m| m.as_str())
                .unwrap_or("GraphQL error");
            return Err(format!("GraphQL error: {}", msg));
        }
    }
    Ok(v)
}

/// Resolve a review's opaque GraphQL node id from its REST numeric id.
fn review_node_id(repo: &str, number: i64, review_id: i64, token: &str) -> Result<String, String> {
    let url = format!(
        "{}/repos/{}/pulls/{}/reviews/{}",
        API_BASE, repo, number, review_id
    );
    let v = api_json("GET", &url, token, None)?;
    let id = js(&v, "node_id");
    if id.is_empty() {
        return Err("Could not resolve review node_id".to_string());
    }
    Ok(id)
}

/// Reactions on an already-resolved review node — shared by the public list
/// and the delete lookup so the node id is resolved only once per operation.
fn gql_reactions_for_node(node: &str, token: &str) -> Result<Vec<serde_json::Value>, String> {
    let query = "query($id: ID!) { node(id: $id) { ... on PullRequestReview { reactions(first: 100) { nodes { databaseId content user { login } } } } } }";
    let v = graphql(token, query, serde_json::json!({ "id": node }))?;
    let nodes = v
        .pointer("/data/node/reactions/nodes")
        .and_then(|n| n.as_array())
        .cloned()
        .unwrap_or_default();
    Ok(nodes.iter().map(map_gql_reaction).collect())
}

fn gql_list_review_reactions(
    repo: &str,
    number: i64,
    review_id: i64,
    token: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let node = review_node_id(repo, number, review_id, token)?;
    gql_reactions_for_node(&node, token)
}

fn gql_add_review_reaction(
    repo: &str,
    number: i64,
    review_id: i64,
    content: &str,
    token: &str,
) -> Result<serde_json::Value, String> {
    let gql_content = reaction_content_to_gql(content)
        .ok_or_else(|| format!("Unsupported reaction: {}", content))?;
    let node = review_node_id(repo, number, review_id, token)?;
    let query = "mutation($id: ID!, $c: ReactionContent!) { addReaction(input: { subjectId: $id, content: $c }) { reaction { databaseId content user { login } } } }";
    let v = graphql(
        token,
        query,
        serde_json::json!({ "id": node, "c": gql_content }),
    )?;
    let reaction = v
        .pointer("/data/addReaction/reaction")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    Ok(map_gql_reaction(&reaction))
}

fn gql_delete_review_reaction(
    repo: &str,
    number: i64,
    review_id: i64,
    reaction_id: i64,
    token: &str,
) -> Result<(), String> {
    // GraphQL's removeReaction keys off content, not the reaction id, so look up
    // the content of the reaction being removed first. Resolve the node once and
    // reuse it for both the lookup and the mutation.
    let node = review_node_id(repo, number, review_id, token)?;
    let existing = gql_reactions_for_node(&node, token)?;
    let Some(target) = existing
        .iter()
        .find(|r| r.get("id").and_then(|x| x.as_i64()) == Some(reaction_id))
    else {
        return Ok(()); // already gone
    };
    let rest_content = target.get("content").and_then(|c| c.as_str()).unwrap_or("");
    let gql_content = reaction_content_to_gql(rest_content)
        .ok_or_else(|| format!("Unsupported reaction: {}", rest_content))?;
    let query = "mutation($id: ID!, $c: ReactionContent!) { removeReaction(input: { subjectId: $id, content: $c }) { reaction { databaseId } } }";
    graphql(
        token,
        query,
        serde_json::json!({ "id": node, "c": gql_content }),
    )?;
    Ok(())
}

/// List reactions for a PR or one of its comments.
/// `target_type`: `"pr"` | `"review_comment"` | `"issue_comment"` | `"review"`.
/// `target_id`: PR number for `"pr"`, comment/review id otherwise.
/// Uses `get_pr_json` to resolve the correct repo (handles forks).
pub(crate) fn rest_list_reactions(
    cwd: &str,
    number: i64,
    target_type: &str,
    target_id: i64,
    token: &str,
) -> Result<Vec<serde_json::Value>, String> {
    let (repo, _) = get_pr_json(cwd, number, token)?;
    if target_type == "review" {
        return gql_list_review_reactions(&repo, number, target_id, token);
    }
    let url = reactions_url(&repo, target_type, target_id);
    let v = api_json("GET", &url, token, None)?;
    Ok(v.as_array()
        .map(|a| a.iter().map(map_reaction).collect())
        .unwrap_or_default())
}

pub(crate) fn rest_add_reaction(
    cwd: &str,
    number: i64,
    target_type: &str,
    target_id: i64,
    content: &str,
    token: &str,
) -> Result<serde_json::Value, String> {
    let (repo, _) = get_pr_json(cwd, number, token)?;
    if target_type == "review" {
        return gql_add_review_reaction(&repo, number, target_id, content, token);
    }
    let url = reactions_url(&repo, target_type, target_id);
    let payload = serde_json::json!({ "content": content });
    let v = api_json("POST", &url, token, Some(&payload.to_string()))?;
    Ok(map_reaction(&v))
}

pub(crate) fn rest_delete_reaction(
    cwd: &str,
    number: i64,
    target_type: &str,
    target_id: i64,
    reaction_id: i64,
    token: &str,
) -> Result<(), String> {
    let (repo, _) = get_pr_json(cwd, number, token)?;
    if target_type == "review" {
        return gql_delete_review_reaction(&repo, number, target_id, reaction_id, token);
    }
    let url = reaction_delete_url(&repo, target_type, target_id, reaction_id);
    api_json("DELETE", &url, token, None)?;
    Ok(())
}

// ─── OAuth device flow ──────────────────────────────────────────────────────

fn github_device_start_inner() -> Result<GithubDeviceCode, String> {
    let cid = client_id();
    // GitHub's OAuth endpoints accept a JSON body when Content-Type is JSON
    // (which `curl_raw` sets whenever a body is present).
    let body = serde_json::json!({ "client_id": cid, "scope": "repo" });
    let (status, text) = curl_raw(
        "POST",
        "https://github.com/login/device/code",
        None,
        Some(&body.to_string()),
        "application/json",
    )?;
    if status >= 400 {
        return Err(format!(
            "GitHub device-code request failed (HTTP {})",
            status
        ));
    }
    let v: serde_json::Value = serde_json::from_str(text.trim())
        .map_err(|e| format!("Failed to parse device-code response: {}", e))?;
    if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
        return Err(format!("GitHub device-code error: {}", err));
    }
    Ok(GithubDeviceCode {
        device_code: js(&v, "device_code"),
        user_code: js(&v, "user_code"),
        verification_uri: js(&v, "verification_uri"),
        verification_uri_complete: js(&v, "verification_uri_complete"),
        expires_in: ji(&v, "expires_in"),
        interval: ji(&v, "interval").max(5),
    })
}

/// Begin the OAuth device flow. Returns the user code + verification URL the
/// frontend shows, plus the `device_code` used for polling.
#[tauri::command]
pub(crate) async fn github_device_start() -> Result<GithubDeviceCode, String> {
    tauri::async_runtime::spawn_blocking(github_device_start_inner)
        .await
        .map_err(|e| e.to_string())?
}

fn github_device_poll_inner(device_code: String) -> Result<GithubDevicePoll, String> {
    let cid = client_id();
    let body = serde_json::json!({
        "client_id": cid,
        "device_code": device_code,
        "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
    });
    let (status, text) = curl_raw(
        "POST",
        "https://github.com/login/oauth/access_token",
        None,
        Some(&body.to_string()),
        "application/json",
    )?;
    if status >= 400 {
        return Err(format!("GitHub token poll failed (HTTP {})", status));
    }
    let v: serde_json::Value = serde_json::from_str(text.trim())
        .map_err(|e| format!("Failed to parse token response: {}", e))?;

    if let Some(err) = v.get("error").and_then(|e| e.as_str()) {
        let kind = match err {
            "authorization_pending" => "pending",
            "slow_down" => "slow_down",
            _ => "error",
        };
        return Ok(GithubDevicePoll {
            status: kind.to_string(),
            login: String::new(),
            error: if kind == "error" {
                err.to_string()
            } else {
                String::new()
            },
        });
    }

    let token = js(&v, "access_token");
    if token.is_empty() {
        return Ok(GithubDevicePoll {
            status: "pending".to_string(),
            login: String::new(),
            error: String::new(),
        });
    }

    // Persist to keychain so the REST path activates.
    let entry = keyring::Entry::new(GH_SERVICE, GH_ACCOUNT)
        .map_err(|e| format!("keyring init failed: {}", e))?;
    entry
        .set_password(&token)
        .map_err(|e| format!("Failed to store GitHub token: {}", e))?;

    // Resolve the login for display (non-fatal if it fails).
    let login = rest_current_user(&token).unwrap_or_default();
    Ok(GithubDevicePoll {
        status: "success".to_string(),
        login,
        error: String::new(),
    })
}

/// Poll once for the OAuth access token.
///
/// `status` is one of: `"pending"` (keep polling), `"slow_down"` (back off),
/// `"success"` (token stored, `login` populated), or `"error"`.
/// On success the token is persisted to the OS keychain so the REST path can
/// pick it up; the secret is never returned to the frontend.
#[tauri::command]
pub(crate) async fn github_device_poll(device_code: String) -> Result<GithubDevicePoll, String> {
    tauri::async_runtime::spawn_blocking(move || github_device_poll_inner(device_code))
        .await
        .map_err(|e| e.to_string())?
}

/// Whether a Settings-managed GitHub token is currently stored.
#[tauri::command]
pub(crate) async fn github_token_present() -> Result<bool, String> {
    Ok(settings_github_token().is_some())
}

// ─── Signed URLs of uploaded attachments (#302) ─────────────────────────────

/// Media type that makes GitHub add a rendered `body_html` to the issue,
/// comment and review objects it returns.
pub(crate) const HTML_ACCEPT: &str = "application/vnd.github.html+json";

/// Where `body_html` points the files uploaded through GitHub's editor
/// (`github.com/user-attachments/assets/<uuid>` in the markdown): short-lived
/// URLs signed with a `jwt` query parameter, which load without credentials —
/// the only way to show an attachment of a private repository, whose
/// markdown URL answers 404 to anyone but a signed-in browser.
const SIGNED_ATTACHMENT_PREFIX: &str = "https://private-user-images.githubusercontent.com/";

/// The API paths whose `body_html` covers every markdown body of PR `number`
/// in `nwo`: its description, conversation comments, inline review comments
/// and review summaries. Same page size as the comment lists GitWand shows.
pub(crate) fn pr_attachment_html_paths(nwo: &str, number: i64) -> [String; 4] {
    [
        format!("repos/{}/issues/{}", nwo, number),
        format!("repos/{}/issues/{}/comments?per_page=100", nwo, number),
        format!("repos/{}/pulls/{}/comments?per_page=100", nwo, number),
        format!("repos/{}/pulls/{}/reviews?per_page=100", nwo, number),
    ]
}

/// The `body_html` of `v` — one object, or each element of an array.
pub(crate) fn body_htmls(v: &serde_json::Value) -> Vec<String> {
    let one = |x: &serde_json::Value| {
        x.get("body_html")
            .and_then(|h| h.as_str())
            .map(String::from)
    };
    match v {
        serde_json::Value::Array(items) => items.iter().filter_map(one).collect(),
        other => one(other).into_iter().collect(),
    }
}

/// Decode the character references an attribute value may hold: `&amp;`,
/// `&quot;`, `&#39;`, `&lt;`, `&gt;` and numeric ones (`&#61;`, `&#x3D;`).
/// Anything else is kept as written.
fn decode_html_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let Some(end) = rest.find(';').filter(|&e| e <= 10) else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let name = &rest[1..end];
        let ch = match name {
            "amp" => Some('&'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "lt" => Some('<'),
            "gt" => Some('>'),
            _ => name
                .strip_prefix("#x")
                .or_else(|| name.strip_prefix("#X"))
                .and_then(|h| u32::from_str_radix(h, 16).ok())
                .or_else(|| name.strip_prefix('#').and_then(|d| d.parse().ok()))
                .and_then(char::from_u32),
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// The signed attachment URLs in the `src` attributes of `htmls`, entity-decoded
/// and deduplicated, in order of appearance.
pub(crate) fn signed_attachment_urls<'a>(htmls: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for html in htmls {
        let mut rest = html;
        while let Some(i) = rest.find("src=\"") {
            // The attribute itself, not `data-canonical-src="`: preceded by whitespace.
            let attr = rest[..i].ends_with(|c: char| c.is_ascii_whitespace());
            rest = &rest[i + 5..];
            let Some(end) = rest.find('"') else { break };
            let raw = &rest[..end];
            rest = &rest[end..];
            if !attr || !raw.starts_with(SIGNED_ATTACHMENT_PREFIX) {
                continue;
            }
            let url = decode_html_entities(raw);
            if !out.contains(&url) {
                out.push(url);
            }
        }
    }
    out
}

/// The signed URLs in the `body_html` lists fetched from
/// [`pr_attachment_html_paths`]. Best effort: an endpoint that failed (a
/// token not allowed to read reviews, a transient error) does not cost the
/// URLs the others returned; only when every one failed is the first error
/// returned. The flag says whether every one succeeded.
pub(crate) fn signed_urls_from_fetches(
    fetches: Vec<Result<Vec<String>, String>>,
) -> Result<(Vec<String>, bool), String> {
    let mut first_err = None;
    let mut htmls = Vec::new();
    let mut any_ok = false;
    for f in fetches {
        match f {
            Ok(h) => {
                any_ok = true;
                htmls.extend(h);
            }
            Err(e) => {
                first_err.get_or_insert(e);
            }
        }
    }
    match first_err {
        Some(e) if !any_ok => Err(e),
        _ => Ok((
            signed_attachment_urls(htmls.iter().map(String::as_str)),
            first_err.is_none(),
        )),
    }
}

/// What [`gh_pr_attachment_urls`](super::gh::gh_pr_attachment_urls) returns.
#[derive(serde::Serialize, Debug, PartialEq)]
pub(crate) struct PrAttachmentUrls {
    /// Whether the PR's repository is private: only then does the webview
    /// need the signed URLs (a public repository serves the originals, which
    /// never expire, though GitHub signs its attachments in `body_html` too).
    /// `None` when it could not be read: the URLs are still returned.
    pub private: Option<bool>,
    pub urls: Vec<String>,
    /// Every body list was read. When not, an attachment missing from `urls`
    /// may just be in a list that failed — not one GitHub did not sign.
    pub complete: bool,
}

impl PrAttachmentUrls {
    pub(crate) fn from_fetches(
        private: Option<bool>,
        fetches: Vec<Result<Vec<String>, String>>,
    ) -> Result<Self, String> {
        let (urls, complete) = signed_urls_from_fetches(fetches)?;
        Ok(PrAttachmentUrls {
            private,
            urls,
            complete,
        })
    }
}

/// Signed URLs of the attachments in PR `number`'s bodies (REST).
pub(crate) fn rest_pr_attachment_urls(
    cwd: &str,
    number: i64,
    token: &str,
) -> Result<PrAttachmentUrls, String> {
    let (repo, pr) = get_pr_json(cwd, number, token)?;
    let private = pr.pointer("/base/repo/private").and_then(|v| v.as_bool());
    let fetches = pr_attachment_html_paths(&repo, number)
        .par_iter()
        .map(|path| {
            let url = format!("{}/{}", API_BASE, path);
            let (status, body) = curl_raw("GET", &url, Some(token), None, HTML_ACCEPT)?;
            if status >= 400 {
                return Err(map_api_error(status, &body));
            }
            Ok(body_htmls(&parse_json_body(&body)?))
        })
        .collect();
    PrAttachmentUrls::from_fetches(private, fetches)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rest_merge_payload_includes_sha() {
        let p = rest_merge_payload("squash", Some("a".repeat(40).as_str()));
        assert_eq!(p["merge_method"], "squash");
        assert_eq!(p["sha"], "a".repeat(40));
        let q = rest_merge_payload("merge", None);
        assert!(q.get("sha").is_none());
    }

    #[test]
    fn detail_reads_merge_state_status() {
        let v = serde_json::json!({"number":1,"mergeable_state":"blocked"});
        assert_eq!(json_to_detail(&v).merge_state_status, "BLOCKED");
        assert_eq!(
            json_to_detail(&serde_json::json!({"number":1})).merge_state_status,
            ""
        );
    }

    #[test]
    fn rest_json_maps_head_sha_and_base_ref() {
        let v = json!({"number":812,"base":{"ref":"step-1"},"head":{"sha":"bbb","ref":"step-2"},"merged_at":null,"html_url":"u"});
        let pr = branch_pr_from_rest_json(&v).unwrap();
        assert_eq!((pr.base.as_str(), pr.merged_at), ("step-1", None));
        assert_eq!((pr.head_ref_oid.as_str(), pr.url.as_str()), ("bbb", "u"));
    }

    /// I-2: `merge_commit_sha` counts only once merged (an open PR's is a
    /// test merge).
    #[test]
    fn rest_json_keeps_the_merge_commit_of_a_merged_pr_only() {
        let merged = json!({"number":812,"base":{"ref":"main"},"head":{"sha":"h"},"merged_at":"2026-11-20T00:00:00Z","merge_commit_sha":"mmm","html_url":"u"});
        let pr = branch_pr_from_rest_json(&merged).unwrap();
        assert_eq!(pr.merge_commit_oid.as_deref(), Some("mmm"));
        let open = json!({"number":9,"base":{"ref":"main"},"head":{"sha":"h"},"merged_at":null,"merge_commit_sha":"test","html_url":"u"});
        assert_eq!(
            branch_pr_from_rest_json(&open).unwrap().merge_commit_oid,
            None
        );
    }

    #[test]
    fn rest_json_reads_draft_and_defaults_to_false() {
        let d = json!({"number":1,"base":{"ref":"m"},"head":{"sha":"h"},"merged_at":null,"draft":true,"html_url":"u"});
        assert!(branch_pr_from_rest_json(&d).unwrap().is_draft);
        let n = json!({"number":1,"base":{"ref":"m"},"head":{"sha":"h"},"merged_at":null,"html_url":"u"});
        assert!(!branch_pr_from_rest_json(&n).unwrap().is_draft);
    }

    #[test]
    fn rest_closed_lists_closed_and_closed_filter_skips_merged() {
        assert!(branch_pr_url("o/r", "me", "b", "closed").contains("state=closed&"));
        let prs: Vec<crate::types::BranchPr> = [
            json!({"number":5,"base":{"ref":"m"},"head":{"sha":"a"},"merged_at":"2026-11-20T00:00:00Z","html_url":"u"}),
            json!({"number":4,"base":{"ref":"m"},"head":{"sha":"b"},"merged_at":null,"html_url":"u"}),
        ]
        .iter()
        .filter_map(branch_pr_from_rest_json)
        .collect();
        // The same choice as `rest_branch_pr` makes.
        assert_eq!(
            super::super::gh::pick_branch_pr(prs.clone(), "closed").map(|p| p.number),
            Some(4)
        );
        assert_eq!(
            super::super::gh::pick_branch_pr(prs.clone(), "merged").map(|p| p.number),
            Some(5)
        );
        assert_eq!(
            super::super::gh::pick_branch_pr(prs, "open").map(|p| p.number),
            Some(5)
        );
    }

    #[test]
    fn branch_pr_url_names_the_origin_owner_and_encodes_the_head() {
        assert_eq!(
            branch_pr_url("up/repo", "me", "feat/x y", "merged"),
            "https://api.github.com/repos/up/repo/pulls?state=closed&head=me%3Afeat/x%20y&per_page=100"
        );
        assert!(branch_pr_url("o/r", "me", "b", "open").contains("state=open&"));
    }

    #[test]
    fn set_base_payload_rejects_dash_and_empty() {
        assert_eq!(set_base_payload("").unwrap_err(), "base must not be empty");
        assert_eq!(
            set_base_payload("-x").unwrap_err(),
            "invalid branch name: -x"
        );
        assert_eq!(
            set_base_payload("main").unwrap(),
            serde_json::json!({"base":"main"})
        );
    }

    #[test]
    fn api_error_keeps_validation_details() {
        let body = r#"{"message":"Validation Failed","errors":[{"resource":"Issue","field":"assignees","code":"invalid"},{"message":"milestone not found"}]}"#;
        assert_eq!(
            map_api_error(422, body),
            "GitHub API error (422): Validation Failed (assignees: invalid; milestone not found)"
        );
    }

    #[test]
    fn api_error_without_details_is_unchanged() {
        assert_eq!(
            map_api_error(404, r#"{"message":"Not Found"}"#),
            "GitHub API error (404): Not Found"
        );
    }

    use super::*;
    use serde_json::json;

    // ─── Signed attachment URLs (#302) ───────────────────────────────────────

    #[test]
    fn collects_signed_attachment_urls_from_body_html() {
        let a = "https://private-user-images.githubusercontent.com/1/2-aaaa.png?jwt=x.y.z";
        let b = "https://private-user-images.githubusercontent.com/1/3-bbbb.gif?jwt=p&amp;q=1";
        let html1 = format!(
            r#"<p><a href="{a}"><img alt="x" src="{a}" style="max-width: 100%;"></a></p><img src="https://camo.githubusercontent.com/abc">"#
        );
        let html2 = format!(
            r#"<img src="{a}"><img data-canonical-src="https://private-user-images.githubusercontent.com/9/9-zzzz.png" src="{b}">"#
        );
        assert_eq!(
            signed_attachment_urls([html1.as_str(), html2.as_str()]),
            vec![
                a.to_string(),
                "https://private-user-images.githubusercontent.com/1/3-bbbb.gif?jwt=p&q=1"
                    .to_string()
            ]
        );
        assert!(signed_attachment_urls(["<img src=\"unterminated"]).is_empty());
        assert_eq!(
            signed_attachment_urls([
                "<img\tsrc=\"https://private-user-images.githubusercontent.com/x\">"
            ]),
            vec!["https://private-user-images.githubusercontent.com/x".to_string()]
        );
    }

    #[test]
    fn decodes_the_character_references_of_an_attribute() {
        assert_eq!(
            decode_html_entities("a&amp;b&#x3D;c&#61;d&quot;&#39;&lt;&gt;"),
            "a&b=c=d\"'<>"
        );
        assert_eq!(decode_html_entities("x&unknown;y & z&"), "x&unknown;y & z&");
    }

    #[test]
    fn one_failed_endpoint_does_not_cost_the_others_urls() {
        let a = "https://private-user-images.githubusercontent.com/1/2-aaaa.png?jwt=x";
        let ok = Ok(vec![format!(r#"<img src="{a}">"#)]);
        assert_eq!(
            signed_urls_from_fetches(vec![Err("403".into()), ok]),
            Ok((vec![a.to_string()], false))
        );
        assert_eq!(
            signed_urls_from_fetches(vec![Err("403".into()), Err("502".into())]),
            Err("403".to_string())
        );
        assert_eq!(
            signed_urls_from_fetches(vec![Ok(vec![])]),
            Ok((vec![], true))
        );
    }

    #[test]
    fn reads_body_html_from_an_object_or_an_array() {
        assert_eq!(
            body_htmls(&json!({ "body_html": "<p>a</p>" })),
            vec!["<p>a</p>"]
        );
        assert_eq!(
            body_htmls(&json!([{ "body_html": "1" }, { "body": "no html" }, { "body_html": "2" }])),
            vec!["1", "2"]
        );
        assert!(body_htmls(&serde_json::Value::Null).is_empty());
    }

    // ─── OAuth App access restrictions (org-level 403) ───────────────────────

    const RESTRICTED: &str = "GitHub API error (403): Although you appear to have the correct authorization credentials, the `Dendreo` organization has enabled OAuth App access restrictions, meaning that data access to third-parties is limited. For more information on these restrictions, including how to enable this app, visit https://docs.github.com/articles/restricting-access-to-your-organization-s-data/";

    #[test]
    fn recognises_the_oauth_restriction_error() {
        assert!(is_oauth_restricted(RESTRICTED));
        assert!(!is_oauth_restricted(
            "GitHub API error (403): API rate limit exceeded"
        ));
        assert!(!is_oauth_restricted("GitHub API error (404): Not Found"));
    }

    #[test]
    fn restriction_message_names_the_org_and_both_ways_out() {
        let msg = oauth_restricted_message(RESTRICTED);
        assert!(msg.contains("Dendreo"), "{msg}");
        assert!(msg.contains("gh auth login"), "{msg}");
        assert!(msg.contains("github.com/settings/applications"), "{msg}");
        // No org name in the text: still a usable message.
        let generic = oauth_restricted_message("OAuth App access restrictions");
        assert!(generic.contains("gh auth login"), "{generic}");
    }

    #[test]
    fn a_parent_refusal_is_remembered_for_that_repository_only() {
        let cwd = "/tmp/gitwand-test-parent-memo";
        let key = "repo:org/parent-memo";
        let calls = std::cell::Cell::new(0);
        let first: Option<Result<(), String>> = rest_attempt(
            cwd,
            key,
            Some("tok".into()),
            || true,
            |_| {
                calls.set(calls.get() + 1);
                Err(RESTRICTED.to_string())
            },
        );
        assert!(first.is_none());
        let second: Option<Result<(), String>> = rest_attempt(
            cwd,
            key,
            Some("tok".into()),
            || true,
            |_| {
                calls.set(calls.get() + 1);
                Ok(())
            },
        );
        assert!(
            second.is_none(),
            "the refused repository goes straight to gh"
        );
        assert_eq!(calls.get(), 1);
        assert!(!is_marked_restricted(cwd), "the checkout keeps its token");
    }

    #[test]
    fn a_restricted_call_on_another_repo_does_not_mark_this_checkout() {
        // A fork's parent in an org that restricts OAuth apps: fall back to
        // `gh` for that call, but keep the GitWand token for the fork itself.
        let cwd = "/tmp/gitwand-test-restricted-parent";
        let out: Option<Result<(), String>> = rest_attempt(
            cwd,
            "repo:org/parent-a",
            Some("tok".into()),
            || true,
            |_| Err(RESTRICTED.to_string()),
        );
        assert!(out.is_none());
        assert!(!is_marked_restricted(cwd));
    }

    #[test]
    fn a_restricted_call_falls_back_to_gh_and_marks_the_repo() {
        let cwd = "/tmp/gitwand-test-restricted-a";
        let out: Option<Result<(), String>> = rest_attempt(
            cwd,
            cwd,
            Some("tok".into()),
            || true,
            |_| Err(RESTRICTED.to_string()),
        );
        assert!(out.is_none(), "caller must fall through to the gh path");
        assert!(is_marked_restricted(cwd));
        assert_eq!(token_for_repo(cwd, Some("tok".into())), None);
        // Another repository keeps the GitWand token.
        assert_eq!(
            token_for_repo("/tmp/gitwand-test-other", Some("tok".into())),
            Some("tok".to_string())
        );
    }

    #[test]
    fn without_gh_a_restricted_call_explains_instead_of_falling_back() {
        let cwd = "/tmp/gitwand-test-restricted-b";
        let out: Option<Result<(), String>> = rest_attempt(
            cwd,
            cwd,
            Some("tok".into()),
            || false,
            |_| Err(RESTRICTED.to_string()),
        );
        let err = out.expect("no gh: the REST result is final").unwrap_err();
        assert!(
            err.contains("Dendreo") && err.contains("gh auth login"),
            "{err}"
        );
        // Not marked: the next call tries the GitWand token again, in case the
        // organization approved GitWand in the meantime.
        assert!(!is_marked_restricted(cwd));
    }

    #[test]
    fn other_results_pass_through_untouched() {
        let cwd = "/tmp/gitwand-test-restricted-c";
        let ok: Option<Result<i32, String>> =
            rest_attempt(cwd, cwd, Some("tok".into()), || true, |_| Ok(7));
        assert_eq!(ok, Some(Ok(7)));
        let err: Option<Result<i32, String>> = rest_attempt(
            cwd,
            cwd,
            Some("tok".into()),
            || true,
            |_| Err("GitHub API error (404): Not Found".to_string()),
        );
        assert_eq!(
            err,
            Some(Err("GitHub API error (404): Not Found".to_string()))
        );
        assert!(!is_marked_restricted(cwd));
        let none: Option<Result<i32, String>> = rest_attempt(cwd, cwd, None, || true, |_| Ok(1));
        assert_eq!(none, None, "no GitWand token: the gh path runs");
    }

    #[test]
    fn rollup_from_check_runs_failure_wins() {
        let runs = vec![
            json!({"status": "COMPLETED", "conclusion": "SUCCESS"}),
            json!({"status": "COMPLETED", "conclusion": "FAILURE"}),
            json!({"status": "COMPLETED", "conclusion": "SUCCESS"}),
        ];
        assert_eq!(rollup_from_check_runs(&runs), "FAILURE");
    }

    #[test]
    fn rollup_from_check_runs_pending_when_incomplete() {
        let runs = vec![
            json!({"status": "COMPLETED", "conclusion": "SUCCESS"}),
            json!({"status": "IN_PROGRESS", "conclusion": null}),
        ];
        assert_eq!(rollup_from_check_runs(&runs), "PENDING");
    }

    #[test]
    fn rollup_from_check_runs_success_only_when_all_pass() {
        let runs = vec![
            json!({"status": "COMPLETED", "conclusion": "SUCCESS"}),
            json!({"status": "COMPLETED", "conclusion": "SKIPPED"}),
            json!({"status": "COMPLETED", "conclusion": "NEUTRAL"}),
        ];
        assert_eq!(rollup_from_check_runs(&runs), "SUCCESS");
        assert_eq!(rollup_from_check_runs(&[]), "");
    }

    #[test]
    fn rollup_treats_action_required_as_failure() {
        let runs = vec![json!({"status": "COMPLETED", "conclusion": "ACTION_REQUIRED"})];
        assert_eq!(rollup_from_check_runs(&runs), "FAILURE");
    }

    #[test]
    fn json_to_pr_marks_merged_from_merged_at() {
        let pr = json!({
            "number": 42, "title": "t", "state": "closed",
            "merged_at": "2026-01-01T00:00:00Z",
            "user": {"login": "alice"},
            "head": {"ref": "feat"}, "base": {"ref": "main"},
        });
        let out = json_to_pr(&pr);
        assert_eq!(out.number, 42);
        assert_eq!(out.state, "merged");
        assert_eq!(out.author, "alice");
        assert_eq!(out.branch, "feat");
        assert_eq!(out.base, "main");
    }

    #[test]
    fn json_to_pr_flags_a_head_in_another_repository() {
        let fork = json!({
            "number": 1, "state": "open",
            "head": {"ref": "f", "repo": {"full_name": "me/app"}},
            "base": {"ref": "main", "repo": {"full_name": "Org/app"}},
        });
        assert!(json_to_pr(&fork).cross_repo);
        let same = json!({
            "number": 2, "state": "open",
            "head": {"ref": "f", "repo": {"full_name": "org/APP"}},
            "base": {"ref": "main", "repo": {"full_name": "Org/app"}},
        });
        assert!(!json_to_pr(&same).cross_repo);
        // A deleted fork: the head repo is null.
        let gone = json!({
            "number": 3, "state": "open",
            "head": {"ref": "f", "repo": null},
            "base": {"ref": "main", "repo": {"full_name": "Org/app"}},
        });
        assert!(json_to_pr(&gone).cross_repo);
        // Nothing to compare (a bare payload): not a fork.
        assert!(!json_to_pr(&json!({"number": 4, "state": "open"})).cross_repo);
    }

    #[test]
    fn json_to_pr_review_decision_proxy_from_requested_reviewers() {
        // Non-empty requested_reviewers ⇒ still waiting on review.
        let pending = json!({
            "number": 1, "state": "open",
            "requested_reviewers": [{"login": "bob"}],
        });
        assert_eq!(json_to_pr(&pending).review_decision, "REVIEW_REQUIRED");
        assert_eq!(
            json_to_pr(&pending).review_requested,
            vec!["bob".to_string()]
        );

        let cleared = json!({"number": 2, "state": "open", "requested_reviewers": []});
        assert_eq!(json_to_pr(&cleared).review_decision, "");
    }

    #[test]
    fn map_comment_nulls_path_and_line_for_issue_level() {
        let c = json!({
            "id": 7, "body": "hi", "user": {"login": "u"},
            "path": "src/x.rs", "line": 10, "side": "LEFT",
        });
        let inline = map_comment(&c, false);
        assert_eq!(inline["path"], json!("src/x.rs"));
        assert_eq!(inline["line"], json!(10));
        assert_eq!(inline["side"], json!("LEFT"));

        let issue = map_comment(&c, true);
        assert_eq!(issue["path"], json!(""));
        assert_eq!(issue["line"], serde_json::Value::Null);
        assert_eq!(issue["side"], json!("RIGHT"));
    }

    #[test]
    fn bearer_config_keeps_token_in_header_directive() {
        assert_eq!(
            bearer_config("ghp_abc123"),
            "header = \"Authorization: Bearer ghp_abc123\"\n"
        );
    }

    #[test]
    fn top_pr_from_rest_json_reads_first_sorted_entry() {
        let raw = vec![
            json!({"number": 88, "updated_at": "2026-07-09T10:00:00Z"}),
            json!({"number": 3, "updated_at": "2026-01-01T00:00:00Z"}),
        ];
        assert_eq!(
            top_pr_from_rest_json(&raw),
            Some((88, "2026-07-09T10:00:00Z".to_string()))
        );
    }

    #[test]
    fn top_pr_from_rest_json_empty_list_is_none() {
        assert_eq!(top_pr_from_rest_json(&[]), None);
    }

    fn fork_info(is_fork: bool, origin: &str, parent: &str) -> ForkInfo {
        ForkInfo {
            is_fork,
            origin: origin.to_string(),
            parent: parent.to_string(),
        }
    }

    // Regression: `rest_pr_ready` resolved the PR via `get_pr_json` (origin
    // first), so on a fork it marked the fork's same-numbered PR ready instead
    // of the upstream PR the list shows. Every PR action now uses the base repo.
    #[test]
    fn the_base_repo_is_the_parent_for_a_fork_else_origin() {
        assert_eq!(
            base_repo_of(&fork_info(true, "me/proj", "upstream/proj")),
            "upstream/proj"
        );
        assert_eq!(base_repo_of(&fork_info(false, "me/proj", "")), "me/proj");
        assert_eq!(base_repo_of(&fork_info(true, "me/proj", "")), "me/proj");
    }

    // Regression: after merging a fork PR, `rest_merge_pr` deleted `head.ref`
    // in the base repo, removing an unrelated same-named upstream branch.
    #[test]
    fn head_branch_to_delete_is_the_base_repo_for_a_same_repo_pr() {
        let pr = serde_json::json!({
            "base": { "repo": { "full_name": "owner/proj" } },
            "head": { "ref": "feature", "repo": { "full_name": "owner/proj" } }
        });
        assert_eq!(
            head_branch_to_delete(&pr),
            Some(("owner/proj".to_string(), "feature".to_string()))
        );
    }

    #[test]
    fn head_branch_to_delete_leaves_a_fork_pr_alone() {
        let pr = serde_json::json!({
            "base": { "repo": { "full_name": "upstream/proj" } },
            "head": { "ref": "feature", "repo": { "full_name": "me/proj" } }
        });
        assert_eq!(head_branch_to_delete(&pr), None);
    }

    #[test]
    fn head_branch_to_delete_is_none_when_the_fork_was_deleted() {
        let pr = serde_json::json!({
            "base": { "repo": { "full_name": "upstream/proj" } },
            "head": { "ref": "main", "repo": null }
        });
        assert_eq!(head_branch_to_delete(&pr), None);
    }
}

#[cfg(test)]
mod checks_unavailable_tests {
    use super::{api_error_has_status, checks_unavailable};

    #[test]
    fn an_api_error_status_is_read_from_both_formats() {
        assert!(api_error_has_status(
            "GitHub API error (404): Not Found",
            404
        ));
        assert!(api_error_has_status("gh: Not Found (HTTP 404)", 404));
        assert!(!api_error_has_status(
            "gh api GET repos/o/r/contents/crash (404).md: HTTP 502",
            404
        ));
        assert!(!api_error_has_status(
            "GitHub API error (403): Forbidden",
            404
        ));
    }

    #[test]
    fn forbidden_or_not_found_means_no_checks_to_show() {
        assert!(checks_unavailable(
            "GitHub API error (403): Resource not accessible by personal access token"
        ));
        assert!(checks_unavailable("GitHub API error (404): Not Found"));
        assert!(checks_unavailable(
            "gh api check-runs: gh: Resource not accessible by integration (HTTP 403)"
        ));
    }

    #[test]
    fn rate_limits_oauth_restrictions_and_other_errors_are_failures() {
        assert!(!checks_unavailable(
            "GitHub API error (403): API rate limit exceeded for user"
        ));
        assert!(!checks_unavailable(
            "gh: You have exceeded a secondary rate limit (HTTP 403)"
        ));
        assert!(!checks_unavailable(
            "GitHub API error (403): the `X` organization has enabled OAuth App access restrictions"
        ));
        assert!(!checks_unavailable("GitHub API error (500): boom"));
        assert!(!checks_unavailable("curl: (6) Could not resolve host"));
    }
}

#[cfg(test)]
mod etag_key_tests {
    use super::etag_key;

    #[test]
    fn depends_on_the_token_without_containing_it() {
        let a = etag_key("https://api.github.com/x", "tok-a");
        let b = etag_key("https://api.github.com/x", "tok-b");
        assert_ne!(a, b);
        assert!(!a.contains("tok-a"));
        assert_eq!(a, etag_key("https://api.github.com/x", "tok-a"));
    }
}

#[cfg(test)]
mod etag_cache_tests {
    use super::EtagCache;

    #[test]
    fn evicts_the_least_recently_used_entry_only() {
        let mut c = EtagCache::new(2);
        c.insert("a".into(), "ea".into(), "A".into());
        c.insert("b".into(), "eb".into(), "B".into());
        assert!(c.get("a").is_some()); // a is now more recent than b
        c.insert("c".into(), "ec".into(), "C".into());
        assert!(c.get("b").is_none());
        assert_eq!(c.get("a"), Some(("ea".into(), "A".into())));
        assert_eq!(c.get("c"), Some(("ec".into(), "C".into())));
    }

    #[test]
    fn replacing_a_key_never_evicts() {
        let mut c = EtagCache::new(2);
        c.insert("a".into(), "1".into(), "A".into());
        c.insert("b".into(), "1".into(), "B".into());
        c.insert("a".into(), "2".into(), "A2".into());
        assert!(c.get("b").is_some());
        assert_eq!(c.get("a"), Some(("2".into(), "A2".into())));
    }
}

#[cfg(test)]
mod list_page_plan_tests {
    use super::list_page_plan;

    #[test]
    fn small_windows_are_one_page_from_the_start() {
        assert_eq!(list_page_plan(0, 10), (10, 1, 0));
        assert_eq!(list_page_plan(40, 10), (50, 1, 0));
    }

    /// Past 100: pages of 100, starting at the one holding `offset`, so
    /// "load more" never hits a wall or an empty page.
    #[test]
    fn past_100_it_starts_at_the_offsets_page() {
        assert_eq!(list_page_plan(100, 10), (100, 2, 100));
        assert_eq!(list_page_plan(1_250, 50), (100, 13, 1_200));
    }
}

#[cfg(test)]
mod with_rest_pr_tests {
    use super::*;
    use crate::worktree::test_support::TempRepo;

    /// `with_rest_pr` keys a parent's OAuth refusal on the parent only once
    /// the fork is known; it never makes a request to find out.
    #[test]
    fn the_cached_fork_parent_is_read_without_a_request() {
        let repo = TempRepo::new();
        let cwd = repo.path.to_str().unwrap();
        let origin = format!("gw-cfp-{}/proj", std::process::id());
        repo.git(&[
            "remote",
            "add",
            "origin",
            &format!("https://github.com/{origin}.git"),
        ]);
        assert_eq!(cached_fork_parent(cwd), None);
        let cache = FORK_INFO_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        cache.lock().unwrap().insert(
            origin.clone(),
            ForkInfo {
                is_fork: true,
                origin: origin.clone(),
                parent: "upstream/proj".to_string(),
            },
        );
        assert_eq!(cached_fork_parent(cwd).as_deref(), Some("upstream/proj"));
        cache.lock().unwrap().insert(
            origin.clone(),
            ForkInfo {
                is_fork: false,
                origin: origin.clone(),
                parent: String::new(),
            },
        );
        assert_eq!(cached_fork_parent(cwd), None);
        cache.lock().unwrap().remove(&origin);
    }
}

#[cfg(test)]
mod checkout_pr_head_tests {
    use super::{checkout_pr_head, prepare_pr_branch};
    use crate::worktree::test_support::{git_at, TempRepo};

    /// `repo` with a bare `origin` carrying `refs/pull/7/head` at a commit of
    /// a side branch. Returns (repo, bare, PR head sha).
    fn with_pr7() -> (TempRepo, std::path::PathBuf, String) {
        let repo = TempRepo::new();
        let bare = repo.add_bare_origin();
        repo.git(&["checkout", "-q", "-b", "side"]);
        let head = repo.commit("pr.txt", "1\n", "pr 1");
        repo.git(&["push", "-q", "origin", "side:refs/pull/7/head"]);
        repo.git(&["checkout", "-q", "main"]);
        repo.git(&["branch", "-q", "-D", "side"]);
        (repo, bare, head)
    }

    fn cwd(repo: &TempRepo) -> &str {
        repo.path.to_str().unwrap()
    }

    #[test]
    fn a_failed_checkout_leaves_no_new_branch_behind() {
        let (repo, _bare, _head) = with_pr7();
        // An untracked file the PR also adds: git refuses to overwrite it.
        std::fs::write(repo.path.join("pr.txt"), "mine\n").unwrap();
        let err = checkout_pr_head(cwd(&repo), "origin", 7).unwrap_err();
        assert!(err.contains("git checkout pr-7 failed"), "{err}");
        assert_eq!(repo.git(&["symbolic-ref", "--short", "HEAD"]), "main");
        assert_eq!(repo.git(&["branch", "--list", "pr-7"]), "");
    }

    #[test]
    fn creates_the_branch_at_the_pr_head() {
        let (repo, _bare, head) = with_pr7();
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), head);
        assert_eq!(repo.git(&["symbolic-ref", "--short", "HEAD"]), "pr-7");
    }

    #[test]
    fn moves_an_existing_branch_forward_checked_out_or_not() {
        let (repo, bare, _head) = with_pr7();
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        // The PR gains a commit.
        repo.git(&["checkout", "-q", "-b", "next", "pr-7"]);
        let next = repo.commit("pr.txt", "2\n", "pr 2");
        repo.git(&["push", "-q", "origin", "next:refs/pull/7/head"]);
        // On pr-7: fast-forwarded in place.
        repo.git(&["checkout", "-q", "pr-7"]);
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), next);
        // Not on pr-7: moved, then checked out.
        repo.git(&["checkout", "-q", "main"]);
        repo.git(&["branch", "-q", "-f", "pr-7", "pr-7~1"]);
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), next);
        assert_eq!(git_at(&bare, &["rev-parse", "refs/pull/7/head"]), next);
    }

    /// A `pr-7` from another PR #7 (the fork's own, before #262) or a
    /// force-pushed PR: refused with what to do, and left as it was.
    #[test]
    fn refuses_a_branch_with_commits_the_pr_does_not_have() {
        let (repo, _bare, _head) = with_pr7();
        repo.git(&["checkout", "-q", "-b", "pr-7", "main"]);
        let other = repo.commit("other.txt", "x\n", "another PR 7");
        repo.git(&["checkout", "-q", "main"]);
        let err = checkout_pr_head(cwd(&repo), "origin", 7).unwrap_err();
        assert!(err.contains("have diverged"), "{err}");
        assert!(err.contains("left as it is"), "{err}");
        assert_eq!(repo.git(&["rev-parse", "pr-7"]), other);
        assert_eq!(repo.git(&["symbolic-ref", "--short", "HEAD"]), "main");
    }

    /// The PR rewound (by anyone, its author or the user as maintainer):
    /// pr-7 ahead of a PR head that moved back is refused like a divergence,
    /// pr-7 left as it is.
    #[test]
    fn refuses_a_rewound_pr() {
        let (repo, bare, head) = with_pr7();
        repo.git(&["checkout", "-q", "-b", "next", &head]);
        repo.git(&["commit", "-q", "--allow-empty", "-m", "pr 2"]);
        let pr2 = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["push", "-q", "origin", "next:refs/pull/7/head"]);
        repo.git(&["checkout", "-q", "main"]);
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        repo.git(&["checkout", "-q", "main"]);
        // Rewound to the first commit.
        repo.git(&[
            "push",
            "-q",
            "-f",
            "origin",
            &format!("{head}:refs/pull/7/head"),
        ]);
        let err = checkout_pr_head(cwd(&repo), "origin", 7).unwrap_err();
        assert!(err.contains("rewound"), "{err}");
        assert_eq!(repo.git(&["rev-parse", "pr-7"]), pr2);
        assert_eq!(git_at(&bare, &["rev-parse", "refs/pull/7/head"]), head);
    }

    /// The user pushed part of their pr-7 work to the PR: the PR moved
    /// forward, pr-7 is still ahead of it — local work, not a rewind.
    #[test]
    fn a_pr_that_only_moved_forward_is_not_a_rewind() {
        let (repo, _bare, _head) = with_pr7();
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        let a = repo.commit("a.txt", "a\n", "A");
        let b = repo.commit("b.txt", "b\n", "B");
        repo.git(&["push", "-q", "origin", &format!("{a}:refs/pull/7/head")]);
        repo.git(&["checkout", "-q", "main"]);
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), b);
    }

    /// The task path prepares the branch and leaves the checkout alone.
    #[test]
    fn prepare_creates_the_branch_without_checking_it_out() {
        let (repo, _bare, head) = with_pr7();
        let local = prepare_pr_branch(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(local, "pr-7");
        assert_eq!(repo.git(&["rev-parse", "pr-7"]), head);
        assert_eq!(repo.git(&["symbolic-ref", "--short", "HEAD"]), "main");
        // No upstream: pushing to a fork is not supported.
        assert!(!repo
            .git(&["config", "--list"])
            .contains("branch.pr-7.merge"));
    }

    #[test]
    fn prepare_moves_a_branch_forward_and_refuses_a_diverged_one() {
        let (repo, _bare, _head) = with_pr7();
        prepare_pr_branch(cwd(&repo), "origin", 7).unwrap();
        repo.git(&["checkout", "-q", "-b", "next", "pr-7"]);
        let next = repo.commit("pr.txt", "2\n", "pr 2");
        repo.git(&["push", "-q", "origin", "next:refs/pull/7/head"]);
        repo.git(&["checkout", "-q", "main"]);
        prepare_pr_branch(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", "pr-7"]), next);
        assert_eq!(repo.git(&["symbolic-ref", "--short", "HEAD"]), "main");

        repo.git(&["checkout", "-q", "-b", "side8", "main"]);
        repo.commit("s.txt", "s\n", "PR 8");
        repo.git(&["push", "-q", "origin", "side8:refs/pull/8/head"]);
        repo.git(&["checkout", "-q", "-b", "pr-8", "main"]);
        let other = repo.commit("o.txt", "o\n", "another PR 8");
        repo.git(&["checkout", "-q", "main"]);
        let err = prepare_pr_branch(cwd(&repo), "origin", 8).unwrap_err();
        assert!(err.contains("have diverged"), "{err}");
        assert_eq!(repo.git(&["rev-parse", "pr-8"]), other);
    }

    /// A fork's PR lives on the parent: fetched by URL, no remote needed.
    #[test]
    fn prepare_fetches_from_a_repository_that_is_not_a_remote() {
        let (repo, bare, head) = with_pr7();
        repo.git(&["remote", "remove", "origin"]);
        let local = prepare_pr_branch(cwd(&repo), bare.to_str().unwrap(), 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", &local]), head);
    }

    /// The user's own commits on `pr-7` (ahead of the PR): checked out as
    /// they are, never refused or rewritten.
    #[test]
    fn checks_out_a_branch_ahead_of_the_pr_as_it_is() {
        let (repo, _bare, _head) = with_pr7();
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        let mine = repo.commit("mine.txt", "m\n", "my work");
        repo.git(&["checkout", "-q", "main"]);
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), mine);
        assert_eq!(repo.git(&["symbolic-ref", "--short", "HEAD"]), "pr-7");
        // Already on it: still fine.
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), mine);
        // A merge of main on top (others' commits): still local work.
        repo.git(&["checkout", "-q", "main"]);
        repo.commit("main.txt", "x\n", "main moves");
        repo.git(&["checkout", "-q", "pr-7"]);
        repo.git(&["merge", "-q", "--no-edit", "main"]);
        let merged = repo.git(&["rev-parse", "HEAD"]);
        repo.git(&["checkout", "-q", "main"]);
        checkout_pr_head(cwd(&repo), "origin", 7).unwrap();
        assert_eq!(repo.git(&["rev-parse", "HEAD"]), merged);
    }
}

#[cfg(test)]
mod redact_url_tests {
    use super::redact_url_userinfo;

    #[test]
    fn a_remote_url_shows_without_its_credentials() {
        assert_eq!(
            redact_url_userinfo("https://oauth2:glpat-SECRET@gitlab.example/team/app.git"),
            "https://gitlab.example/team/app.git"
        );
        assert_eq!(
            redact_url_userinfo("https://github.com/me/app.git"),
            "https://github.com/me/app.git"
        );
        assert_eq!(
            redact_url_userinfo("git@host:me/app.git"),
            "git@host:me/app.git"
        );
    }
}
