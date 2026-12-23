//! v4 — The commands that write the registry of opened repositories.
//!
//! A folder is opened by a native window only: the system's folder picker, or
//! a native question that lists the folders in full. The webview can neither
//! draw nor answer either, so a script in the page cannot open a folder by
//! itself. The dialogs are thin; what they decide is in functions that take
//! the question as a closure (`ask`), which the tests call.
//!
//! The texts of the questions are here in the app's 5 languages, like
//! `open_endpoint_prompt` (`ai_http.rs`): the webview passes a locale code,
//! never a text.

use crate::commands::ops::check_clone_destination;
use crate::repo_registry::{
    self as registry, is_outside_any_repository, repo_root_of, root_to_open, AdmitError, Kind,
    OpenedRepo, Registry, Saved, Shown, Via,
};
use crate::worktree::hooks::display_path;
use serde::Serialize;
use std::ops::Range;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

/// The most folders a migration takes: 10 tabs and 15 history entries.
const MAX_LISTED: usize = 25;

/// How long one listed folder has to answer. A sleeping disk may need more:
/// its repository is then opened by itself, later.
const LOOK_WAIT: Duration = Duration::from_secs(5);

/// The most lines of paths in one question. A native alert does not scroll:
/// a longer list would push its first lines or its buttons off the screen.
const MAX_LINES: usize = 12;

/// The most lines of one path: more is never shown.
const MAX_LINES_OF_ONE: usize = 4;

/// Letters on one line of a native alert, at the least.
const LINE_WIDTH: usize = 50;

// ─── Answers ──────────────────────────────────────────────────

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PickedFolder {
    /// The folder as the picker gave it: maybe a sub-folder of the repository.
    pub path: String,
    /// Whether the folder is now opened. `false` for one outside any
    /// repository, and for `purpose` = `scope`.
    pub registered: bool,
    /// Why access ends when the app quits, when it could not be saved.
    pub session_only: Option<String>,
}

#[derive(Serialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct ListedAnswer {
    /// The given paths the backend may now work in.
    pub admitted: Vec<String>,
    /// The others: missing, outside any repository, home-level, not shown
    /// because of their characters or their length, replaced since they were
    /// shown, or declined.
    pub left_out: Vec<String>,
    /// Those whose disk did not answer in time: in no question, so not opened.
    pub no_answer: Vec<String>,
    /// Repositories the question had no room for (`workspace-file`).
    pub remaining: usize,
    /// Why this ends when the app quits, when it could not be saved: what was
    /// opened, or that the migration took place.
    pub session_only: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AdmissionReport {
    pub path: String,
    /// `admitted`, `not-opened`, `not-a-repository` or `missing`.
    pub state: &'static str,
    /// Why access ends when the app quits, when what admits the folder could
    /// not be saved.
    pub session_only: Option<String>,
    /// Only in the answer to `without`: the opened folder that still covers
    /// this one, as the list spells it.
    pub covered_by: Option<String>,
}

/// The opened folders, for Settings.
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct OpenedList {
    pub repos: Vec<OpenedRepo>,
    /// Where a list that could not be read was moved, so that an empty list
    /// does not pass for one that nobody filled.
    pub set_aside: Option<String>,
}

/// A native question.
#[derive(Debug, Clone, PartialEq)]
struct Prompt {
    title: String,
    body: String,
    accept: String,
    decline: String,
}

type Ask<'a> = &'a dyn Fn(&Prompt) -> bool;

fn session_only(saved: Saved) -> Option<String> {
    match saved {
        Saved::Persisted => None,
        Saved::SessionOnly(why) => Some(why),
    }
}

// ─── Opening a folder ─────────────────────────────────────────

#[derive(Clone, Copy, Debug, PartialEq)]
enum Purpose {
    Repo,
    /// A folder with a `.gitwand-workspace.json`. Opens no repository.
    WorkspaceDir,
    /// A sub-folder of an opened repository. Registers nothing.
    Scope,
}

impl Purpose {
    fn parse(v: &str) -> Result<Self, String> {
        match v {
            "repo" => Ok(Purpose::Repo),
            "workspace-dir" => Ok(Purpose::WorkspaceDir),
            "scope" => Ok(Purpose::Scope),
            other => Err(format!("unknown purpose: {other}")),
        }
    }
}

/// Registers what the user just picked. `None` when they declined the second
/// question, which only a home-level repository asks. An error when the folder
/// is no longer what was picked, or what the question named.
fn open_picked(
    reg: &Registry,
    purpose: Purpose,
    picked: &Path,
    locale: Option<&str>,
    ask: Ask,
) -> Result<Option<PickedFolder>, String> {
    let answer = |registered, session_only| {
        Ok(Some(PickedFolder {
            path: display_path(picked),
            registered,
            session_only,
        }))
    };
    match purpose {
        Purpose::Scope => return answer(false, None),
        Purpose::WorkspaceDir => {
            let saved = reg.register(picked, Kind::WorkspaceDir, Via::Dialog)?;
            return answer(true, session_only(saved));
        }
        Purpose::Repo => {}
    }
    match reg.admit(picked) {
        // Already opened. Nothing to add, but a grant that could not be saved
        // before may be now.
        Ok(admission) => {
            reg.save_again();
            return answer(true, reg.session_only(admission.entry()));
        }
        Err(e @ AdmitError::Missing(_)) => return Err(e.to_string()),
        Err(AdmitError::NotOpened(_)) => {}
    }
    let Some(root) = root_to_open(picked) else {
        return answer(false, None);
    };
    let broad = reg.broad_folder(&root, picked);
    if let Some(home) = &broad {
        if !ask(&broad_prompt(locale, &display_path(home))) {
            return Ok(None);
        }
    }
    let shown = Shown {
        root,
        dir: picked.to_path_buf(),
        broad,
    };
    let (results, saved) = reg.register_all(&[shown], Via::Dialog, false);
    results.into_iter().collect::<Result<(), String>>()?;
    reg.admit(picked).map_err(|e| e.to_string())?;
    answer(true, session_only(saved))
}

// ─── Opening listed folders ───────────────────────────────────

#[derive(Debug)]
enum Listed {
    /// The tabs and the history of a version without a registry. Once.
    Migration(Vec<String>),
    /// The repositories named by the workspace file of this folder.
    WorkspaceFile(String),
}

impl Listed {
    fn parse(
        reason: &str,
        paths: Option<Vec<String>>,
        dir: Option<String>,
    ) -> Result<Self, String> {
        match (reason, paths, dir) {
            ("migration", Some(paths), None) => Ok(Listed::Migration(paths)),
            ("workspace-file", None, Some(dir)) => Ok(Listed::WorkspaceFile(dir)),
            ("migration", ..) => Err("migration takes paths".to_string()),
            // The backend reads the list itself.
            ("workspace-file", ..) => Err("workspace-file takes dir".to_string()),
            (other, ..) => Err(format!("unknown reason: {other}")),
        }
    }
}

/// What one listed folder turned out to be.
enum Looked {
    Admitted,
    /// The repository to ask about.
    Root(PathBuf),
    /// Nothing that a question may open.
    Nothing,
}

type Look = Arc<dyn Fn(&Registry, &str) -> Looked + Send + Sync>;

fn look_at(reg: &Registry, path: &str) -> Looked {
    if reg.admit(Path::new(path)).is_ok() {
        return Looked::Admitted;
    }
    listable_root(reg, path).map_or(Looked::Nothing, Looked::Root)
}

/// Looks at each folder on a thread of its own, `None` for one that takes
/// longer than `limit`: a dead network disk may never answer. What such a
/// thread finds later goes nowhere.
fn look_at_all(
    reg: &Registry,
    paths: &[String],
    look: &Look,
    limit: Duration,
) -> Vec<Option<Looked>> {
    let reg = Arc::new(reg.snapshot());
    let mut all = Vec::new();
    for part in paths.chunks(MAX_LISTED) {
        let (tx, rx) = mpsc::channel();
        for (i, path) in part.iter().cloned().enumerate() {
            let (tx, look, reg) = (tx.clone(), look.clone(), reg.clone());
            std::thread::spawn(move || tx.send((i, look(&reg, &path))));
        }
        drop(tx);
        let deadline = Instant::now() + limit;
        let mut found: Vec<_> = part.iter().map(|_| None).collect();
        while let Ok((i, looked)) =
            rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
        {
            found[i] = Some(looked);
        }
        all.append(&mut found);
    }
    all
}

/// Asks about every listed folder that can be opened this way, and registers
/// those the user accepts. A migration too long for one question asks several,
/// each answered for its own folders; a workspace file asks one per call.
fn admit_listed(
    reg: &Registry,
    listed: Listed,
    locale: Option<&str>,
    ask: Ask,
) -> Result<ListedAnswer, String> {
    let look: Look = Arc::new(look_at);
    admit_listed_in(reg, listed, locale, ask, &look, LOOK_WAIT)
}

