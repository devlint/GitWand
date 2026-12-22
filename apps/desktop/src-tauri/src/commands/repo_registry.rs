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

use crate::repo_registry::{
    self as registry, checkout_root_of, repo_root_of, AdmitError, Kind, OpenedRepo, Registry,
    Saved, Via,
};
use crate::worktree::hooks::display_path;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, TryLockError};

/// The most folders one question lists: 10 tabs and 15 history entries.
const MAX_LISTED: usize = 25;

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
    /// because of the characters they hold, or declined.
    pub left_out: Vec<String>,
    /// Repositories the question had no room for (`workspace-file`).
    pub remaining: usize,
    pub session_only: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct AdmissionReport {
    pub path: String,
    /// `admitted`, `not-opened` or `missing`.
    pub state: &'static str,
}

#[derive(Serialize, Debug)]
pub struct RegistryRow {
    #[serde(flatten)]
    pub repo: OpenedRepo,
    /// The folder is not there (deleted, or on an unplugged volume).
    pub missing: bool,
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

/// The folder to open for `dir`: its repository's main root, so that every
/// worktree of it is opened too. A worktree of a submodule has none: git keeps
/// that repository in `.git/modules/`, inside another's git folder. Its own
/// checkout is opened instead.
fn root_to_open(dir: &Path) -> Option<PathBuf> {
    let root = repo_root_of(dir)?;
    if root.iter().any(|name| name == ".git") {
        checkout_root_of(dir)
    } else {
        Some(root)
    }
}

/// The home-level folder that opening `root` for `dir` would cover, if any:
/// the repository itself, or the worktree `dir` is in.
fn broad_folder(reg: &Registry, root: &Path, dir: &Path) -> Option<PathBuf> {
    [Some(root.to_path_buf()), checkout_root_of(dir)]
        .into_iter()
        .flatten()
        .find(|folder| reg.is_broad(folder))
}

/// Registers what the user just picked. `None` when they declined the second
/// question, which only a home-level repository asks.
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
    let root = match reg.admit(picked) {
        // Already opened. Registering its entry again adds nothing, but
        // saves a grant that could not be saved before.
        Ok(admission) => PathBuf::from(&admission.entry().path),
        Err(e @ AdmitError::Missing(_)) => return Err(e.to_string()),
        Err(AdmitError::NotOpened(_)) => {
            let Some(root) = root_to_open(picked) else {
                return answer(false, None);
            };
            if let Some(home) = broad_folder(reg, &root, picked) {
                if !ask(&broad_prompt(locale, &display_path(&home))) {
                    return Ok(None);
                }
            }
            root
        }
    };
    let mut saved = reg.register(&root, Kind::Repo, Via::Dialog)?;
    if reg.admit(picked).is_err() {
        // The folder the user pointed at must end up opened, even when its
        // main repository does not cover it: open its own checkout.
        let own = checkout_root_of(picked).unwrap_or(root);
        saved = reg.register(&own, Kind::Repo, Via::Dialog)?;
        reg.admit(picked).map_err(|e| e.to_string())?;
    }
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

/// Asks once about every listed folder that can be opened this way, and
/// registers them if the user accepts.
fn admit_listed(
    reg: &Registry,
    listed: Listed,
    locale: Option<&str>,
    ask: Ask,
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
    for path in &paths {
        if reg.admit(Path::new(path)).is_ok() {
            continue;
        }
        if let Some(root) = listable_root(reg, path) {
            match roots.iter_mut().find(|(r, _)| *r == root) {
                Some((_, covered)) => covered.push(path),
                None => roots.push((root, vec![path])),
            }
        }
    }
    let not_shown = roots.split_off(roots.len().min(MAX_LISTED));

    let mut answer = ListedAnswer {
        remaining: not_shown.len(),
        ..Default::default()
    };
    if !roots.is_empty() {
        let shown: Vec<String> = roots.iter().map(|(r, _)| display_path(r)).collect();
        let (prompt, via) = if migration {
            (migration_prompt(locale, &shown), Via::Migration)
        } else {
            let prompt = workspace_prompt(locale, &shown, not_shown.len());
            (prompt, Via::WorkspaceFile)
        };
        if ask(&prompt) {
            for (root, _) in &roots {
                match reg.register(root, Kind::Repo, via) {
                    Ok(saved) => answer.session_only = session_only(saved),
                    // One that vanished meanwhile must not fail the others.
                    Err(e) => eprintln!("[gitwand] not opened: {e}"),
                }
            }
        }
    }
    for path in &paths {
        if reg.admit(Path::new(path)).is_ok() {
            answer.admitted.push(path.clone());
        } else if !not_shown.iter().any(|(_, covered)| covered.contains(&path)) {
            answer.left_out.push(path.clone());
        }
    }
    if migration {
        reg.set_migrated();
    }
    Ok(answer)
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
    (!disguises(root.to_str()?) && broad_folder(reg, &root, dir).is_none()).then_some(root)
}

/// Whether showing `path` could mislead: a control character or a line break
/// fakes a line of the list, a bidirectional mark reorders what is read.
fn disguises(path: &str) -> bool {
    path.chars().any(|c| {
        c.is_control()
            || matches!(c,
                '\u{61C}' | '\u{200E}' | '\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2066}'..='\u{2069}')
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
    paths
        .into_iter()
        .map(|path| AdmissionReport {
            state: match reg.admit(Path::new(&path)) {
                Ok(_) => "admitted",
                Err(AdmitError::NotOpened(_)) => "not-opened",
                Err(AdmitError::Missing(_)) => "missing",
            },
            path,
        })
        .collect()
}

fn registry_rows(reg: &Registry) -> Vec<RegistryRow> {
    reg.list()
        .into_iter()
        .map(|repo| RegistryRow {
            missing: !Path::new(&repo.path).is_dir(),
            repo,
        })
        .collect()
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
    let path = Path::new(dest);
    if !path.is_absolute() {
        return Err(format!("destination must be absolute (got: {dest})"));
    }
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
    let own = target.canonicalize().ok();
    if own.is_none() || repo_root_of(target) != own {
        return;
    }
    match reg.register(target, Kind::Repo, Via::Clone) {
        Ok(Saved::Persisted) => {}
        Ok(Saved::SessionOnly(why)) | Err(why) => {
            eprintln!(
                "[gitwand] {} is not saved as opened: {why}",
                target.display()
            );
        }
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

fn migration_prompt(locale: Option<&str>, paths: &[String]) -> Prompt {
    let (one, many, accept, decline) = match locale.unwrap_or("en") {
        "fr" => (
            [
                "Garder l'accès à ce dossier ?",
                "GitWand gardera l'accès à ce dossier :\n\n{paths}\n\nDésormais, il ne travaille que dans les dossiers que vous ouvrez.",
            ],
            [
                "Garder l'accès à ces dossiers ?",
                "GitWand gardera l'accès à ces {n} dossiers :\n\n{paths}\n\nDésormais, il ne travaille que dans les dossiers que vous ouvrez.",
            ],
            "Garder",
            "Pas maintenant",
        ),
        "es" => (
            [
                "¿Mantener el acceso a esta carpeta?",
                "GitWand mantendrá el acceso a esta carpeta:\n\n{paths}\n\nA partir de ahora solo trabaja en las carpetas que abras.",
            ],
            [
                "¿Mantener el acceso a estas carpetas?",
                "GitWand mantendrá el acceso a estas {n} carpetas:\n\n{paths}\n\nA partir de ahora solo trabaja en las carpetas que abras.",
            ],
            "Mantener",
            "Ahora no",
        ),
        "pt-BR" => (
            [
                "Manter o acesso a esta pasta?",
                "O GitWand manterá o acesso a esta pasta:\n\n{paths}\n\nA partir de agora, ele só trabalha nas pastas que você abrir.",
            ],
            [
                "Manter o acesso a estas pastas?",
                "O GitWand manterá o acesso a estas {n} pastas:\n\n{paths}\n\nA partir de agora, ele só trabalha nas pastas que você abrir.",
            ],
            "Manter",
            "Agora não",
        ),
        "zh-CN" => (
            [
                "保留对此文件夹的访问权限？",
                "GitWand 将保留对此文件夹的访问权限：\n\n{paths}\n\n从现在起，它只在你打开的文件夹中工作。",
            ],
            [
                "保留对这些文件夹的访问权限？",
                "GitWand 将保留对以下 {n} 个文件夹的访问权限：\n\n{paths}\n\n从现在起，它只在你打开的文件夹中工作。",
            ],
            "保留",
            "暂不",
        ),
        _ => (
            [
                "Keep access to this folder?",
                "GitWand will keep access to this folder:\n\n{paths}\n\nFrom now on it works only in folders you open.",
            ],
            [
                "Keep access to these folders?",
                "GitWand will keep access to these {n} folders:\n\n{paths}\n\nFrom now on it works only in folders you open.",
            ],
            "Keep",
            "Not now",
        ),
    };
    let [title, body] = if paths.len() == 1 { one } else { many };
    prompt(
        title,
        fill(body, paths.len(), &paths.join("\n")),
        accept,
        decline,
    )
}

/// `more`: how many repositories of the file the question does not list.
fn workspace_prompt(locale: Option<&str>, paths: &[String], more: usize) -> Prompt {
    let (one, many, rest, accept, decline) = match locale.unwrap_or("en") {
        "fr" => (
            [
                "Ouvrir le dépôt de cet espace de travail ?",
                "Cet espace de travail nomme un seul dépôt :\n\n{paths}\n\nOuvrez-le seulement si vous le reconnaissez.",
            ],
            [
                "Ouvrir les dépôts de cet espace de travail ?",
                "Cet espace de travail nomme {n} dépôts :\n\n{paths}\n\nOuvrez-les seulement si vous les reconnaissez.",
            ],
            "Non listés ici, et pas ouverts par cette réponse : {n}",
            "Ouvrir",
            "Pas maintenant",
        ),
        "es" => (
            [
                "¿Abrir el repositorio de este espacio de trabajo?",
                "Este espacio de trabajo nombra un solo repositorio:\n\n{paths}\n\nÁbrelo solo si lo reconoces.",
            ],
            [
                "¿Abrir los repositorios de este espacio de trabajo?",
                "Este espacio de trabajo nombra {n} repositorios:\n\n{paths}\n\nÁbrelos solo si los reconoces.",
            ],
            "No listados aquí, y esta respuesta no los abre: {n}",
            "Abrir",
            "Ahora no",
        ),
        "pt-BR" => (
            [
                "Abrir o repositório deste espaço de trabalho?",
                "Este espaço de trabalho nomeia um único repositório:\n\n{paths}\n\nAbra-o somente se você o reconhecer.",
            ],
            [
                "Abrir os repositórios deste espaço de trabalho?",
                "Este espaço de trabalho nomeia {n} repositórios:\n\n{paths}\n\nAbra-os somente se você os reconhecer.",
            ],
            "Não listados aqui, e esta resposta não os abre: {n}",
            "Abrir",
            "Agora não",
        ),
        "zh-CN" => (
            [
                "打开此工作区的这个仓库？",
                "此工作区只包含一个仓库：\n\n{paths}\n\n仅当你认得它时才打开。",
            ],
            [
                "打开此工作区的仓库？",
                "此工作区包含 {n} 个仓库：\n\n{paths}\n\n仅当你认得它们时才打开。",
            ],
            "未在此列出、且不会因本次回答而打开的仓库：{n}",
            "打开",
            "暂不",
        ),
        _ => (
            [
                "Open the repository of this workspace?",
                "This workspace names one repository:\n\n{paths}\n\nOpen it only if you recognise it.",
            ],
            [
                "Open the repositories of this workspace?",
                "This workspace names {n} repositories:\n\n{paths}\n\nOpen them only if you recognise them.",
            ],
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
    let [title, body] = if n == 1 { one } else { many };
    prompt(title, fill(body, n, &list), accept, decline)
}

fn broad_prompt(locale: Option<&str>, path: &str) -> Prompt {
    let (title, body, accept, decline) = match locale.unwrap_or("en") {
        "fr" => (
            "Ouvrir votre dossier personnel comme dépôt ?",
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
    start: Option<&str>,
) -> Result<Option<PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialog = window.dialog().file().set_parent(window);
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

/// Held while a list is on screen: a script calling in a loop, or a page
/// reloaded meanwhile, does not stack questions.
static LIST_ON_SCREEN: Mutex<()> = Mutex::new(());

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

// ─── Commands ─────────────────────────────────────────────────

/// Shows the folder picker and opens what the user picks. `purpose` is
/// `repo`, `workspace-dir` or `scope`; `locale` is the app's language, for
/// the second question about a home-level repository. `None`: cancelled.
#[tauri::command]
pub(crate) async fn repo_open_dialog(
    window: tauri::WebviewWindow,
    purpose: String,
    locale: Option<String>,
    start_dir: Option<String>,
) -> Result<Option<PickedFolder>, String> {
    blocking(move || {
        let purpose = Purpose::parse(&purpose)?;
        let Some(picked) = pick_native(&window, start_dir.as_deref())? else {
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
/// remembers it until the app quits. `locale` is unused: the picker is the
/// system's, and shows no text of ours.
#[tauri::command]
pub(crate) async fn repo_pick_parent_dialog(
    window: tauri::WebviewWindow,
    locale: Option<String>,
    start_dir: Option<String>,
) -> Result<Option<String>, String> {
    let _ = locale;
    blocking(move || {
        pick_native(&window, start_dir.as_deref())?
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
        let _on_screen = match LIST_ON_SCREEN.try_lock() {
            Ok(guard) => guard,
            Err(TryLockError::Poisoned(e)) => e.into_inner(),
            Err(TryLockError::WouldBlock) => {
                return Err("a question about folders is already on screen".to_string())
            }
        };
        let ask = |p: &Prompt| ask_native(&window, p);
        admit_listed(registry::global(), listed, locale.as_deref(), &ask)
    })
    .await
}

/// Whether the backend may work in each of `paths`. Changes nothing.
#[tauri::command]
pub(crate) async fn repo_admission_check(
    paths: Vec<String>,
) -> Result<Vec<AdmissionReport>, String> {
    blocking(move || Ok(admission_check(registry::global(), paths))).await
}

#[tauri::command]
pub(crate) async fn repo_registry_list() -> Result<Vec<RegistryRow>, String> {
    blocking(|| Ok(registry_rows(registry::global()))).await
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
        assert_eq!(*asked.borrow(), [migration_prompt(None, &[a, main])]);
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
            assert_eq!(*p, migration_prompt(None, std::slice::from_ref(&a)));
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
        assert_eq!(migrate(&r, &[], &never).unwrap(), ListedAnswer::default());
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
    fn workspace_file_asks_for_25_repositories_at_a_time() {
        let repo = TempRepo::new();
        let all: Vec<String> = (0..27)
            .map(|i| init(&repo.sandbox.join(format!("r{i:02}"))))
            .collect();
        write_workspace(&repo.path, &all);
        let r = reg();
        r.register(&repo.path, Kind::WorkspaceDir, Via::Dialog)
            .unwrap();
        let dir = plain_path(&repo.path);
        let first = |p: &Prompt| {
            assert_eq!(*p, workspace_prompt(None, &all[..25], 2));
            true
        };
        let got = admit_listed(&r, Listed::WorkspaceFile(dir.clone()), None, &first).unwrap();
        assert_eq!((got.remaining, got.admitted.len()), (2, 25));
        assert!(got.left_out.is_empty());
        assert!(r.admit(Path::new(&all[25])).is_err());

        let second = |p: &Prompt| {
            assert_eq!(*p, workspace_prompt(None, &all[25..], 0));
            true
        };
        let got = admit_listed(&r, Listed::WorkspaceFile(dir), None, &second).unwrap();
        assert_eq!((got.remaining, got.admitted), (0, all.clone()));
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
            &|l| migration_prompt(l, &paths),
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
        let p = migration_prompt(None, &one);
        assert_eq!(p.title, "Keep access to this folder?");
        assert_eq!(p.body, "GitWand will keep access to this folder:\n\n/a\n\nFrom now on it works only in folders you open.");
        let p = workspace_prompt(None, &one, 0);
        assert_eq!(p.title, "Open the repository of this workspace?");
        assert_eq!(
            p.body,
            "This workspace names one repository:\n\n/a\n\nOpen it only if you recognise it."
        );

        type Build<'a> = &'a dyn Fn(&str, &[String]) -> Prompt;
        let build: [Build; 2] = [&|l, paths| migration_prompt(Some(l), paths), &|l, paths| {
            workspace_prompt(Some(l), paths, 0)
        }];
        for build in build {
            let all = LOCALES.map(|l| (build(l, &one), build(l, &two)));
            for (i, (p, many)) in all.iter().enumerate() {
                assert!(p.body.contains("\n\n/a\n\n"), "{}", p.body);
                assert!(!p.body.contains(['1', '{']), "{}", p.body);
                assert_ne!(p.title, many.title);
                assert_eq!((&p.accept, &p.decline), (&many.accept, &many.decline));
                for (q, _) in &all[i + 1..] {
                    assert!(p.title != q.title && p.body != q.body);
                }
            }
        }
    }

    #[test]
    fn english_texts_are_the_approved_ones() {
        let paths = ["/a".to_string(), "/b".to_string()];
        let p = migration_prompt(None, &paths);
        assert_eq!(p.body, "GitWand will keep access to these 2 folders:\n\n/a\n/b\n\nFrom now on it works only in folders you open.");
        let p = workspace_prompt(None, &paths, 0);
        assert_eq!(p.body, "This workspace names 2 repositories:\n\n/a\n/b\n\nOpen them only if you recognise them.");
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

        let rows = serde_json::to_value(registry_rows(&r)).unwrap();
        assert_eq!(rows[0]["path"], main);
        assert_eq!(rows[0]["missing"], false);
        assert_eq!(rows[0]["via"], "dialog");
        assert!(rows[0]["addedAt"].is_u64());
        assert_eq!(rows[1]["missing"], true);

        assert_eq!(forget_repo(&r, &gone), Ok(true));
        assert_eq!(forget_repo(&r, &gone), Ok(false));
        assert_eq!(paths_of(&r), [main]);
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