fn admit_listed_in(
    reg: &Registry,
    listed: Listed,
    locale: Option<&str>,
    ask: Ask,
    look: &Look,
    limit: Duration,
) -> Result<ListedAnswer, String> {
    let migration = matches!(listed, Listed::Migration(_));
    let paths = match listed {
        Listed::Migration(paths) => {
            if reg.migrated() {
                return Err("the folders opened before were already asked about".to_string());
            }
            if paths.len() > MAX_LISTED {
                return Err(format!(
                    "too many folders: {} (at most {MAX_LISTED})",
                    paths.len()
                ));
            }
            paths
        }
        Listed::WorkspaceFile(dir) => workspace_repos(reg, &dir)?,
    };

    // The repositories to ask about, each once, with the paths they cover:
    // the question shows what is granted, not how the caller spelled it.
    let mut roots: Vec<(PathBuf, Vec<&String>)> = Vec::new();
    let mut answered = Vec::new();
    let mut no_answer = Vec::new();
    for (path, looked) in paths.iter().zip(look_at_all(reg, &paths, look, limit)) {
        match looked {
            Some(Looked::Root(root)) => match roots.iter_mut().find(|(r, _)| *r == root) {
                Some((_, covered)) => covered.push(path),
                None => roots.push((root, vec![path])),
            },
            Some(_) => {}
            None => {
                no_answer.push(path.clone());
                continue;
            }
        }
        answered.push(path.clone());
    }
    let names: Vec<String> = roots.iter().map(|(r, _)| display_path(r)).collect();
    let mut parts = questions(&names);
    if !migration {
        // One question at a time: the user decides whether to see the rest.
        parts.truncate(1);
    }
    let not_shown = roots.split_off(parts.last().map_or(0, |last| last.end));

    let mut answer = ListedAnswer {
        remaining: not_shown.len(),
        no_answer,
        ..Default::default()
    };
    let mut accepted = Vec::new();
    let mut opened: Vec<&String> = Vec::new();
    let count = parts.len();
    for (i, part) in parts.into_iter().enumerate() {
        let listed = &names[part.clone()];
        let prompt = if migration {
            migration_prompt(locale, listed, (i + 1, count))
        } else {
            workspace_prompt(locale, listed, not_shown.len())
        };
        if ask(&prompt) {
            accepted.extend(&roots[part]);
        }
    }
    if migration || !accepted.is_empty() {
        let via = if migration {
            Via::Migration
        } else {
            Via::WorkspaceFile
        };
        let shown: Vec<Shown> = accepted
            .iter()
            .map(|(root, _)| Shown {
                root: root.clone(),
                dir: root.clone(),
                broad: None,
            })
            .collect();
        let (results, saved) = reg.register_all(&shown, via, migration);
        for ((_, covered), result) in accepted.into_iter().zip(results) {
            match result {
                Ok(()) => opened.extend(covered),
                // One that changed meanwhile must not fail the others.
                Err(why) => eprintln!("[gitwand] not opened: {why}"),
            }
        }
        answer.session_only = session_only(saved);
    }
    let waits = |path: &String| not_shown.iter().any(|(_, c)| c.contains(&path));
    // Not at what was just opened: a disk that is slow now would come back as
    // one that did not answer.
    let is_opened = |path: &String| opened.contains(&path);
    let others: Vec<String> = answered
        .iter()
        .filter(|path| !is_opened(path))
        .cloned()
        .collect();
    let mut looked = look_at_all(reg, &others, look, limit).into_iter();
    for path in answered {
        if is_opened(&path) {
            answer.admitted.push(path);
            continue;
        }
        match looked.next().flatten() {
            Some(Looked::Admitted) => answer.admitted.push(path),
            None => answer.no_answer.push(path),
            Some(_) if !waits(&path) => answer.left_out.push(path),
            Some(_) => {}
        }
    }
    Ok(answer)
}

/// The lines `path` takes at most in a native alert, estimated: letters from
/// Hangul on (CJK, emoji) count double.
fn lines_of(path: &str) -> usize {
    let width: usize = path
        .chars()
        .map(|c| if c < '\u{1100}' { 1 } else { 2 })
        .sum();
    width.div_ceil(LINE_WIDTH)
}

/// Splits a list into questions of at most `MAX_LINES` lines each. Every path
/// has a line of its own, so that also bounds their number.
fn questions(paths: &[String]) -> Vec<Range<usize>> {
    let mut parts: Vec<Range<usize>> = Vec::new();
    let mut lines = 0;
    for (i, path) in paths.iter().enumerate() {
        let more = lines_of(path);
        match parts.last_mut() {
            Some(part) if lines + more <= MAX_LINES => {
                part.end = i + 1;
                lines += more;
            }
            _ => {
                parts.push(i..i + 1);
                lines = more;
            }
        }
    }
    parts
}

/// The repository a listed path would open. `None` when it is missing,
/// outside any repository, home-level (only the picker opens those), or when
/// a question could not show it truthfully.
fn listable_root(reg: &Registry, path: &str) -> Option<PathBuf> {
    let dir = Path::new(path);
    if !dir.is_absolute() || disguises(path) {
        return None;
    }
    let root = root_to_open(dir)?;
    let shown = display_path(&root);
    let clear = root.to_str().is_some() && !disguises(&shown);
    (clear && lines_of(&shown) <= MAX_LINES_OF_ONE && reg.broad_folder(&root, dir).is_none())
        .then_some(root)
}

/// Whether showing `path` could mislead: a control character or a line break
/// fakes a line of the list, a bidirectional mark reorders what is read, and
/// two names can differ by a character that shows nothing.
fn disguises(path: &str) -> bool {
    path.chars().any(|c| {
        c.is_control()
            || matches!(c,
                '\u{AD}' | '\u{34F}' | '\u{61C}' | '\u{115F}' | '\u{1160}' | '\u{180B}'..='\u{180F}'
                | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{206F}' | '\u{2800}' | '\u{3164}' | '\u{FEFF}' | '\u{FFA0}'
                | '\u{E0000}'..='\u{E007F}')
    })
}

/// The repositories a workspace file names. The backend reads it, from a
/// folder opened for that: the webview cannot hand in a list of its own.
fn workspace_repos(reg: &Registry, dir: &str) -> Result<Vec<String>, String> {
    if !Path::new(dir).is_absolute() {
        return Err(format!("dir must be absolute (got: {dir})"));
    }
    let canonical = Path::new(dir)
        .canonicalize()
        .map_err(|e| AdmitError::Missing(e.to_string()).to_string())?;
    if !reg.has_workspace_dir(&canonical) {
        return Err(AdmitError::NotOpened(canonical).to_string());
    }
    let file = crate::git::safe_repo_path(&display_path(&canonical), ".gitwand-workspace.json")?;
    let text =
        std::fs::read_to_string(&file).map_err(|e| format!("Failed to read workspace: {e}"))?;
    let config: crate::types::WorkspaceConfig =
        serde_json::from_str(&text).map_err(|e| format!("Failed to parse workspace: {e}"))?;
    Ok(config.repos.into_iter().map(|r| r.path).collect())
}

// ─── Reading and forgetting ───────────────────────────────────

fn admission_check(reg: &Registry, paths: Vec<String>) -> Vec<AdmissionReport> {
    let mut reports = reports_of(reg, paths);
    for report in &mut reports {
        report.covered_by = None;
    }
    reports
}

fn reports_of(reg: &Registry, paths: Vec<String>) -> Vec<AdmissionReport> {
    paths
        .into_iter()
        .map(|path| {
            let admission = reg.admit(Path::new(&path));
            let covered_by = admission.as_ref().ok().map(|a| a.entry().path.clone());
            let (state, session_only) = match admission {
                Ok(admission) => ("admitted", reg.session_only(admission.entry())),
                // Opening it would not help: there is nothing to open.
                Err(AdmitError::NotOpened(dir)) if is_outside_any_repository(&dir) => {
                    ("not-a-repository", None)
                }
                Err(AdmitError::NotOpened(_)) => ("not-opened", None),
                Err(AdmitError::Missing(_)) => ("missing", None),
            };
            AdmissionReport {
                path,
                state,
                session_only,
                covered_by,
            }
        })
        .collect()
}

/// `admission_check` had `gone` been forgotten. Nothing is granted, so nothing
/// is said of what is saved.
fn admission_check_without(reg: &Registry, paths: Vec<String>, gone: &str) -> Vec<AdmissionReport> {
    let mut reports = reports_of(&reg.without(gone), paths);
    for report in &mut reports {
        report.session_only = None;
    }
    reports
}

fn opened_list(reg: &Registry) -> Result<OpenedList, String> {
    Ok(OpenedList {
        repos: reg.list_saved()?,
        set_aside: reg.set_aside(),
    })
}

fn forget_repo(reg: &Registry, path: &str) -> Result<bool, String> {
    reg.forget(path)
        .map_err(|why| format!("{path} is forgotten only until GitWand quits: {why}"))
}

// ─── Clone and fork destinations ──────────────────────────────

/// The parent folders picked in this session. Never saved: picking one opens
/// nothing, it only lets a clone be written there.
static PICKED_PARENTS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

fn picked_parents() -> MutexGuard<'static, Vec<PathBuf>> {
    PICKED_PARENTS.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn remember_parent(picked: &Path) -> Result<String, String> {
    let canonical = picked
        .canonicalize()
        .map_err(|e| format!("cannot open {}: {e}", picked.display()))?;
    let mut parents = picked_parents();
    if !parents.contains(&canonical) {
        parents.push(canonical);
    }
    Ok(display_path(picked))
}

/// Where a clone to `dest` may be written: a new folder, directly in a parent
/// the user picked. Returned canonical, so that nothing is resolved twice.
pub(crate) fn clone_destination(dest: &str) -> Result<PathBuf, String> {
    clone_destination_in(registry::global(), dest)
}

fn clone_destination_in(reg: &Registry, dest: &str) -> Result<PathBuf, String> {
    let path = Path::new(dest);
    if !path.is_absolute() {
        return Err(format!("destination must be absolute (got: {dest})"));
    }
    check_clone_destination(dest)?;
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(format!("invalid destination: {dest}"));
    };
    let parent = parent
        .canonicalize()
        .map_err(|e| format!("destination does not resolve: {e}"))?;
    if !picked_parents().contains(&parent) {
        return Err(format!(
            "choose the destination folder again: {} was not picked in this session",
            display_path(&parent)
        ));
    }
    let target = parent.join(name);
    reg.new_folder(&target.to_string_lossy(), false)?;
    let free = match target.symlink_metadata() {
        // A symlink is not a folder here: it could lead anywhere.
        Ok(m) => m.is_dir() && std::fs::read_dir(&target).is_ok_and(|mut d| d.next().is_none()),
        Err(_) => true,
    };
    if !free {
        return Err(format!(
            "destination path '{dest}' already exists and is not an empty directory"
        ));
    }
    Ok(target)
}

/// Opens the repository just cloned to `target` (from `clone_destination`).
/// Nothing is opened when no repository was made exactly there.
pub(crate) fn register_clone(target: &Path) {
    register_clone_in(registry::global(), target);
}

fn register_clone_in(reg: &Registry, target: &Path) {
    // Not a link, and in the folder it was given: it leads nowhere else. Its
    // last name is not compared, the disk may spell it another way (case,
    // accents).
    let is_folder = target.symlink_metadata().is_ok_and(|m| m.is_dir());
    let own = match target.canonicalize() {
        Ok(own) if is_folder && own.parent() == target.parent() => own,
        _ => return,
    };
    if repo_root_of(&own).as_ref() != Some(&own) {
        return;
    }
    // From here on `own` is checked, and registered as it is.
    let made = Shown {
        dir: own.clone(),
        broad: reg.broad_folder(&own, &own),
        root: own,
    };
    let (results, saved) = reg.register_all(&[made], Via::Clone, false);
    let refused = results.into_iter().find_map(Result::err);
    if let Some(why) = refused.or(session_only(saved)) {
        eprintln!(
            "[gitwand] {} is not saved as opened: {why}",
            target.display()
        );
    }
}

// ─── Questions ────────────────────────────────────────────────

/// Fills a template. The paths go last, so that nothing in them is replaced.
fn fill(template: &str, n: usize, paths: &str) -> String {
    template
        .replace("{n}", &n.to_string())
        .replace("{paths}", paths)
}

fn prompt(title: &str, body: String, accept: &str, decline: &str) -> Prompt {
    Prompt {
        title: title.to_string(),
        body,
        accept: accept.to_string(),
        decline: decline.to_string(),
    }
}

/// `part`: which question this is, and out of how many.
fn migration_prompt(locale: Option<&str>, paths: &[String], part: (usize, usize)) -> Prompt {
    let (one, many, numbered, accept, decline) = match locale.unwrap_or("en") {
        "fr" => (
            [
                "Garder l'accès à ce dossier\u{a0}?",
                "GitWand gardera l'accès à ce dossier\u{a0}:\n\n{paths}\n\nDésormais, il ne travaille que dans les dossiers que vous ouvrez. Vous pourrez aussi ouvrir celui-ci plus tard.",
            ],
            [
                "Garder l'accès à ces dossiers\u{a0}?",
                "GitWand gardera l'accès à ces {n} dossiers\u{a0}:\n\n{paths}\n\nDésormais, il ne travaille que dans les dossiers que vous ouvrez. Vous pourrez aussi ouvrir chacun d'eux plus tard.",
            ],
            "Question {i} sur {count}.",
            "Garder",
            "Pas maintenant",
        ),
        "es" => (
            [
                "¿Mantener el acceso a esta carpeta?",
                "GitWand mantendrá el acceso a esta carpeta:\n\n{paths}\n\nA partir de ahora solo trabaja en las carpetas que abras. También podrás abrir esta más tarde.",
            ],
            [
                "¿Mantener el acceso a estas carpetas?",
                "GitWand mantendrá el acceso a estas {n} carpetas:\n\n{paths}\n\nA partir de ahora solo trabaja en las carpetas que abras. También podrás abrir cada una más tarde.",
            ],
            "Pregunta {i} de {count}.",
            "Mantener",
            "Ahora no",
        ),
        "pt-BR" => (
            [
                "Manter o acesso a esta pasta?",
                "O GitWand manterá o acesso a esta pasta:\n\n{paths}\n\nA partir de agora, ele só trabalha nas pastas que você abrir. Você também poderá abrir esta mais tarde.",
            ],
            [
                "Manter o acesso a estas pastas?",
                "O GitWand manterá o acesso a estas {n} pastas:\n\n{paths}\n\nA partir de agora, ele só trabalha nas pastas que você abrir. Você também poderá abrir cada uma mais tarde.",
            ],
            "Pergunta {i} de {count}.",
            "Manter",
            "Agora não",
        ),
        "zh-CN" => (
            [
                "保留对此文件夹的访问权限？",
                "GitWand 将保留对此文件夹的访问权限：\n\n{paths}\n\n从现在起，它只在你打开的文件夹中工作。你也可以稍后再打开此文件夹。",
            ],
            [
                "保留对这些文件夹的访问权限？",
                "GitWand 将保留对以下 {n} 个文件夹的访问权限：\n\n{paths}\n\n从现在起，它只在你打开的文件夹中工作。你也可以稍后再逐个打开它们。",
            ],
            "第 {i} 个问题，共 {count} 个。",
            "保留",
            "暂不",
        ),
        _ => (
            [
                "Keep access to this folder?",
                "GitWand will keep access to this folder:\n\n{paths}\n\nFrom now on it works only in folders you open. You can also open this one later.",
            ],
            [
                "Keep access to these folders?",
                "GitWand will keep access to these {n} folders:\n\n{paths}\n\nFrom now on it works only in folders you open. You can also open each of them later.",
            ],
            "Question {i} of {count}.",
            "Keep",
            "Not now",
        ),
    };
    let [title, body] = if paths.len() == 1 { one } else { many };
    let mut body = fill(body, paths.len(), &paths.join("\n"));
    let (i, count) = part;
    if count > 1 {
        let numbered = numbered
            .replace("{i}", &i.to_string())
            .replace("{count}", &count.to_string());
        body = format!("{numbered}\n\n{body}");
    }
    prompt(title, body, accept, decline)
}

/// `more`: how many repositories of the file the question does not list.
fn workspace_prompt(locale: Option<&str>, paths: &[String], more: usize) -> Prompt {
    let (one, many, intro, rest, accept, decline) = match locale.unwrap_or("en") {
        "fr" => (
            [
                "Ouvrir le dépôt de cet espace de travail\u{a0}?",
                "Ouvrez-le seulement si vous le reconnaissez.",
            ],
            [
                "Ouvrir les dépôts de cet espace de travail\u{a0}?",
                "Ouvrez-les seulement si vous les reconnaissez.",
            ],
            "Pas encore ouverts dans cet espace de travail ({n})\u{a0}:",
            "Non listés ici, et pas ouverts par cette réponse\u{a0}: {n}",
            "Ouvrir",
            "Pas maintenant",
        ),
        "es" => (
            [
                "¿Abrir el repositorio de este espacio de trabajo?",
                "Ábrelo solo si lo reconoces.",
            ],
            [
                "¿Abrir los repositorios de este espacio de trabajo?",
                "Ábrelos solo si los reconoces.",
            ],
            "Aún sin abrir de este espacio de trabajo ({n}):",
            "No listados aquí, y esta respuesta no los abre: {n}",
            "Abrir",
            "Ahora no",
        ),
        "pt-BR" => (
            [
                "Abrir o repositório deste espaço de trabalho?",
                "Abra-o somente se você o reconhecer.",
            ],
            [
                "Abrir os repositórios deste espaço de trabalho?",
                "Abra-os somente se você os reconhecer.",
            ],
            "Ainda não abertos deste espaço de trabalho ({n}):",
            "Não listados aqui, e esta resposta não os abre: {n}",
            "Abrir",
            "Agora não",
        ),
        "zh-CN" => (
            ["打开此工作区的这个仓库？", "仅当你认得它时才打开。"],
            ["打开此工作区的仓库？", "仅当你认得它们时才打开。"],
            "此工作区中尚未打开的仓库（{n}）：",
            "未在此列出、且不会因本次回答而打开的仓库：{n}",
            "打开",
            "暂不",
        ),
        _ => (
            [
                "Open the repository of this workspace?",
                "Open it only if you recognise it.",
            ],
            [
                "Open the repositories of this workspace?",
                "Open them only if you recognise them.",
            ],
            "Not opened yet from this workspace ({n}):",
            "Not listed here, and not opened by this answer: {n}",
            "Open",
            "Not now",
        ),
    };
    let mut list = paths.join("\n");
    if more > 0 {
        list = format!("{list}\n\n{}", rest.replace("{n}", &more.to_string()));
    }
    let n = paths.len() + more;
    let [title, end] = if n == 1 { one } else { many };
    let body = fill(&format!("{intro}\n\n{{paths}}\n\n{end}"), n, &list);
    prompt(title, body, accept, decline)
}

fn broad_prompt(locale: Option<&str>, path: &str) -> Prompt {
    let (title, body, accept, decline) = match locale.unwrap_or("en") {
        "fr" => (
            "Ouvrir votre dossier personnel comme dépôt\u{a0}?",
            "{path}\n\nCe dépôt couvre vos fichiers personnels. GitWand n'y lira et n'y écrira que les fichiers suivis par git. Un terminal ouvert à cet endroit n'est pas limité.",
            "Ouvrir",
            "Annuler",
        ),
        "es" => (
            "¿Abrir tu carpeta personal como repositorio?",
            "{path}\n\nEste repositorio abarca tus archivos personales. GitWand solo leerá y escribirá en él los archivos que git sigue. Un terminal abierto ahí no tiene límites.",
            "Abrir",
            "Cancelar",
        ),
        "pt-BR" => (
            "Abrir sua pasta pessoal como repositório?",
            "{path}\n\nEste repositório abrange seus arquivos pessoais. O GitWand só vai ler e gravar nele os arquivos rastreados pelo git. Um terminal aberto ali não é limitado.",
            "Abrir",
            "Cancelar",
        ),
        "zh-CN" => (
            "将你的个人文件夹作为仓库打开？",
            "{path}\n\n此仓库涵盖你的个人文件。GitWand 只会读写其中由 git 跟踪的文件。在那里打开的终端不受限制。",
            "打开",
            "取消",
        ),
        _ => (
            "Open your home folder as a repository?",
            "{path}\n\nThis repository covers your personal files. GitWand will read and write only the files git tracks in it. A terminal opened there is not limited.",
            "Open",
            "Cancel",
        ),
    };
    prompt(title, body.replace("{path}", path), accept, decline)
}

/// What the system's folder picker is for. `None`: the parent of a clone.
fn picker_title(purpose: Option<Purpose>, locale: Option<&str>) -> &'static str {
    let [repo, workspace, scope, parent] = match locale.unwrap_or("en") {
        "fr" => [
            "Ouvrir un dépôt",
            "Choisir le dossier de l'espace de travail",
            "Choisir un dossier de ce dépôt",
            "Choisir où placer le nouveau dossier",
        ],
        "es" => [
            "Abrir un repositorio",
            "Elegir la carpeta del espacio de trabajo",
            "Elegir una carpeta de este repositorio",
            "Elegir dónde poner la carpeta nueva",
        ],
        "pt-BR" => [
            "Abrir um repositório",
            "Escolher a pasta do espaço de trabalho",
            "Escolher uma pasta deste repositório",
            "Escolher onde colocar a nova pasta",
        ],
        "zh-CN" => [
            "打开仓库",
            "选择工作区文件夹",
            "选择此仓库中的文件夹",
            "选择新文件夹的存放位置",
        ],
        _ => [
            "Open a repository",
            "Choose the workspace folder",
            "Choose a folder in this repository",
            "Choose where to put the new folder",
        ],
    };
    match purpose {
        Some(Purpose::Repo) => repo,
        Some(Purpose::WorkspaceDir) => workspace,
        Some(Purpose::Scope) => scope,
        None => parent,
    }
}

// ─── Native dialogs ───────────────────────────────────────────
//
// Attached to the window the request came from: on Windows a dialog without a
// parent can open behind the app. All of them block: call from a blocking
// thread.

fn ask_native(window: &tauri::WebviewWindow, p: &Prompt) -> bool {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    window
        .dialog()
        .message(&p.body)
        .parent(window)
        .title(&p.title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            p.accept.clone(),
            p.decline.clone(),
        ))
        .blocking_show()
}

/// The system's folder picker, starting at `start` or its nearest folder that
/// exists. `None` when the user cancels.
fn pick_native(
    window: &tauri::WebviewWindow,
    title: &str,
    start: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = window.dialog().file().set_parent(window).set_title(title);
    if let Some(dir) = start
        .map(Path::new)
        .filter(|p| p.is_absolute())
        .and_then(|p| p.ancestors().find(|a| a.is_dir()))
    {
        dialog = dialog.set_directory(dir);
    }
    dialog
        .blocking_pick_folder()
        .map(|picked| picked.into_path().map_err(|e| e.to_string()))
        .transpose()
}

/// Held while a picker or a question is on screen, until its answer is
/// recorded: a script calling in a loop, or a page reloaded meanwhile, does
/// not stack windows, nor put one over another.
static WINDOW_ON_SCREEN: Mutex<()> = Mutex::new(());

fn one_window() -> Result<MutexGuard<'static, ()>, String> {
    match WINDOW_ON_SCREEN.try_lock() {
        Ok(guard) => Ok(guard),
        Err(TryLockError::Poisoned(e)) => Ok(e.into_inner()),
        Err(TryLockError::WouldBlock) => {
            Err("another window about folders is already on screen".to_string())
        }
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

// ─── Commands ─────────────────────────────────────────────────

/// Shows the folder picker and opens what the user picks. `purpose` is
/// `repo`, `workspace-dir` or `scope`; `locale` is the app's language, for the
/// title and the question about a home-level repository. `None`: cancelled.
#[tauri::command]
pub(crate) async fn repo_open_dialog(
    window: tauri::WebviewWindow,
    purpose: String,
    locale: Option<String>,
    start_dir: Option<String>,
) -> Result<Option<PickedFolder>, String> {
    blocking(move || {
        let purpose = Purpose::parse(&purpose)?;
        let _on_screen = one_window()?;
        let title = picker_title(Some(purpose), locale.as_deref());
        let Some(picked) = pick_native(&window, title, start_dir.as_deref())? else {
            return Ok(None);
        };
        let ask = |p: &Prompt| ask_native(&window, p);
        open_picked(
            registry::global(),
            purpose,
            &picked,
            locale.as_deref(),
            &ask,
        )
    })
    .await
}

/// Shows the folder picker for the parent folder of a clone or a fork, and
/// remembers it until the app quits. `locale`: the language of its title.
#[tauri::command]
pub(crate) async fn repo_pick_parent_dialog(
    window: tauri::WebviewWindow,
    locale: Option<String>,
    start_dir: Option<String>,
) -> Result<Option<String>, String> {
    blocking(move || {
        let _on_screen = one_window()?;
        let title = picker_title(None, locale.as_deref());
        pick_native(&window, title, start_dir.as_deref())?
            .map(|picked| remember_parent(&picked))
            .transpose()
    })
    .await
}

/// Asks to open several folders at once. `reason` is `migration` (with
/// `paths`, accepted once) or `workspace-file` (with `dir`, whose file the
/// backend reads).
#[tauri::command]
pub(crate) async fn repo_admit_listed(
    window: tauri::WebviewWindow,
    reason: String,
    paths: Option<Vec<String>>,
    dir: Option<String>,
    locale: Option<String>,
) -> Result<ListedAnswer, String> {
    blocking(move || {
        let listed = Listed::parse(&reason, paths, dir)?;
        let _on_screen = one_window()?;
        let ask = |p: &Prompt| ask_native(&window, p);
        admit_listed(registry::global(), listed, locale.as_deref(), &ask)
    })
    .await
}

/// Whether the backend may work in each of `paths`; with `without`, whether it
/// still could had that folder been forgotten. Changes nothing.
#[tauri::command]
pub(crate) async fn repo_admission_check(
    paths: Vec<String>,
    without: Option<String>,
) -> Result<Vec<AdmissionReport>, String> {
    blocking(move || {
        let reg = registry::global();
        Ok(match without {
            Some(gone) => admission_check_without(reg, paths, &gone),
            None => admission_check(reg, paths),
        })
    })
    .await
}

/// The opened folders, as they are stored. None is looked at: a disk that does
/// not answer would hold up the whole list. `repo_admission_check` says of each
/// whether it is there.
#[tauri::command]
pub(crate) async fn repo_registry_list() -> Result<OpenedList, String> {
    blocking(|| opened_list(registry::global())).await
}

/// Removes access to `path`, spelled as `repo_registry_list` gives it.
/// `false` when it was not in the list; an error when it could not be removed
/// from the file, so that nobody is told it was.
#[tauri::command]
pub(crate) async fn repo_registry_forget(path: String) -> Result<bool, String> {
    blocking(move || forget_repo(registry::global(), &path)).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::repo_registry::plain_path;
    use crate::worktree::test_support::{git_at, TempRepo};
    use std::cell::RefCell;

    const LOCALES: [&str; 5] = ["en", "fr", "es", "pt-BR", "zh-CN"];

    fn never(p: &Prompt) -> bool {
        panic!("asked: {p:?}")
    }

    /// Memory-only, with a home directory no test uses.
    fn reg() -> Registry {
        Registry::new(None)
    }

    fn init(dir: &Path) -> String {
        std::fs::create_dir_all(dir).unwrap();
        git_at(dir, &["init", "-q", "-b", "main"]);
        plain_path(dir)
    }

    fn open(r: &Registry, dir: &Path, ask: Ask) -> Option<PickedFolder> {
        open_picked(r, Purpose::Repo, dir, None, ask).unwrap()
    }

    fn paths_of(r: &Registry) -> Vec<String> {
        r.list().into_iter().map(|e| e.path).collect()
    }

    fn migrate(r: &Registry, paths: &[&str], ask: Ask) -> Result<ListedAnswer, String> {
        let paths = paths.iter().map(|p| p.to_string()).collect();
        admit_listed(r, Listed::Migration(paths), None, ask)
    }

    // ── Picker ──

    #[test]
    fn picking_a_subfolder_or_a_linked_worktree_registers_the_main_root() {
        let repo = TempRepo::new();
        repo.commit("src/a.txt", "a", "a");
        let wt = repo.sandbox.join("wt");
        repo.git(&["worktree", "add", "-q", wt.to_str().unwrap()]);
        for picked in [repo.path.join("src"), wt.join("src"), repo.path.clone()] {
            let r = reg();
            let got = open(&r, &picked, &never).unwrap();
            assert_eq!(got.path, display_path(&picked));
            assert!(got.registered);
            // No file in a test: the answer says the grant is not saved.
            assert!(got.session_only.is_some());
            assert_eq!(paths_of(&r), [plain_path(&repo.path)]);
            assert_eq!(r.list()[0].via, Via::Dialog);
            assert!(r.admit(&picked).is_ok());
        }
    }

    #[test]
    fn a_pick_always_ends_admitted() {
        // An outside worktree of a submodule, and one of a repository whose
        // git folder is kept elsewhere.
        let repo = TempRepo::new();
        let lib = TempRepo::new();
        repo.git(&[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "-q",
            lib.path.to_str().unwrap(),
            "sub",
        ]);
        let sub_wt = repo.sandbox.join("sub-wt");
        git_at(
            &repo.path.join("sub"),
            &["worktree", "add", "-q", sub_wt.to_str().unwrap()],
        );
        let split = repo.sandbox.join("split");
        git_at(
            &repo.sandbox,
            &[
                "clone",
                "-q",
                "--separate-git-dir=split.git",
                lib.path.to_str().unwrap(),
                "split",
            ],
        );
        let split_wt = repo.sandbox.join("split-wt");
        git_at(
            &split,
            &["worktree", "add", "-q", split_wt.to_str().unwrap()],
        );
        for picked in [sub_wt, split, split_wt, repo.path.join("sub")] {
            let r = reg();
            let got = open(&r, &picked, &never).unwrap();
            assert!(got.registered, "{}", picked.display());
            assert!(r.admit(&picked).is_ok(), "{}", picked.display());
            assert_eq!(r.list().len(), 1, "{:?}", paths_of(&r));
            // Never git's own folder of the submodule.
            assert!(!r.list()[0].path.contains(".git/"), "{:?}", paths_of(&r));
        }
    }

    #[test]
    fn picking_an_opened_folder_adds_and_asks_nothing() {
        let repo = TempRepo::new();
        std::fs::create_dir(repo.path.join("src")).unwrap();
        let r = Registry::new(Some(repo.path.clone()));
        open(&r, &repo.path, &|_| true).unwrap();
        assert!(open(&r, &repo.path.join("src"), &never).unwrap().registered);
        assert_eq!(r.list().len(), 1);
    }

    #[test]
    fn picking_again_saves_a_grant_that_was_not() {
        let repo = TempRepo::new();
        let blocker = repo.sandbox.join("blocker");
        std::fs::write(&blocker, "x").unwrap();
        let r = reg();
        r.init_store(blocker.join("opened-repos.json"));
        let got = open(&r, &repo.path, &never).unwrap();
        assert!(got.registered && got.session_only.is_some());
        std::fs::remove_file(&blocker).unwrap();
        assert_eq!(open(&r, &repo.path, &never).unwrap().session_only, None);
    }

    #[test]
    fn picking_a_saved_folder_waits_for_no_other_process() {
        let repo = TempRepo::new();
        let r = reg();
        r.init_store(repo.sandbox.join("opened-repos.json"));
        assert_eq!(open(&r, &repo.path, &never).unwrap().session_only, None);
        let lock = std::fs::File::create(repo.sandbox.join("opened-repos.json.lock")).unwrap();
        lock.lock().unwrap();
        let start = std::time::Instant::now();
        assert_eq!(open(&r, &repo.path, &never).unwrap().session_only, None);
        assert!(start.elapsed() < std::time::Duration::from_millis(1500));

        // Another folder cannot be saved now, which says nothing of the first.
        let b = repo.sandbox.join("b");
        init(&b);
        assert!(open(&r, &b, &never).unwrap().session_only.is_some());
        assert_eq!(open(&r, &repo.path, &never).unwrap().session_only, None);
    }

    #[test]
    fn a_folder_outside_any_repository_is_returned_unregistered() {
        let repo = TempRepo::new();
        let plain = repo.sandbox.join("plain");
        std::fs::create_dir(&plain).unwrap();
        let r = reg();
        let got = open(&r, &plain, &never).unwrap();
        assert_eq!(got.path, display_path(&plain));
        assert!(!got.registered);
        assert!(r.list().is_empty());
    }

    #[test]
    fn a_home_level_repository_needs_a_second_answer() {
        let repo = TempRepo::new();
        std::fs::create_dir(repo.path.join("docs")).unwrap();
        for picked in [repo.path.clone(), repo.path.join("docs")] {
            let r = Registry::new(Some(repo.path.clone()));
            let asked = RefCell::new(Vec::new());
            let no = |p: &Prompt| {
                asked.borrow_mut().push(p.clone());
                false
            };
            assert_eq!(open(&r, &picked, &no), None);
            assert_eq!(
                *asked.borrow(),
                [broad_prompt(None, &plain_path(&repo.path))]
            );
            assert!(r.list().is_empty());

            assert!(open(&r, &picked, &|_| true).unwrap().registered);
            assert!(r.list()[0].broad);
        }
    }

    #[test]
    fn a_worktree_on_the_home_directory_needs_a_second_answer_too() {
        let dot = TempRepo::new();
        let home = dot.sandbox.join("home");
        dot.git(&["worktree", "add", "-q", home.to_str().unwrap()]);
        std::fs::create_dir(home.join("notes")).unwrap();
        let shown = broad_prompt(None, &plain_path(&home));
        for picked in [home.clone(), home.join("notes")] {
            let r = Registry::new(Some(home.clone()));
            let no = |p: &Prompt| {
                assert_eq!(*p, shown);
                false
            };
            assert_eq!(open(&r, &picked, &no), None);
            assert!(r.list().is_empty());
            // And a list never opens it.
            let given = display_path(&picked);
            assert_eq!(migrate(&r, &[&given], &never).unwrap().left_out, [given]);

            assert!(open(&r, &picked, &|_| true).unwrap().registered);
            assert_eq!(paths_of(&r), [plain_path(&dot.path)]);
            assert!(r.admit(&picked).unwrap().entry().broad);
        }
    }

    #[test]
    fn scope_registers_nothing_and_workspace_dir_opens_no_repository() {
        let repo = TempRepo::new();
        let r = reg();
        let got = open_picked(&r, Purpose::Scope, &repo.path, None, &never).unwrap();
        assert!(!got.unwrap().registered);
        assert!(r.list().is_empty());

        let got = open_picked(&r, Purpose::WorkspaceDir, &repo.path, None, &never).unwrap();
        assert!(got.unwrap().registered);
        assert_eq!(r.list()[0].kind, Kind::WorkspaceDir);
        assert!(r.admit(&repo.path).is_err());
        assert!(Purpose::parse("parent").is_err());
    }

    // ── Migration ──

    #[test]
    fn migration_opens_what_it_can_and_leaves_the_rest_out() {
        let repo = TempRepo::new();
        let a = init(&repo.sandbox.join("a"));
        let gone = display_path(&repo.sandbox.join("gone"));
        let plain = repo.sandbox.join("plain");
        std::fs::create_dir(&plain).unwrap();
        let plain = display_path(&plain);
        let sub = repo.path.join("src");
        std::fs::create_dir(&sub).unwrap();
        let (main, sub) = (plain_path(&repo.path), display_path(&sub));
        let r = reg();
        let asked = RefCell::new(Vec::new());
        let yes = |p: &Prompt| {
            asked.borrow_mut().push(p.clone());
            true
        };
        let got = migrate(&r, &[&gone, &a, &plain, &sub, "rel", &main], &yes).unwrap();
        assert_eq!(got.admitted, [a.clone(), sub, main.clone()]);
        assert_eq!(got.left_out, [gone, plain, "rel".to_string()]);
        assert_eq!(got.remaining, 0);
        assert!(got.session_only.is_some());
        // One question, naming each repository once.
        assert_eq!(
            *asked.borrow(),
            [migration_prompt(None, &[a, main], (1, 1))]
        );
        assert!(r.list().iter().all(|e| e.via == Via::Migration));
        assert!(r.migrated());
    }

    #[test]
    fn migration_leaves_a_home_level_repository_out() {
        let repo = TempRepo::new();
        std::fs::create_dir(repo.path.join("docs")).unwrap();
        let a = init(&repo.path.join("a"));
        let r = Registry::new(Some(repo.path.clone()));
        let home = plain_path(&repo.path);
        let docs = plain_path(&repo.path.join("docs"));
        let yes = |p: &Prompt| {
            assert_eq!(*p, migration_prompt(None, std::slice::from_ref(&a), (1, 1)));
            true
        };
        let got = migrate(&r, &[&home, &docs, &a], &yes).unwrap();
        assert_eq!(got.admitted, [a.as_str()]);
        assert_eq!(got.left_out, [home, docs]);
    }

    #[test]
    fn migration_runs_once_whatever_the_answer() {
        let repo = TempRepo::new();
        let main = plain_path(&repo.path);

        let r = reg();
        let got = migrate(&r, &[&main], &|_| false).unwrap();
        assert_eq!((got.admitted.len(), got.left_out), (0, vec![main.clone()]));
        assert!(r.list().is_empty() && r.migrated());
        assert!(migrate(&r, &[&main], &never).is_err());

        let r = reg();
        let got = migrate(&r, &[], &never).unwrap();
        assert_eq!((got.admitted.len(), got.left_out.len()), (0, 0));
        assert!(r.migrated());
        assert!(migrate(&r, &[], &never).is_err());
    }

    #[test]
    fn migration_takes_at_most_25_paths() {
        let r = reg();
        let err = migrate(&r, &["/x"; 26], &never).unwrap_err();
        assert!(err.contains("26"), "{err}");
        assert!(!r.migrated());
    }

    #[cfg(unix)]
    #[test]
    fn a_path_that_could_disguise_the_list_is_never_shown() {
        let repo = TempRepo::new();
        let mut bad: Vec<String> = [
            '\n', '\u{1b}', '\u{202e}', '\u{2066}', '\u{200f}', '\u{2028}',
        ]
        .iter()
        .map(|c| init(&repo.sandbox.join(format!("x{c}y"))))
        .collect();
        // A clean spelling of a disguised folder.
        let link = repo.sandbox.join("link");
        std::os::unix::fs::symlink(&bad[0], &link).unwrap();
        bad.push(display_path(&link));
        let r = reg();
        let given: Vec<&str> = bad.iter().map(String::as_str).collect();
        let got = migrate(&r, &given, &never).unwrap();
        assert_eq!(got.left_out, bad);
        assert!(r.list().is_empty());
        assert!(!disguises("/Users/léa/プロジェクト/a b"));
    }

    #[test]
    fn a_blank_or_zero_width_character_is_never_shown() {
        let mut hidden: Vec<char> =
            "\u{200b}\u{200c}\u{200d}\u{2060}\u{feff}\u{ad}\u{2800}\u{3164}\
            \u{34f}\u{115f}\u{1160}\u{ffa0}"
                .chars()
                .collect();
        hidden.extend('\u{180b}'..='\u{180f}');
        hidden.extend('\u{2061}'..='\u{2064}');
        hidden.extend('\u{206a}'..='\u{206f}');
        hidden.extend('\u{e0000}'..='\u{e007f}');
        for c in hidden {
            assert!(disguises(&format!("/x{c}y")), "{c:?}");
        }
        assert!(!disguises("/e\u{301}/한/ᄒ"));
    }

    #[cfg(unix)]
    fn swap(folder: &Path, target: &Path) {
        std::fs::rename(folder, folder.with_extension("old")).unwrap();
        std::os::unix::fs::symlink(target, folder).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_listed_folder_replaced_during_the_question_is_left_out() {
        let home = TempRepo::new();
        let r = Registry::new(Some(home.path.clone()));
        let a = init(&home.sandbox.join("a"));
        let b = init(&home.sandbox.join("b"));
        let swapping = |_: &Prompt| {
            swap(Path::new(&a), &home.path);
            true
        };
        let got = migrate(&r, &[&a, &b], &swapping).unwrap();
        assert_eq!((got.admitted, got.left_out), (vec![b.clone()], vec![a]));
        assert_eq!(paths_of(&r), [b]);
    }

    #[cfg(unix)]
    #[test]
    fn a_listed_folder_that_becomes_a_worktree_of_another_is_left_out() {
        let other = TempRepo::new();
        let r = reg();
        let a = init(&other.sandbox.join("a"));
        let turning = |_: &Prompt| {
            std::fs::remove_dir_all(&a).unwrap();
            other.git(&["worktree", "add", "-q", &a]);
            true
        };
        let got = migrate(&r, &[&a], &turning).unwrap();
        assert_eq!(got.left_out, [a]);
        assert!(r.list().is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn a_picked_folder_replaced_during_the_question_is_an_error() {
        let dot = TempRepo::new();
        let other = init(&dot.sandbox.join("other"));
        let pick = |home: &Path, picked: &Path, to: &Path| {
            let r = Registry::new(Some(home.to_path_buf()));
            let swapping = |_: &Prompt| {
                swap(picked, to);
                true
            };
            let got = open_picked(&r, Purpose::Repo, picked, None, &swapping);
            let err = got.unwrap_err();
            assert!(err.contains("changed"), "{err}");
            assert!(r.list().is_empty(), "{:?}", paths_of(&r));
        };
        // The question names the home directory, then another worktree of the
        // same repository is picked: not what was asked about.
        let (on_home, wt) = (dot.sandbox.join("home"), dot.sandbox.join("wt"));
        for dir in [&on_home, &wt] {
            dot.git(&["worktree", "add", "-q", dir.to_str().unwrap()]);
        }
        let link = dot.sandbox.join("link");
        std::os::unix::fs::symlink(&on_home, &link).unwrap();
        pick(&on_home, &link, &wt);
        pick(&dot.path, &dot.path, Path::new(&other));
    }

    #[test]
    fn a_migration_that_cannot_be_recorded_says_so() {
        let repo = TempRepo::new();
        let blocker = repo.sandbox.join("blocker");
        std::fs::write(&blocker, "x").unwrap();
        let main = plain_path(&repo.path);
        for given in [vec![], vec![main.as_str()]] {
            let r = reg();
            r.init_store(blocker.join("opened-repos.json"));
            let got = migrate(&r, &given, &|_| false).unwrap();
            assert!(got.session_only.is_some());
            assert!(r.list().is_empty() && r.migrated());
        }
    }

    // ── Workspace file ──

    fn write_workspace(dir: &Path, repos: &[String]) {
        let repos: Vec<_> = repos
            .iter()
            .map(|p| serde_json::json!({ "path": p, "name": "x" }))
            .collect();
        let text = serde_json::json!({ "name": "w", "repos": repos }).to_string();
        std::fs::write(dir.join(".gitwand-workspace.json"), text).unwrap();
    }

    #[test]
    fn workspace_file_is_read_from_a_workspace_dir_only() {
        let repo = TempRepo::new();
        let a = init(&repo.sandbox.join("a"));
        write_workspace(&repo.path, &[a.clone(), "/gitwand-nope".to_string()]);
        let dir = plain_path(&repo.path);
        let r = reg();
        let ask_for = |ask: Ask| admit_listed(&r, Listed::WorkspaceFile(dir.clone()), None, ask);

        let refused = Err(format!("repo-not-opened: {dir}"));
        assert_eq!(ask_for(&never), refused);
        // Opened as a repository: not as a workspace.
        open(&r, &repo.path, &never);
        assert_eq!(ask_for(&never), refused);

        r.register(&repo.path, Kind::WorkspaceDir, Via::Dialog)
            .unwrap();
        let no = ask_for(&|_| false).unwrap();
        assert!(no.admitted.is_empty());
        let yes = |p: &Prompt| {
            assert_eq!(*p, workspace_prompt(None, std::slice::from_ref(&a), 0));
            true
        };
        let got = ask_for(&yes).unwrap();
        assert_eq!(got.admitted, [a.as_str()]);
        assert_eq!(got.left_out, ["/gitwand-nope"]);
        assert_eq!(r.list().last().unwrap().via, Via::WorkspaceFile);
        // It is not the migration.
        assert!(!r.migrated());
        // Everything is open: nothing left to ask.
        assert_eq!(ask_for(&never).unwrap().admitted, [a.as_str()]);
    }

    #[test]
    fn a_workspace_file_too_long_for_one_question_is_asked_in_parts() {
        let repo = TempRepo::new();
        let all: Vec<String> = (0..14)
            .map(|i| init(&repo.sandbox.join(format!("r{i:02}"))))
            .collect();
        let end = questions(&all)[0].end;
        assert!((MAX_LINES / MAX_LINES_OF_ONE..14).contains(&end));
        write_workspace(&repo.path, &all);
        let r = reg();
        r.register(&repo.path, Kind::WorkspaceDir, Via::Dialog)
            .unwrap();
        let dir = plain_path(&repo.path);
        let first = |p: &Prompt| {
            assert_eq!(*p, workspace_prompt(None, &all[..end], 14 - end));
            true
        };
        let got = admit_listed(&r, Listed::WorkspaceFile(dir.clone()), None, &first).unwrap();
        assert_eq!(
            (got.remaining, got.admitted),
            (14 - end, all[..end].to_vec())
        );
        assert!(got.left_out.is_empty());
        assert!(r.admit(Path::new(&all[end])).is_err());

        let mut last = got.remaining;
        while last > 0 {
            let got =
                admit_listed(&r, Listed::WorkspaceFile(dir.clone()), None, &|_| true).unwrap();
            assert!(got.remaining < last);
            last = got.remaining;
        }
        assert_eq!(paths_of(&r)[1..], all);
    }

    #[test]
    fn a_folder_that_does_not_answer_holds_up_no_other_and_is_never_added() {
        let repo = TempRepo::new();
        let near = init(&repo.sandbox.join("near"));
        let away = init(&repo.sandbox.join("away"));
        let r = reg();
        // The first look at `away` waits for the disk; it ends after the limit.
        let (wake, disk) = std::sync::mpsc::channel::<()>();
        let (done, late) = std::sync::mpsc::channel();
        let (disk, done) = (Mutex::new(disk), Mutex::new(done));
        let slow = away.clone();
        let look: Look = Arc::new(move |reg, path| {
            if path == slow {
                let _ = disk.lock().unwrap().recv();
                let found = look_at(reg, path);
                let _ = done.lock().unwrap().send(matches!(found, Looked::Root(_)));
                return found;
            }
            look_at(reg, path)
        });
        let ask = |p: &Prompt| {
            assert_eq!(
                *p,
                migration_prompt(None, std::slice::from_ref(&near), (1, 1))
            );
            // It answers while the question is on screen, which does not name it.
            wake.send(()).unwrap();
            assert!(late.recv().unwrap());
            true
        };
        let listed = Listed::Migration(vec![away.clone(), near.clone()]);
        let limit = Duration::from_millis(300);
        let got = admit_listed_in(&r, listed, None, &ask, &look, limit).unwrap();
        assert_eq!(got.admitted, [near.as_str()]);
        assert_eq!(got.no_answer, [away.as_str()]);
        assert!(got.left_out.is_empty());
        assert_eq!(paths_of(&r), [near]);
        assert!(r.admit(Path::new(&away)).is_err());
    }

    #[test]
    fn a_folder_just_opened_is_not_looked_at_again() {
        let repo = TempRepo::new();
        let near = init(&repo.sandbox.join("near"));
        let away = init(&repo.sandbox.join("away"));
        let r = reg();
        r.register(Path::new(&near), Kind::Repo, Via::Dialog)
            .unwrap();
        // The disk of `away` answers once, then sleeps.
        let looks = Mutex::new(0);
        let slow = away.clone();
        let look: Look = Arc::new(move |reg, path| {
            if path == slow {
                *looks.lock().unwrap() += 1;
                if *looks.lock().unwrap() > 1 {
                    std::thread::sleep(Duration::from_secs(3));
                }
            }
            look_at(reg, path)
        });
        let sub = format!("{away}/.");
        let listed = Listed::Migration(vec![near.clone(), away.clone(), sub.clone()]);
        let limit = Duration::from_millis(300);
        let got = admit_listed_in(&r, listed, None, &|_| true, &look, limit).unwrap();
        assert_eq!(got.admitted, [near, away.clone(), sub]);
        assert!(got.no_answer.is_empty() && got.left_out.is_empty());
        assert!(r.admit(Path::new(&away)).is_ok());
    }

    #[test]
    fn folders_that_do_not_answer_are_waited_for_together() {
        let look: Look = Arc::new(|_, _| {
            std::thread::sleep(Duration::from_secs(3));
            Looked::Nothing
        });
        let paths: Vec<String> = (0..MAX_LISTED).map(|i| format!("/away/{i}")).collect();
        let start = std::time::Instant::now();
        let limit = Duration::from_millis(100);
        let listed = Listed::Migration(paths.clone());
        let got = admit_listed_in(&reg(), listed, None, &never, &look, limit).unwrap();
        assert_eq!(got.no_answer, paths);
        assert!(start.elapsed() < Duration::from_secs(2));
    }

    #[test]
    fn a_long_migration_asks_several_numbered_questions() {
        let repo = TempRepo::new();
        let all: Vec<String> = (0..14)
            .map(|i| init(&repo.sandbox.join(format!("r{i:02}"))))
            .collect();
        let parts = questions(&all);
        assert!(parts.len() > 1);
        let r = reg();
        let asked = RefCell::new(Vec::new());
        // "Not now" to the first only.
        let answers = |p: &Prompt| {
            asked.borrow_mut().push(p.clone());
            asked.borrow().len() > 1
        };
        let given: Vec<&str> = all.iter().map(String::as_str).collect();
        let got = migrate(&r, &given, &answers).unwrap();
        let expected: Vec<_> = (parts.iter().enumerate())
            .map(|(i, p)| migration_prompt(None, &all[p.clone()], (i + 1, parts.len())))
            .collect();
        assert_eq!(*asked.borrow(), expected);
        assert_eq!(got.left_out, all[parts[0].clone()]);
        assert_eq!(got.admitted, all[parts[0].end..]);
        assert_eq!((got.remaining, r.migrated()), (0, true));
    }

    #[test]
    fn a_question_holds_12_lines_of_paths() {
        // The same cases as in `repo-registry.test.mjs`.
        for (path, lines) in [
            ("a".repeat(50), 1),
            ("a".repeat(51), 2),
            ("é".repeat(50), 1),
            ("仓".repeat(25), 1),
            ("仓".repeat(26), 2),
            ("a".repeat(200), 4),
            ("a".repeat(201), 5),
        ] {
            assert_eq!(lines_of(&path), lines, "{path}");
        }
        let of = |widths: &[usize]| {
            questions(&widths.iter().map(|w| "a".repeat(*w)).collect::<Vec<_>>())
        };
        assert!(of(&[]).is_empty());
        assert_eq!(of(&[50; 12]).first(), Some(&(0..12)));
        assert_eq!(of(&[70; 25]), [0..6, 6..12, 12..18, 18..24, 24..25]);
        assert_eq!(of(&[200, 200, 150, 51, 50]), [0..3, 3..5]);
    }

    #[test]
    fn a_path_of_more_than_4_lines_is_left_out() {
        let repo = TempRepo::new();
        let short = init(&repo.sandbox.join("a"));
        let long = init(&repo.sandbox.join("b".repeat(100)).join("c".repeat(100)));
        assert!(lines_of(&long) > MAX_LINES_OF_ONE);
        let r = reg();
        let yes = |p: &Prompt| {
            assert!(!p.body.contains("ccc"), "{}", p.body);
            true
        };
        let got = migrate(&r, &[&long, &short], &yes).unwrap();
        assert_eq!((got.admitted, got.left_out), (vec![short], vec![long]));
    }

    #[test]
    fn a_reason_takes_its_own_argument() {
        let paths = || Some(vec!["/x".to_string()]);
        let dir = || Some("/x".to_string());
        assert!(Listed::parse("migration", paths(), None).is_ok());
        assert!(Listed::parse("workspace-file", None, dir()).is_ok());
        assert!(Listed::parse("migration", None, dir()).is_err());
        // A list of the webview's own is never taken for the file's.
        assert!(Listed::parse("workspace-file", paths(), dir()).is_err());
        assert!(Listed::parse("other", paths(), None).is_err());
    }

    // ── Texts ──

    type Build<'a> = &'a dyn Fn(Option<&str>) -> Prompt;

    #[test]
    fn every_question_is_translated_and_holds_every_path() {
        let paths = ["/a/{n}/one".to_string(), "/b/{paths}/two".to_string()];
        let build: [Build; 3] = [
            &|l| migration_prompt(l, &paths, (1, 3)),
            &|l| workspace_prompt(l, &paths, 7),
            &|l| broad_prompt(l, &paths.join("\n")),
        ];
        for (i, build) in build.iter().enumerate() {
            let all = LOCALES.map(|l| build(Some(l)));
            for (j, p) in all.iter().enumerate() {
                for text in [&p.title, &p.body, &p.accept, &p.decline] {
                    assert!(!text.trim().is_empty());
                }
                assert!(p.body.contains(&paths.join("\n")), "{}", p.body);
                assert!(i == 2 || p.body.contains('2') || p.body.contains('9'));
                assert!(i != 1 || p.body.contains('7'), "{}", p.body);
                for q in &all[j + 1..] {
                    assert_ne!(p.title, q.title);
                    assert_ne!(p.body, q.body);
                }
                if j > 0 {
                    assert_ne!(p.accept, all[0].accept);
                    assert_ne!(p.decline, all[0].decline);
                }
            }
            assert_eq!(build(None), all[0]);
            assert_eq!(build(Some("de")), all[0]);
        }
    }

    #[test]
    fn a_question_about_one_folder_is_in_the_singular() {
        let one = ["/a".to_string()];
        let two = ["/a".to_string(), "/b".to_string()];
        let p = migration_prompt(None, &one, (1, 1));
        assert_eq!(p.title, "Keep access to this folder?");
        assert_eq!(p.body, "GitWand will keep access to this folder:\n\n/a\n\nFrom now on it works only in folders you open. You can also open this one later.");
        let p = workspace_prompt(None, &one, 0);
        assert_eq!(p.title, "Open the repository of this workspace?");
        assert_eq!(
            p.body,
            "Not opened yet from this workspace (1):\n\n/a\n\nOpen it only if you recognise it."
        );

        type Build<'a> = &'a dyn Fn(&str, &[String]) -> Prompt;
        let build: [Build; 2] = [
            &|l, paths| migration_prompt(Some(l), paths, (1, 1)),
            &|l, paths| workspace_prompt(Some(l), paths, 0),
        ];
        for build in build {
            let all = LOCALES.map(|l| (build(l, &one), build(l, &two)));
            for (i, (p, many)) in all.iter().enumerate() {
                assert!(p.body.contains("\n\n/a\n\n"), "{}", p.body);
                assert!(!p.body.contains('{'), "{}", p.body);
                assert_ne!(p.title, many.title);
                assert_eq!((&p.accept, &p.decline), (&many.accept, &many.decline));
                for (q, _) in &all[i + 1..] {
                    assert!(p.title != q.title && p.body != q.body);
                }
            }
        }
    }

    #[test]
    fn a_numbered_question_says_which_part_it_is() {
        let paths = ["/a".to_string(), "/b".to_string()];
        let p = migration_prompt(None, &paths, (1, 3));
        let whole = migration_prompt(None, &paths, (1, 1)).body;
        assert_eq!(p.body, format!("Question 1 of 3.\n\n{whole}"));
        for l in LOCALES {
            let p = migration_prompt(Some(l), &paths, (2, 3)).body;
            let first = p.lines().next().unwrap();
            assert!(first.contains('2') && first.contains('3'), "{first}");
            assert!(!p.contains('{'), "{p}");
        }
    }

    #[test]
    fn every_picker_has_its_own_title() {
        let all = [
            Some(Purpose::Repo),
            Some(Purpose::WorkspaceDir),
            Some(Purpose::Scope),
            None,
        ];
        let english = [
            "Open a repository",
            "Choose the workspace folder",
            "Choose a folder in this repository",
            "Choose where to put the new folder",
        ];
        assert_eq!(all.map(|p| picker_title(p, None)), english);
        let mut titles: Vec<_> = LOCALES
            .iter()
            .flat_map(|l| all.map(|p| picker_title(p, Some(l))))
            .collect();
        titles.sort();
        titles.dedup();
        assert_eq!(titles.len(), 20);
    }

    #[test]
    fn one_native_window_at_a_time() {
        let open = one_window().unwrap();
        assert!(one_window().unwrap_err().contains("already on screen"));
        drop(open);
        assert!(one_window().is_ok());
    }

    #[test]
    fn english_texts_are_the_approved_ones() {
        let paths = ["/a".to_string(), "/b".to_string()];
        let p = migration_prompt(None, &paths, (1, 1));
        assert_eq!(p.body, "GitWand will keep access to these 2 folders:\n\n/a\n/b\n\nFrom now on it works only in folders you open. You can also open each of them later.");
        let p = workspace_prompt(None, &paths, 0);
        assert_eq!(p.body, "Not opened yet from this workspace (2):\n\n/a\n/b\n\nOpen them only if you recognise them.");
        let p = broad_prompt(None, "/h");
        assert_eq!(p.body, "/h\n\nThis repository covers your personal files. GitWand will read and write only the files git tracks in it. A terminal opened there is not limited.");
    }

    // ── Check, list, forget ──

    #[test]
    fn check_list_and_forget() {
        let repo = TempRepo::new();
        let main = plain_path(&repo.path);
        let gone = init(&repo.sandbox.join("gone"));
        let other = init(&repo.sandbox.join("other"));
        let r = reg();
        open(&r, &repo.path, &never);
        open(&r, Path::new(&gone), &never);
        std::fs::remove_dir_all(&gone).unwrap();

        let states: Vec<_> = admission_check(&r, vec![main.clone(), other, gone.clone()])
            .into_iter()
            .map(|a| a.state)
            .collect();
        assert_eq!(states, ["admitted", "not-opened", "missing"]);

        let rows = serde_json::to_value(r.list_saved().unwrap()).unwrap();
        assert_eq!(rows[0]["path"], main);
        assert_eq!(rows[0]["via"], "dialog");
        assert!(rows[0]["addedAt"].is_u64());
        assert_eq!(rows[1]["path"], gone);

        assert_eq!(forget_repo(&r, &gone), Ok(true));
        assert_eq!(forget_repo(&r, &gone), Ok(false));
        assert_eq!(paths_of(&r), [main]);
    }

    #[test]
    fn a_folder_that_another_entry_covers_is_told_with_that_entry() {
        let repo = TempRepo::new();
        let sub = repo.path.join("sub");
        std::fs::create_dir(&sub).unwrap();
        git_at(&sub, &["init", "-q"]);
        let r = reg();
        r.register(&repo.path, Kind::Repo, Via::Dialog).unwrap();
        r.register(&sub, Kind::Repo, Via::Dialog).unwrap();
        let rows = r.list_saved().unwrap();
        let (main, inner) = (rows[0].path.clone(), rows[1].path.clone());

        let without = |gone: &str| {
            let paths = vec![main.clone(), inner.clone()];
            let reports = admission_check_without(&r, paths, gone);
            let told = |a: AdmissionReport| (a.state, a.covered_by);
            reports.into_iter().map(told).collect::<Vec<_>>()
        };
        let by = |p: &str| ("admitted", Some(p.to_string()));
        assert_eq!(without(&inner), [by(&main), by(&main)]);
        assert_eq!(without(&main), [("not-opened", None), by(&inner)]);
        // Outside that question the entry is nobody's business.
        assert_eq!(admission_check(&r, vec![inner])[0].covered_by, None);
    }

    #[test]
    fn a_list_set_aside_is_told_until_a_new_one_is_saved() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("opened-repos.json");
        std::fs::write(&store, "{ not json").unwrap();
        let start = || {
            let r = reg();
            r.init_store(store.clone());
            r
        };
        let aside = Some(display_path(
            &repo.sandbox.join("opened-repos.json.corrupt"),
        ));
        let r = start();
        let list = opened_list(&r).unwrap();
        assert!(list.repos.is_empty());
        assert_eq!(list.set_aside, aside);
        // Quit without opening anything: the next start says it too.
        assert_eq!(opened_list(&start()).unwrap().set_aside, aside);
        // Said for as long as this session lasts, and no more once there is a
        // list of its own.
        r.register(&repo.path, Kind::Repo, Via::Dialog).unwrap();
        assert_eq!(opened_list(&r).unwrap().set_aside, aside);
        assert_eq!(opened_list(&start()).unwrap().set_aside, None);
    }

    #[test]
    fn a_list_that_cannot_be_read_is_an_error_until_it_can() {
        let repo = TempRepo::new();
        let store = repo.sandbox.join("data/opened-repos.json");
        // A folder in its place: there, and not readable as a file.
        std::fs::create_dir_all(&store).unwrap();
        let r = reg();
        r.init_store(store.clone());
        assert!(r.list().is_empty());
        let why = r.list_saved().unwrap_err();
        assert!(why.contains("opened-repos.json"), "{why}");
        std::fs::remove_dir(&store).unwrap();
        assert_eq!(r.list_saved(), Ok(vec![]));
    }

    #[test]
    fn a_check_without_a_folder_forgets_nothing() {
        let repo = TempRepo::new();
        let main = plain_path(&repo.path);
        let r = reg();
        open(&r, &repo.path, &never);
        let gone = admission_check_without(&r, vec![main.clone()], &main).remove(0);
        assert_eq!((gone.state, gone.session_only), ("not-opened", None));
        assert_eq!(checked(&r, &repo.path)["state"], "admitted");
        assert_eq!(paths_of(&r), [main]);
    }

    fn checked(r: &Registry, path: &Path) -> serde_json::Value {
        let report = admission_check(r, vec![display_path(path)]).remove(0);
        serde_json::to_value(report).unwrap()
    }

    #[test]
    fn a_folder_without_a_repository_is_not_one_nobody_opened() {
        let repo = TempRepo::new();
        let r = reg();
        let at = |name: &str| repo.sandbox.join(name);
        let state = |path: &Path| checked(&r, path)["state"].clone();
        std::fs::create_dir_all(at("plain/below")).unwrap();
        init(&at("lost"));
        std::fs::remove_dir_all(at("lost/.git")).unwrap();
        for name in ["plain", "plain/below", "lost"] {
            assert_eq!(state(&at(name)), "not-a-repository", "{name}");
        }
        // A `.git` that leads nowhere, or to a repository that does not agree.
        std::fs::create_dir_all(at("broken/below")).unwrap();
        std::fs::write(at("broken/.git"), "not a link").unwrap();
        std::fs::create_dir(at("forged")).unwrap();
        let link = format!("gitdir: {}\n", repo.path.join(".git").display());
        std::fs::write(at("forged/.git"), link).unwrap();
        for name in ["broken", "broken/below", "forged"] {
            assert_eq!(state(&at(name)), "not-opened", "{name}");
        }
        assert_eq!(state(&repo.path), "not-opened");
        assert_eq!(state(&at("absent")), "missing");
        // Opened, then its `.git` was deleted: still opened.
        init(&at("later"));
        open(&r, &at("later"), &never);
        std::fs::remove_dir_all(at("later/.git")).unwrap();
        assert_eq!(state(&at("later")), "admitted");
    }

    #[test]
    fn the_check_tells_which_grants_are_not_saved() {
        let repo = TempRepo::new();
        std::fs::create_dir(repo.path.join("src")).unwrap();
        let b = repo.sandbox.join("b");
        init(&b);
        let data = repo.sandbox.join("data");
        let store = data.join("opened-repos.json");
        let r = reg();
        r.init_store(store.clone());
        open(&r, &repo.path, &never);
        assert!(checked(&r, &repo.path)["sessionOnly"].is_null());

        // A folder in place of the file: it can be neither read nor written.
        let saved = std::fs::read(&store).unwrap();
        std::fs::remove_file(&store).unwrap();
        std::fs::create_dir(&store).unwrap();
        register_clone_in(&r, &b);
        let got = checked(&r, &b);
        assert_eq!(got["state"], "admitted");
        assert!(got["sessionOnly"]
            .as_str()
            .unwrap()
            .contains("opened-repos.json"));
        // The other one is in no danger: it was saved.
        assert!(checked(&r, &repo.path.join("src"))["sessionOnly"].is_null());
        let other = repo.sandbox.join("nope");
        assert!(checked(&r, &other)["sessionOnly"].is_null());

        std::fs::remove_dir(&store).unwrap();
        std::fs::write(&store, saved).unwrap();
        r.save_again();
        assert!(checked(&r, &b)["sessionOnly"].is_null());
        // Without a file at all, nothing outlives the session.
        let r = reg();
        open(&r, &b, &never);
        assert!(checked(&r, &b)["sessionOnly"].is_string());
    }

    #[test]
    fn forgetting_is_an_error_when_it_cannot_be_saved() {
        let repo = TempRepo::new();
        let blocker = repo.sandbox.join("blocker");
        std::fs::write(&blocker, "x").unwrap();
        let r = reg();
        r.init_store(blocker.join("opened-repos.json"));
        open(&r, &repo.path, &never);
        let err = forget_repo(&r, &plain_path(&repo.path)).unwrap_err();
        assert!(err.contains("until GitWand quits"), "{err}");
        // Not known at all: nothing to forget, and no error.
        assert_eq!(forget_repo(&r, "/gitwand-nope"), Ok(false));
    }

    // ── Clone destinations ──

    #[test]
    fn a_clone_goes_into_a_picked_parent_only() {
        let repo = TempRepo::new();
        let picked = repo.sandbox.join("picked");
        std::fs::create_dir_all(picked.join("full/x")).unwrap();
        std::fs::create_dir(picked.join("empty")).unwrap();
        let dest = |rel: &str| clone_destination(&format!("{}/{rel}", picked.display()));

        let err = dest("new").unwrap_err();
        assert!(err.contains("was not picked in this session"), "{err}");
        assert_eq!(remember_parent(&picked).unwrap(), display_path(&picked));
        assert_eq!(dest("new"), Ok(picked.join("new")));
        assert_eq!(dest("empty"), Ok(picked.join("empty")));
        // Not directly in it, or not in it at all.
        for rel in ["full/new", "../new", "..", "full/../../new", "absent/new"] {
            assert!(dest(rel).is_err(), "{rel}");
        }
        assert!(dest("full").unwrap_err().contains("already exists"));
        assert!(clone_destination("new").is_err());
        #[cfg(unix)]
        {
            let out = repo.sandbox.join("out");
            std::fs::create_dir(&out).unwrap();
            std::os::unix::fs::symlink(&out, picked.join("link")).unwrap();
            assert!(dest("link").is_err());
        }
    }

    #[test]
    fn a_clone_never_lands_in_a_git_folder() {
        let repo = TempRepo::new();
        let picked = repo.sandbox.join("projects");
        let bare = repo.sandbox.join("bare");
        std::fs::create_dir(&picked).unwrap();
        git_at(&repo.sandbox, &["init", "-q", "--bare", "bare"]);
        let hooks = repo.path.join(".git").join("hooks");
        std::fs::create_dir_all(&hooks).unwrap();
        for parent in [&picked, &bare, &hooks] {
            remember_parent(parent).unwrap();
        }
        let dest =
            |parent: &Path, name: &str| clone_destination(&format!("{}/{name}", parent.display()));
        for name in [
            ".git",
            ".GIT",
            ".git/",
            ".git/sub",
            ".git. .",
            "GIT~1",
            ".git::$INDEX_ALLOCATION",
            ".g\u{200c}it",
        ] {
            let err = dest(&picked, name).unwrap_err();
            assert!(err.contains("reserved by Git"), "{name}: {err}");
        }
        assert!(dest(&hooks, "new").unwrap_err().contains("reserved by Git"));
        // Git's own folder under another name.
        let err = dest(&bare, "new").unwrap_err();
        assert!(err.contains("inside a git folder"), "{err}");
        for name in ["git", ".github", "x.git", "git~10"] {
            assert!(dest(&picked, name).is_ok(), "{name}");
        }
    }

    #[test]
    fn a_clone_in_the_home_folder_is_not_its_config() {
        let repo = TempRepo::new();
        let home = repo.sandbox.join("home");
        std::fs::create_dir(&home).unwrap();
        remember_parent(&home).unwrap();
        let on_home = Registry::new(Some(home.clone()));
        let dest = |r: &Registry, name: &str| {
            clone_destination_in(r, &format!("{}/{name}", home.display()))
        };
        for name in [
            ".config",
            ".CONFIG",
            ".Config.",
            ".config ",
            ".config:x",
            "config~1",
            ".con\u{200c}fig",
            // One letter, which APFS reads as `fi`.
            ".con\u{fb01}g",
        ] {
            let err = dest(&on_home, name).unwrap_err();
            assert!(err.contains(".config in the home folder"), "{name}: {err}");
            // Elsewhere it is a name like any other.
            assert!(dest(&reg(), name).is_ok(), "{name}");
        }
        for name in [".dotfiles", ".emacs.d", "config", ".config2"] {
            assert!(dest(&on_home, name).is_ok(), "{name}");
        }

        // Git reads `~/.config/git/config` too, and through a link.
        let config = home.join(".config");
        let real = home.join("dotfiles");
        std::fs::create_dir(&config).unwrap();
        std::fs::create_dir(&real).unwrap();
        for parent in [&config, &real] {
            if parent == &real {
                #[cfg(unix)]
                {
                    std::fs::remove_dir(&config).unwrap();
                    std::os::unix::fs::symlink(&real, &config).unwrap();
                }
                #[cfg(not(unix))]
                break;
            }
            remember_parent(parent).unwrap();
            for name in ["git", "GIT", "Git.", "git ", "git:x", "g\u{200c}it"] {
                let name = format!(".config/{name}");
                let err = dest(&on_home, &name).unwrap_err();
                assert!(err.contains(".config in the home folder"), "{name}: {err}");
                assert!(dest(&reg(), &name).is_ok(), "{name}");
            }
            for name in [".config/nvim", ".config/gitui", ".config/.config"] {
                assert!(dest(&on_home, name).is_ok(), "{name}");
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_clone_replaced_by_a_link_is_not_registered() {
        let other = TempRepo::new();
        let parent = other.sandbox.join("parent");
        std::fs::create_dir(&parent).unwrap();
        let r = reg();
        std::os::unix::fs::symlink(&other.path, parent.join("clone")).unwrap();
        register_clone_in(&r, &parent.join("clone"));
        // The same with the folder that was picked.
        init(&other.sandbox.join("elsewhere/new"));
        std::fs::rename(&parent, other.sandbox.join("moved")).unwrap();
        std::os::unix::fs::symlink(other.sandbox.join("elsewhere"), &parent).unwrap();
        register_clone_in(&r, &parent.join("new"));
        assert!(r.list().is_empty(), "{:?}", paths_of(&r));
    }

    #[test]
    fn a_clone_is_registered_under_the_name_the_disk_gives_it() {
        let repo = TempRepo::new();
        let r = reg();
        for (made, asked) in [("New", "new"), ("caf\u{e9}", "cafe\u{301}")] {
            let on_disk = init(&repo.sandbox.join(made));
            let target = repo.sandbox.join(asked);
            if !target.exists() {
                continue; // This disk tells the two names apart.
            }
            register_clone_in(&r, &target);
            assert_eq!(paths_of(&r).last(), Some(&on_disk));
        }
    }

    #[test]
    fn only_a_repository_made_at_the_destination_is_registered() {
        let repo = TempRepo::new();
        let r = reg();
        register_clone_in(&r, &repo.sandbox.join("absent"));
        // An empty folder in someone else's repository is not a clone.
        let empty = repo.path.join("empty");
        std::fs::create_dir(&empty).unwrap();
        register_clone_in(&r, &empty);
        assert!(r.list().is_empty());

        let made = repo.sandbox.join("made");
        init(&made);
        register_clone_in(&r, &made);
        assert_eq!(paths_of(&r), [plain_path(&made)]);
        assert_eq!(r.list()[0].via, Via::Clone);
    }
}
