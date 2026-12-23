//! v4 — One way to quit, that knows what would be lost.
//!
//! Quitting must never become impossible: whatever goes wrong with the
//! question (no window, an error, a panic, a poisoned lock), GitWand quits.
//! Rust never waits for the page: the page says in advance what text it holds
//! (`quit_unsaved_set`), and Rust counts the sessions itself.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Manager};

use super::native_prompt::{one_window, prompt, reply, Prompt, Reply};
use super::terminal::{self, Active};

/// Asking again this long after the question means "just quit".
const INSISTS_AFTER: Duration = Duration::from_secs(2);

/// Requests closer than this are one: a double press, a key held down.
const SEPARATE: Duration = Duration::from_millis(500);

/// Nobody reads a question and closes it this fast.
const UNSEEN: Duration = Duration::from_millis(500);

/// How long a question that may not have been seen is remembered.
const UNSEEN_KEPT: Duration = Duration::from_secs(20);

/// The longest a way out waits for the cleanup.
const CLEANUP_LIMIT: Duration = Duration::from_secs(2);

/// The text the page holds that is saved nowhere: counts, never the text.
#[derive(Deserialize, Clone, Debug, Default, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnsavedText {
    files: u32,
    merge: bool,
    pr_text: bool,
    drafts: u32,
}

/// Why GitWand would stop.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Cause {
    Quit,
    /// Asked by the updater, before it installs.
    Update,
}

struct State {
    /// When the question on screen was asked.
    asked: Option<Instant>,
    /// The last request, also when it was ignored.
    requested: Option<Instant>,
    /// When a question ended that may never have been on screen: for
    /// `UNSEEN_KEPT`, do not ask again.
    maybe_unseen: Option<Instant>,
    unsaved: UnsavedText,
    locale: Option<String>,
}

impl State {
    const fn new() -> Self {
        State {
            asked: None,
            requested: None,
            maybe_unseen: None,
            unsaved: UnsavedText {
                files: 0,
                merge: false,
                pr_text: false,
                drafts: 0,
            },
            locale: None,
        }
    }
}

static STATE: Mutex<State> = Mutex::new(State::new());

/// What the page holds, and the app's language for the question.
#[tauri::command]
pub(crate) fn quit_unsaved_set(unsaved: UnsavedText, locale: Option<String>) {
    report(&STATE, unsaved, locale);
}

fn report(state: &Mutex<State>, unsaved: UnsavedText, locale: Option<String>) {
    // Poisoned: GitWand quits without asking, whatever is kept here.
    if let Ok(mut s) = state.lock() {
        s.unsaved = unsaved;
        s.locale = locale;
    }
}

/// A page starts loading: the text of the one before is gone. The language
/// stays, for the sessions that survive a reload. What came of a question
/// does not.
pub(crate) fn page_replaced() {
    forget_text(&STATE);
}

fn forget_text(state: &Mutex<State>) {
    if let Ok(mut s) = state.lock() {
        s.unsaved = UnsavedText::default();
        s.maybe_unseen = None;
    }
}

/// `{n} word`, for one or for several; nothing for none.
fn counted(n: usize, [one, many]: [&str; 2]) -> Option<String> {
    match n {
        0 => None,
        1 => Some(one.replace("{}", "1")),
        _ => Some(many.replace("{}", &n.to_string())),
    }
}

/// `None`: nothing would be lost.
fn quit_prompt(
    locale: Option<&str>,
    cause: Cause,
    active: &Active,
    unsaved: &UnsavedText,
) -> Option<Prompt> {
    struct Words {
        /// Title, accept, decline; then what stops and what is lost, `{}`
        /// being a list of one or several things of any gender.
        quit: [&'static str; 5],
        update: [&'static str; 5],
        agents: [&'static str; 2],
        runs: [&'static str; 2],
        shells: [&'static str; 2],
        files: [&'static str; 2],
        merge: &'static str,
        pr_text: &'static str,
        /// After other things, and alone.
        drafts: [&'static str; 2],
        texts: [&'static str; 2],
        comma: &'static str,
    }
    let w = match locale.unwrap_or("en") {
        "fr" => Words {
            quit: [
                "Quitter GitWand\u{a0}?",
                "Quitter",
                "Annuler",
                "Quitter arrêtera ce qui est encore en cours\u{a0}: {}.",
                "Quitter fera perdre ce qui n'est pas enregistré\u{a0}: {}.",
            ],
            update: [
                "Installer la mise à jour et redémarrer\u{a0}?",
                "Installer",
                "Plus tard",
                "Le redémarrage arrêtera ce qui est encore en cours\u{a0}: {}.",
                "Le redémarrage fera perdre ce qui n'est pas enregistré\u{a0}: {}.",
            ],
            agents: ["{} agent", "{} agents"],
            runs: [
                "{} exécution en arrière-plan",
                "{} exécutions en arrière-plan",
            ],
            shells: ["{} terminal", "{} terminaux"],
            files: ["{} fichier", "{} fichiers"],
            merge: "une fusion en cours",
            pr_text: "une pull request en cours de rédaction",
            drafts: ["{} autre texte", "{} autres textes"],
            texts: ["{} texte", "{} textes"],
            comma: ", ",
        },
        "es" => Words {
            quit: [
                "¿Salir de GitWand?",
                "Salir",
                "Cancelar",
                "Al salir se detendrá lo que aún está en curso: {}.",
                "Al salir se perderá lo que no está guardado: {}.",
            ],
            update: [
                "¿Instalar la actualización y reiniciar?",
                "Instalar",
                "Más tarde",
                "Al reiniciar se detendrá lo que aún está en curso: {}.",
                "Al reiniciar se perderá lo que no está guardado: {}.",
            ],
            agents: ["{} agente", "{} agentes"],
            runs: [
                "{} ejecución en segundo plano",
                "{} ejecuciones en segundo plano",
            ],
            shells: ["{} terminal", "{} terminales"],
            files: ["{} archivo", "{} archivos"],
            merge: "una fusión en curso",
            pr_text: "una pull request que estás escribiendo",
            drafts: ["{} texto más", "{} textos más"],
            texts: ["{} texto", "{} textos"],
            comma: ", ",
        },
        "pt-BR" => Words {
            quit: [
                "Sair do GitWand?",
                "Sair",
                "Cancelar",
                "Sair vai interromper o que ainda está em andamento: {}.",
                "Sair vai descartar o que não foi salvo: {}.",
            ],
            update: [
                "Instalar a atualização e reiniciar?",
                "Instalar",
                "Mais tarde",
                "Reiniciar vai interromper o que ainda está em andamento: {}.",
                "Reiniciar vai descartar o que não foi salvo: {}.",
            ],
            agents: ["{} agente", "{} agentes"],
            runs: [
                "{} execução em segundo plano",
                "{} execuções em segundo plano",
            ],
            shells: ["{} terminal", "{} terminais"],
            files: ["{} arquivo", "{} arquivos"],
            merge: "um merge em andamento",
            pr_text: "uma pull request sendo escrita",
            drafts: ["{} outro texto", "{} outros textos"],
            texts: ["{} texto", "{} textos"],
            comma: ", ",
        },
        "zh-CN" => Words {
            quit: [
                "退出 GitWand？",
                "退出",
                "取消",
                "仍在运行，退出后将停止：{}。",
                "尚未保存，退出后将丢失：{}。",
            ],
            update: [
                "安装更新并重新启动？",
                "安装",
                "稍后",
                "仍在运行，重新启动后将停止：{}。",
                "尚未保存，重新启动后将丢失：{}。",
            ],
            agents: ["{} 个智能体", "{} 个智能体"],
            runs: ["{} 个后台运行", "{} 个后台运行"],
            shells: ["{} 个终端", "{} 个终端"],
            files: ["{} 个文件", "{} 个文件"],
            merge: "正在进行的合并",
            pr_text: "正在撰写的拉取请求",
            drafts: ["另外 {} 段文本", "另外 {} 段文本"],
            texts: ["{} 段文本", "{} 段文本"],
            comma: "、",
        },
        _ => Words {
            quit: [
                "Quit GitWand?",
                "Quit",
                "Cancel",
                "Still running, and stopped if you quit: {}.",
                "Not saved, and lost if you quit: {}.",
            ],
            update: [
                "Install the update and restart?",
                "Install",
                "Later",
                "Still running, and stopped by the restart: {}.",
                "Not saved, and lost in the restart: {}.",
            ],
            agents: ["{} agent", "{} agents"],
            runs: ["{} background run", "{} background runs"],
            shells: ["{} terminal", "{} terminals"],
            files: ["{} file", "{} files"],
            merge: "a merge in progress",
            pr_text: "a pull request being written",
            drafts: ["{} other text", "{} other texts"],
            texts: ["{} text", "{} texts"],
            comma: ", ",
        },
    };
    let [title, accept, decline, running, not_saved] = match cause {
        Cause::Quit => w.quit,
        Cause::Update => w.update,
    };
    let alone = unsaved.files == 0 && !unsaved.merge && !unsaved.pr_text;
    let line = |sentence: &str, items: Vec<Option<String>>| {
        let items: Vec<String> = items.into_iter().flatten().collect();
        (!items.is_empty()).then(|| sentence.replace("{}", &items.join(w.comma)))
    };
    let lines = [
        line(
            running,
            vec![
                counted(active.agents, w.agents),
                counted(active.runs, w.runs),
                counted(active.shells, w.shells),
            ],
        ),
        line(
            not_saved,
            vec![
                counted(unsaved.files as usize, w.files),
                unsaved.merge.then(|| w.merge.to_string()),
                unsaved.pr_text.then(|| w.pr_text.to_string()),
                counted(
                    unsaved.drafts as usize,
                    if alone { w.texts } else { w.drafts },
                ),
            ],
        ),
    ];
    let body = lines.into_iter().flatten().collect::<Vec<_>>().join("\n");
    (!body.is_empty()).then(|| prompt(title, body, accept, decline))
}

type Exit = Arc<dyn Fn() + Send + Sync>;

/// The answer still to come. Dropped without one (no window, no thread, a
/// panic), it quits.
struct Answer {
    state: &'static Mutex<State>,
    exit: Exit,
    /// When the dialog was launched.
    launched: Instant,
    given: bool,
}

impl Answer {
    fn give(self, reply: Reply) {
        self.give_at(reply, Instant::now());
    }

    /// Only a yes and a certain failure quit. A "no" never does; one that may
    /// be a failure is remembered, for the next request.
    fn give_at(mut self, reply: Reply, now: Instant) {
        self.given = true;
        let maybe_unseen = match reply {
            Reply::Accepted | Reply::NotShown => return (self.exit)(),
            Reply::Declined => false,
            Reply::Unclear => now.saturating_duration_since(self.launched) < UNSEEN,
        };
        match self.state.lock() {
            Ok(mut s) => {
                s.asked = None;
                s.maybe_unseen = maybe_unseen.then_some(now);
            }
            Err(_) => (self.exit)(),
        }
    }
}

impl Drop for Answer {
    fn drop(&mut self) {
        if !self.given {
            (self.exit)();
        }
    }
}

enum Step {
    Quit,
    Ask(Prompt),
    /// The question is on screen, or this is still the request before.
    Wait,
}

fn next_step(state: &Mutex<State>, cause: Cause, now: Instant, active: &Active) -> Step {
    let Ok(mut s) = state.lock() else {
        return Step::Quit;
    };
    let since = |at: Instant| now.saturating_duration_since(at);
    let separate = s.requested.is_none_or(|at| since(at) >= SEPARATE);
    s.requested = Some(now);
    let Some(question) = quit_prompt(s.locale.as_deref(), cause, active, &s.unsaved) else {
        return Step::Quit;
    };
    match s.asked {
        Some(at) if cause == Cause::Quit && separate && since(at) >= INSISTS_AFTER => Step::Quit,
        Some(_) => Step::Wait,
        None if s.maybe_unseen.is_some_and(|at| since(at) <= UNSEEN_KEPT) => {
            if separate {
                Step::Quit
            } else {
                Step::Wait
            }
        }
        None => {
            s.asked = Some(now);
            Step::Ask(question)
        }
    }
}

/// Asks if something would be lost, and returns at once. True: quit now;
/// false: a question is on screen, and its answer calls `exit`.
fn may_quit(
    state: &'static Mutex<State>,
    cause: Cause,
    now: Instant,
    active: impl FnOnce() -> Active,
    ask: impl FnOnce(&Prompt, Answer),
    exit: Exit,
) -> bool {
    let step = catch_unwind(AssertUnwindSafe(|| next_step(state, cause, now, &active())));
    match step.unwrap_or(Step::Quit) {
        Step::Quit => true,
        Step::Wait => false,
        Step::Ask(question) => {
            let answer = Answer {
                state,
                exit,
                launched: now,
                given: false,
            };
            // A panic drops `answer`, which quits.
            let _ = catch_unwind(AssertUnwindSafe(|| ask(&question, answer)));
            false
        }
    }
}

/// Whether an update may install now, and stop what runs. As for quitting,
/// a question that cannot be asked is a yes. False: "Later", or another
/// question is on screen. `ask` returns once `Answer` is given.
fn may_update(
    state: &'static Mutex<State>,
    now: Instant,
    active: impl FnOnce() -> Active,
    ask: impl FnOnce(&Prompt, Answer),
) -> bool {
    let agreed = Arc::new(AtomicBool::new(false));
    let agree = Arc::clone(&agreed);
    let install = Arc::new(move || agree.store(true, Ordering::SeqCst));
    may_quit(state, Cause::Update, now, active, ask, install) || agreed.load(Ordering::SeqCst)
}

/// On a thread of its own, which waits for the answer: the main one is inside
/// an event, which must end before the window is touched, and stays free while
/// the question is open. Whatever fails drops `answer`, which quits.
fn show(app: AppHandle, question: Prompt, answer: Answer) {
    let _ = std::thread::Builder::new().spawn(move || ask_on_window(&app, &question, answer));
}

/// Asks, and waits for the answer: never on the main thread.
fn ask_on_window(app: &AppHandle, question: &Prompt, mut answer: Answer) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    // The question hangs from the window: neither may be hidden, the app by
    // Cmd+H or the window by the tray.
    #[cfg(target_os = "macos")]
    let _ = app.show();
    let _ = window.show();
    let _ = window.unminimize();
    let _ = window.set_focus();
    answer.launched = Instant::now();
    let reply = reply(&window, question);
    answer.give(reply);
}

fn ask_to_quit(app: &AppHandle) -> bool {
    let to_exit = app.clone();
    may_quit(
        &STATE,
        Cause::Quit,
        Instant::now(),
        terminal::active,
        |question, answer| show(app.clone(), question.clone(), answer),
        Arc::new(move || to_exit.exit(0)),
    )
}

/// Quits, after a question if something would be lost. Returns at once.
pub(crate) fn request_quit(app: &AppHandle) {
    if ask_to_quit(app) {
        app.exit(0);
    }
}

/// Asks before an update stops what runs; true at once when nothing would be
/// lost. The page downloads before it, and installs after a yes.
///
/// On Windows the installer ends GitWand without `RunEvent::Exit`: a yes stops
/// the sessions here. Not with `cleanup`, after which nothing can start: an
/// install can still fail (the user refuses the system's own question), and
/// GitWand then goes on, able to start sessions again and to clean up when it
/// quits. Elsewhere the relaunch after the install goes through `cleanup`.
#[tauri::command]
pub(crate) async fn quit_confirm_update(app: AppHandle) -> bool {
    let asked = tauri::async_runtime::spawn_blocking(move || {
        let ask = |question: &Prompt, answer: Answer| match one_window() {
            Ok(_alone) => ask_on_window(&app, question, answer),
            // Another native question is on screen: not now.
            Err(_) => answer.give(Reply::Declined),
        };
        let yes = may_update(&STATE, Instant::now(), terminal::active, ask);
        if yes && cfg!(windows) {
            once_within(&Once::new(), CLEANUP_LIMIT, terminal::terminal_stop_all);
        }
        yes
    });
    // A failure to ask installs.
    asked.await.unwrap_or(true)
}

/// The id of the Quit item of both menus. An ordinary item with the usual
/// shortcut: the system's own sends `terminate:`, which nothing can hold back.
const MENU_QUIT: &str = "app:quit";

/// App-wide: receives every menu event, acts on Quit only.
pub(crate) fn on_menu_event(app: &AppHandle, id: &str) {
    if id == MENU_QUIT {
        request_quit(app);
    }
}

/// The window's close button. True: it must stay open, a question is on it.
pub(crate) fn keeps_open(app: &AppHandle) -> bool {
    !ask_to_quit(app)
}

/// The item's id, label and shortcut.
fn quit_item(locale: Option<&str>) -> (&'static str, &'static str, &'static str) {
    let label = match locale.unwrap_or("en") {
        "fr" => "Quitter GitWand",
        "es" => "Salir de GitWand",
        "pt-BR" => "Sair do GitWand",
        "zh-CN" => "退出 GitWand",
        _ => "Quit GitWand",
    };
    (MENU_QUIT, label, "CmdOrCtrl+Q")
}

/// Cmd+Q and nothing else: `characters` are those of the layout in use, with
/// Command held (a Russian layout gives a Latin `q`), as menus compare them.
/// Caps Lock is not a key held down.
#[cfg(target_os = "macos")]
fn is_quit_key(characters: &str, modifiers: objc2_app_kit::NSEventModifierFlags) -> bool {
    use objc2_app_kit::NSEventModifierFlags as Flag;
    let held = modifiers & (Flag::Command | Flag::Shift | Flag::Control | Flag::Option);
    held == Flag::Command
        && !modifiers.contains(Flag::Function)
        && characters.eq_ignore_ascii_case("q")
}

/// Sees Cmd+Q before the page. The menu sees it only after: with the focus in
/// a page that no longer answers, it would do nothing.
///
/// A local monitor gets the keys sent to GitWand only, whichever of its windows
/// has them, or none: there too the menu would quit. It swallows the key, so
/// that the menu does not ask a second time. A key held down is one request.
/// Call on the main thread, once.
#[cfg(target_os = "macos")]
pub(crate) fn watch_quit_key(app: &AppHandle) {
    use objc2_app_kit::{NSEvent, NSEventMask};
    use std::ptr::NonNull;

    let app = app.clone();
    let seen = block2::RcBlock::new(move |event: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit gives a valid event for the time of the call.
        let key = unsafe { event.as_ref() };
        let characters = key.characters().map(|c| c.to_string()).unwrap_or_default();
        if !is_quit_key(&characters, key.modifierFlags()) {
            return event.as_ptr();
        }
        if !key.isARepeat() {
            request_quit(&app);
        }
        std::ptr::null_mut()
    });
    // SAFETY: the block returns the event it was given, or null.
    let monitor = unsafe {
        NSEvent::addLocalMonitorForEventsMatchingMask_handler(NSEventMask::KeyDown, &seen)
    };
    // Never removed: it lives as long as GitWand.
    std::mem::forget(monitor);
}

/// Ends `submenu`, one of the menu the page is building, with the Quit item.
/// Made and handled here: choosing it does not need the page. Its shortcut
/// does, as the page that has the focus sees the keys first; on macOS
/// `watch_quit_key` comes before both.
///
/// Off the main thread: another menu command may hold the resources while it
/// waits for that thread.
#[tauri::command(async)]
pub(crate) fn app_menu_add_quit(
    window: tauri::WebviewWindow,
    submenu: u32,
    locale: Option<String>,
) -> Result<(), String> {
    use tauri::menu::{MenuItem, Submenu};
    let submenu = window
        .resources_table()
        .get::<Submenu<tauri::Wry>>(submenu)
        .map_err(|e| e.to_string())?;
    let (id, label, accelerator) = quit_item(locale.as_deref());
    MenuItem::with_id(&window, id, label, true, Some(accelerator))
        .and_then(|item| submenu.append(&item))
        .map_err(|e| e.to_string())
}

/// Cleans up at `RunEvent::Exit`, the one event that every way out goes
/// through, also those that cannot be asked about: Dock › Quit, a log out, a
/// relaunch. Register it first: plugins get that event in their order, before
/// `run`, and telemetry takes seconds to send what it holds.
pub(crate) fn cleanup_plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri::plugin::Builder::new("quit-cleanup")
        .on_event(|_app, event| {
            if let tauri::RunEvent::Exit = event {
                cleanup();
            }
        })
        .build()
}

/// Stops every process GitWand started, once per process whatever calls it.
/// Another caller waits until it is done.
fn cleanup() {
    static DONE: Once = Once::new();
    once_within(&DONE, CLEANUP_LIMIT, || {
        terminal::terminal_close_all();
        super::watcher::stop_all();
    });
}

/// Runs `work` the first time only, on its own thread, and stops waiting for
/// it after `limit`: a process that does not die must not keep GitWand open.
fn once_within(done: &Once, limit: Duration, work: fn()) {
    done.call_once(|| {
        let (ended, end) = std::sync::mpsc::channel::<()>();
        let worker = std::thread::Builder::new().spawn(move || {
            // Dropped when `work` ends, also by a panic.
            let _ended = ended;
            work();
        });
        match worker {
            Ok(_) => {
                let _ = end.recv_timeout(limit);
            }
            // No thread to be had: better late than leaving them running.
            Err(_) => {
                let _ = catch_unwind(work);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    const LOCALES: [&str; 5] = ["en", "fr", "es", "pt-BR", "zh-CN"];

    fn active(agents: usize, runs: usize, shells: usize) -> Active {
        Active {
            shells,
            agents,
            runs,
        }
    }

    fn text(files: u32, merge: bool, pr_text: bool, drafts: u32) -> UnsavedText {
        UnsavedText {
            files,
            merge,
            pr_text,
            drafts,
        }
    }

    fn body(locale: &str, a: &Active, u: &UnsavedText) -> String {
        quit_prompt(Some(locale), Cause::Quit, a, u).unwrap().body
    }

    #[test]
    fn nothing_to_lose_asks_nothing() {
        for locale in LOCALES {
            for cause in [Cause::Quit, Cause::Update] {
                assert_eq!(
                    quit_prompt(
                        Some(locale),
                        cause,
                        &active(0, 0, 0),
                        &UnsavedText::default()
                    ),
                    None
                );
            }
        }
    }

    #[test]
    fn the_english_question() {
        let p = quit_prompt(None, Cause::Quit, &active(2, 3, 4), &text(5, true, true, 6)).unwrap();
        assert_eq!(p.title, "Quit GitWand?");
        assert_eq!(
            p.body,
            "Still running, and stopped if you quit: 2 agents, 3 background runs, 4 terminals.\n\
             Not saved, and lost if you quit: 5 files, a merge in progress, \
             a pull request being written, 6 other texts."
        );
        assert_eq!((p.accept.as_str(), p.decline.as_str()), ("Quit", "Cancel"));

        let p = quit_prompt(
            None,
            Cause::Update,
            &active(1, 0, 0),
            &text(0, false, false, 0),
        );
        let p = p.unwrap();
        assert_eq!(p.title, "Install the update and restart?");
        assert_eq!(
            (p.accept.as_str(), p.decline.as_str()),
            ("Install", "Later")
        );
        // A language GitWand does not have.
        assert_eq!(
            quit_prompt(
                Some("de"),
                Cause::Quit,
                &active(1, 0, 0),
                &text(0, false, false, 0)
            )
            .unwrap()
            .title,
            "Quit GitWand?"
        );
    }

    #[test]
    fn only_the_lines_and_the_kinds_that_apply() {
        let none = text(0, false, false, 0);
        for (a, line) in [
            (active(1, 0, 0), "1 agent."),
            (active(0, 1, 0), "1 background run."),
            (active(0, 0, 1), "1 terminal."),
            (active(2, 0, 1), "2 agents, 1 terminal."),
        ] {
            assert_eq!(
                body("en", &a, &none),
                format!("Still running, and stopped if you quit: {line}")
            );
        }
        for (u, line) in [
            (text(1, false, false, 0), "1 file."),
            (text(0, true, false, 0), "a merge in progress."),
            (text(0, false, true, 0), "a pull request being written."),
            (text(0, false, false, 1), "1 text."),
            (text(0, false, false, 2), "2 texts."),
            (text(1, false, false, 1), "1 file, 1 other text."),
            (
                text(0, true, false, 2),
                "a merge in progress, 2 other texts.",
            ),
            (
                text(0, false, true, 1),
                "a pull request being written, 1 other text.",
            ),
        ] {
            assert_eq!(
                body("en", &active(0, 0, 0), &u),
                format!("Not saved, and lost if you quit: {line}")
            );
        }
    }

    #[test]
    fn five_languages_with_their_singular_and_plural() {
        let one = |l| body(l, &active(1, 1, 1), &text(1, true, true, 1));
        let two = |l| body(l, &active(2, 2, 2), &text(2, true, true, 2));
        for (locale, singular, plural) in [
            (
                "fr",
                vec![
                    "1 agent,",
                    "1 exécution ",
                    "1 terminal.",
                    "1 fichier,",
                    "1 autre texte.",
                ],
                vec![
                    "2 agents,",
                    "2 exécutions ",
                    "2 terminaux.",
                    "2 fichiers,",
                    "2 autres textes.",
                ],
            ),
            (
                "es",
                vec![
                    "1 agente,",
                    "1 ejecución ",
                    "1 terminal.",
                    "1 archivo,",
                    "1 texto más.",
                ],
                vec![
                    "2 agentes,",
                    "2 ejecuciones ",
                    "2 terminales.",
                    "2 archivos,",
                    "2 textos más.",
                ],
            ),
            (
                "pt-BR",
                vec![
                    "1 agente,",
                    "1 execução ",
                    "1 terminal.",
                    "1 arquivo,",
                    "1 outro texto.",
                ],
                vec![
                    "2 agentes,",
                    "2 execuções ",
                    "2 terminais.",
                    "2 arquivos,",
                    "2 outros textos.",
                ],
            ),
            (
                "zh-CN",
                vec![
                    "1 个智能体",
                    "1 个后台运行",
                    "1 个终端",
                    "1 个文件",
                    "另外 1 段文本",
                ],
                vec![
                    "2 个智能体",
                    "2 个后台运行",
                    "2 个终端",
                    "2 个文件",
                    "另外 2 段文本",
                ],
            ),
        ] {
            for words in singular {
                assert!(
                    one(locale).contains(words),
                    "{locale} {words}: {}",
                    one(locale)
                );
            }
            for words in plural {
                assert!(
                    two(locale).contains(words),
                    "{locale} {words}: {}",
                    two(locale)
                );
            }
        }
        // No text left in another language.
        let all = |cause| {
            LOCALES
                .iter()
                .map(|l| quit_prompt(Some(l), cause, &active(1, 1, 1), &text(1, true, true, 1)))
                .map(Option::unwrap)
                .flat_map(|p| {
                    let mut texts = vec![p.title, p.accept, p.decline];
                    texts.extend(p.body.lines().map(str::to_string));
                    texts
                })
                .collect::<Vec<_>>()
        };
        for cause in [Cause::Quit, Cause::Update] {
            let texts = all(cause);
            assert_eq!(texts.len(), 25);
            let mut different = texts.clone();
            different.sort();
            different.dedup();
            // "Cancelar" and "Instalar" are both Spanish and Portuguese.
            assert_eq!(different.len(), 24, "{texts:?}");
        }
    }

    #[test]
    fn a_text_alone_is_not_another_one() {
        for (locale, one, two) in [
            ("fr", ": 1 texte.", ": 2 textes."),
            ("es", ": 1 texto.", ": 2 textos."),
            ("pt-BR", ": 1 texto.", ": 2 textos."),
            ("zh-CN", "：1 段文本。", "：2 段文本。"),
        ] {
            for (n, end) in [(1, one), (2, two)] {
                let b = body(locale, &active(1, 0, 0), &text(0, false, false, n));
                let b = b.replace('\u{a0}', "");
                assert!(b.ends_with(end), "{b}");
            }
        }
    }

    /// A sentence that agrees with its list would be wrong for one thing.
    #[test]
    fn the_sentences_fit_one_thing_as_well_as_several() {
        for (locale, running, not_saved) in [
            (
                "fr",
                "Quitter arrêtera ce qui est encore en cours\u{a0}: 1 exécution en arrière-plan.",
                "Quitter fera perdre ce qui n'est pas enregistré\u{a0}: une fusion en cours.",
            ),
            (
                "es",
                "Al salir se detendrá lo que aún está en curso: 1 ejecución en segundo plano.",
                "Al salir se perderá lo que no está guardado: una fusión en curso.",
            ),
            (
                "pt-BR",
                "Sair vai interromper o que ainda está em andamento: 1 execução em segundo plano.",
                "Sair vai descartar o que não foi salvo: um merge em andamento.",
            ),
        ] {
            assert_eq!(
                body(locale, &active(0, 1, 0), &text(0, true, false, 0)),
                format!("{running}\n{not_saved}")
            );
        }
    }

    #[test]
    fn an_update_does_not_speak_of_quitting() {
        for (locale, quits) in [
            ("en", "quit"),
            ("fr", "quitt"),
            ("es", "salir"),
            ("pt-BR", "sair"),
            ("zh-CN", "退出"),
        ] {
            let all = |cause| {
                let p = quit_prompt(
                    Some(locale),
                    cause,
                    &active(1, 1, 1),
                    &text(1, true, true, 1),
                );
                let p = p.unwrap();
                format!("{} {} {} {}", p.title, p.body, p.accept, p.decline).to_lowercase()
            };
            assert_eq!(all(Cause::Quit).matches(quits).count(), 4, "{locale}");
            assert!(!all(Cause::Update).contains(quits), "{locale}");
        }
    }

    /// A state of its own, and what a request did with it.
    struct Case {
        state: &'static Mutex<State>,
        exits: Arc<AtomicUsize>,
        start: Instant,
    }

    impl Case {
        fn new() -> Self {
            Case {
                state: Box::leak(Box::new(Mutex::new(State::new()))),
                exits: Arc::default(),
                start: Instant::now(),
            }
        }

        fn request(&self, at_ms: u64, agents: usize, ask: impl FnOnce(&Prompt, Answer)) -> bool {
            let exits = Arc::clone(&self.exits);
            may_quit(
                self.state,
                Cause::Quit,
                self.at(at_ms),
                || active(agents, 0, 0),
                ask,
                Arc::new(move || {
                    exits.fetch_add(1, Ordering::SeqCst);
                }),
            )
        }

        fn update(&self, at_ms: u64, agents: usize, ask: impl FnOnce(&Prompt, Answer)) -> bool {
            may_update(self.state, self.at(at_ms), || active(agents, 0, 0), ask)
        }

        /// A request that must show the question; its answer is returned.
        fn asked(&self, at_ms: u64) -> Answer {
            let mut answer = None;
            assert!(!self.request(at_ms, 1, |_, a| answer = Some(a)));
            answer.expect("the question was not asked")
        }

        fn at(&self, ms: u64) -> Instant {
            self.start + Duration::from_millis(ms)
        }

        fn exits(&self) -> usize {
            self.exits.load(Ordering::SeqCst)
        }

        fn poison(&self) {
            let state = self.state;
            let _ = std::thread::spawn(move || {
                let _held = state.lock().unwrap();
                panic!("poisoned on purpose");
            })
            .join();
            assert!(self.state.is_poisoned());
        }
    }

    fn never(_: &Prompt, _: Answer) {
        panic!("asked");
    }

    #[test]
    fn nothing_to_lose_quits_without_asking() {
        let case = Case::new();
        assert!(case.request(0, 0, |_, _| unreachable!()));
    }

    #[test]
    fn what_the_page_reported_is_asked_about_until_it_is_replaced() {
        let case = Case::new();
        report(case.state, text(1, false, false, 0), Some("fr".into()));
        let mut shown = None;
        assert!(!case.request(0, 0, |p, a| {
            shown = Some(p.clone());
            a.give_at(Reply::Declined, case.at(500));
        }));
        assert_eq!(shown.unwrap().title, "Quitter GitWand\u{a0}?");
        forget_text(case.state);
        assert!(case.request(1000, 0, |_, _| unreachable!()));
        // The language outlives the page: its sessions do too.
        let mut shown = None;
        assert!(!case.request(2000, 1, |p, a| {
            shown = Some(p.clone());
            a.give_at(Reply::Accepted, case.at(2500));
        }));
        assert_eq!(shown.unwrap().title, "Quitter GitWand\u{a0}?");
    }

    #[test]
    fn a_double_press_is_ignored_and_insisting_quits() {
        let case = Case::new();
        let answer = case.asked(0);
        assert!(!case.request(1, 1, never));
        assert!(!case.request(1400, 1, never));
        // 2 s after the question, but too close to the one before.
        assert!(!case.request(1899, 1, never));
        assert!(!case.request(2398, 1, never));
        assert_eq!(case.exits(), 0);
        // Insisting quits at once, without a second question.
        assert!(case.request(2898, 1, never));
        answer.give_at(Reply::Declined, case.at(3000));
    }

    #[test]
    fn a_key_held_down_never_insists() {
        let case = Case::new();
        let _answer = std::mem::ManuallyDrop::new(case.asked(0));
        for ms in (400..20_000).step_by(90) {
            assert!(!case.request(ms, 1, never), "{ms}");
        }
        // Released, then pressed again.
        assert!(case.request(21_000, 1, never));
    }

    #[test]
    fn yes_quits_and_no_allows_a_new_question() {
        let case = Case::new();
        case.asked(0).give_at(Reply::Declined, case.at(900));
        assert_eq!(case.exits(), 0);
        // At once, not after the 2 seconds of a question on screen.
        let answer = case.asked(1000);
        answer.give_at(Reply::Accepted, case.at(1800));
        assert_eq!(case.exits(), 1);
    }

    #[test]
    fn a_no_never_quits_however_fast() {
        for reply in [Reply::Declined, Reply::Unclear] {
            for ms in [0, 20, 499, 500, 5000] {
                let case = Case::new();
                case.asked(0).give_at(reply, case.at(ms));
                assert_eq!(case.exits(), 0, "{reply:?} {ms}");
            }
        }
    }

    #[test]
    fn after_a_no_that_may_be_a_failure_the_next_request_quits() {
        let case = Case::new();
        case.asked(0).give_at(Reply::Unclear, case.at(20));
        // The same key, still held: nothing, and no second question.
        assert!(!case.request(90, 1, never));
        assert!(!case.request(400, 1, never));
        assert!(!case.request(899, 1, never));
        assert_eq!(case.exits(), 0);
        assert!(case.request(1399, 1, never));
    }

    #[test]
    fn a_maybe_unseen_question_is_forgotten_after_20_s_or_with_its_page() {
        let unseen = || {
            let case = Case::new();
            case.asked(0).give_at(Reply::Unclear, case.at(100));
            case
        };
        assert!(unseen().request(20_100, 1, never));
        // Hours later, or a page later: a question again.
        std::mem::forget(unseen().asked(20_101));
        let case = unseen();
        forget_text(case.state);
        std::mem::forget(case.asked(5000));
        // An ignored request does not make the mark last.
        let case = unseen();
        assert!(!case.request(300, 1, never));
        std::mem::forget(case.asked(20_200));
        // A real answer clears it.
        let case = unseen();
        case.asked(30_000).give_at(Reply::Declined, case.at(30_100));
        std::mem::forget(case.asked(31_000));
    }

    #[test]
    fn a_no_that_was_read_or_clicked_asks_again() {
        // Closed after a time to read it; a button, which was there to press.
        for (reply, ms) in [(Reply::Unclear, 500), (Reply::Declined, 20)] {
            let case = Case::new();
            case.asked(0).give_at(reply, case.at(ms));
            std::mem::forget(case.asked(1000));
            assert_eq!(case.exits(), 0);
        }
    }

    #[test]
    fn the_clock_of_an_unseen_question_starts_when_it_is_launched() {
        let case = Case::new();
        // A slow start: the window had to be shown first.
        let mut answer = case.asked(0);
        answer.launched = case.at(3000);
        answer.give_at(Reply::Unclear, case.at(3010));
        assert_eq!(case.exits(), 0);
        assert!(case.request(4000, 1, never));
    }

    #[test]
    fn a_certain_failure_quits_at_once() {
        let case = Case::new();
        case.asked(0).give_at(Reply::NotShown, case.at(5000));
        assert_eq!(case.exits(), 1);
    }

    #[test]
    fn an_update_asks_its_own_question_and_only_if_something_would_be_lost() {
        let case = Case::new();
        assert!(case.update(0, 0, never));
        let mut title = String::new();
        let mut answered = |at: u64, reply| {
            case.update(at, 1, |p, a| {
                title = p.title.clone();
                a.give_at(reply, case.at(at + 900));
            })
        };
        assert!(answered(1000, Reply::Accepted));
        assert!(!answered(3000, Reply::Declined));
        assert!(!answered(5000, Reply::Unclear));
        assert_eq!(title, "Install the update and restart?");
        assert_eq!(case.exits(), 0);
    }

    #[test]
    fn after_later_quitting_asks_as_usual() {
        let case = Case::new();
        assert!(!case.update(0, 1, |_, a| a.give_at(Reply::Declined, case.at(900))));
        let mut title = String::new();
        assert!(!case.request(1000, 1, |p, a| {
            title = p.title.clone();
            a.give_at(Reply::Accepted, case.at(2000));
        }));
        assert_eq!(title, "Quit GitWand?");
        assert_eq!(case.exits(), 1);
    }

    #[test]
    fn an_update_that_cannot_ask_installs() {
        let case = Case::new();
        assert!(case.update(0, 1, |_, a| drop(a)));
        assert!(Case::new().update(0, 1, never));
        assert!(Case::new().update(0, 1, |_, a| a.give(Reply::NotShown)));
        let case = Case::new();
        case.poison();
        assert!(case.update(0, 1, never));
        assert!(may_update(
            case.state,
            case.at(0),
            || panic!("count"),
            never
        ));
        // Maybe a failure: the next click installs.
        let case = Case::new();
        assert!(!case.update(0, 1, |_, a| a.give_at(Reply::Unclear, case.at(50))));
        assert!(case.update(2000, 1, never));
    }

    #[test]
    fn an_update_accepted_while_a_question_is_open_waits_for_the_next_click() {
        let case = Case::new();
        let quit = case.asked(0);
        // However long it has been there: this is not insisting to quit.
        for ms in [100, 5000, 60_000] {
            assert!(!case.update(ms, 1, never), "{ms}");
        }
        assert_eq!(case.exits(), 0);
        quit.give_at(Reply::Declined, case.at(61_000));
        assert!(case.update(62_000, 1, |_, a| a
            .give_at(Reply::Accepted, case.at(63_000))));
    }

    #[test]
    fn quitting_is_possible_while_an_update_asks() {
        let case = Case::new();
        assert!(!case.update(0, 1, |_, a| {
            assert!(!case.request(1000, 1, never));
            assert!(case.request(2500, 1, never));
            a.give_at(Reply::Declined, case.at(3000));
        }));
    }

    #[test]
    fn a_question_that_fails_or_panics_quits() {
        let case = Case::new();
        // No window, or a dialog that never calls back.
        assert!(!case.request(0, 1, |_, answer| drop(answer)));
        assert_eq!(case.exits(), 1);
        let case = Case::new();
        assert!(!case.request(0, 1, never));
        assert_eq!(case.exits(), 1);
    }

    #[test]
    fn a_count_that_panics_quits() {
        let case = Case::new();
        assert!(may_quit(
            case.state,
            Cause::Quit,
            case.at(0),
            || panic!("count"),
            never,
            Arc::new(|| {}),
        ));
    }

    #[test]
    fn a_poisoned_lock_quits() {
        let case = Case::new();
        case.poison();
        assert!(case.request(0, 1, |_, _| unreachable!()));
        // Poisoned while the question is on screen.
        let case = Case::new();
        let answer = case.asked(0);
        case.poison();
        answer.give_at(Reply::Declined, case.at(900));
        assert_eq!(case.exits(), 1);
    }

    #[test]
    fn cleanup_runs_once_and_the_others_wait_for_it() {
        static RUNS: AtomicUsize = AtomicUsize::new(0);
        static DONE: Once = Once::new();
        let ways: Vec<_> = (0..4)
            .map(|_| {
                std::thread::spawn(|| {
                    once_within(&DONE, Duration::from_secs(5), || {
                        std::thread::sleep(Duration::from_millis(50));
                        RUNS.fetch_add(1, Ordering::SeqCst);
                    });
                    RUNS.load(Ordering::SeqCst)
                })
            })
            .collect();
        for way in ways {
            assert_eq!(way.join().unwrap(), 1);
        }
        once_within(&DONE, Duration::from_secs(5), || {
            RUNS.fetch_add(1, Ordering::SeqCst);
        });
        assert_eq!(RUNS.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn cleanup_does_not_wait_past_its_limit_nor_for_a_panic() {
        let done = Once::new();
        let start = Instant::now();
        once_within(&done, Duration::from_millis(50), || {
            std::thread::sleep(Duration::from_secs(20))
        });
        assert!(start.elapsed() >= Duration::from_millis(50));
        assert!(start.elapsed() < Duration::from_secs(5));
        assert!(done.is_completed());
        let done = Once::new();
        once_within(&done, Duration::from_secs(20), || panic!("on purpose"));
        assert!(start.elapsed() < Duration::from_secs(5));
        assert!(done.is_completed());
    }

    #[test]
    fn the_report_reads_what_the_page_sends() {
        let u: UnsavedText =
            serde_json::from_str(r#"{"files":2,"merge":true,"prText":true,"drafts":1}"#).unwrap();
        assert_eq!(u, text(2, true, true, 1));
    }

    #[test]
    fn the_cleanup_comes_before_every_other_plugin_on_exit() {
        let lib = include_str!("../lib.rs");
        let plugins: Vec<_> = lib.split(".plugin(").skip(1).collect();
        assert!(plugins[0].starts_with("commands::quit_guard::cleanup_plugin())"));
        // The one it must not wait for is there, and after it.
        let telemetry = plugins
            .iter()
            .position(|p| p.starts_with("tauri_plugin_aptabase::"));
        assert!(telemetry.is_some_and(|at| at > 0));
        let here = include_str!("quit_guard.rs");
        let (_, plugin) = here.split_once("fn cleanup_plugin()").unwrap();
        let (plugin, _) = plugin.split_once("\n}\n").unwrap();
        let plugin: String = plugin.split_whitespace().collect();
        assert!(plugin.contains("iflettauri::RunEvent::Exit=event{cleanup();}"));
    }

    /// `cleanup` lets nothing start after it, and runs once: an install that
    /// fails would leave a GitWand that can neither work nor clean up.
    #[test]
    fn an_update_never_runs_the_cleanup_of_the_exit() {
        let here = include_str!("quit_guard.rs");
        let (_, update) = here.split_once("async fn quit_confirm_update(").unwrap();
        let (update, _) = update.split_once("\n}\n").unwrap();
        assert!(!update.contains("cleanup()"));
        // Elsewhere the exit stops them, once the install has succeeded.
        assert!(update.contains("yes && cfg!(windows)"));
        assert!(update.contains("terminal::terminal_stop_all"));
        assert!(include_str!("../lib.rs").contains("quit_guard::quit_confirm_update,"));
    }

    #[test]
    fn lib_rs_forgets_the_text_of_a_replaced_page() {
        let lib = include_str!("../lib.rs");
        let (_, load) = lib.split_once("PageLoadEvent::Started {").unwrap();
        let (load, _) = load.split_once("PageLoadEvent::Finished").unwrap();
        let (_, main) = load.split_once("webview.label() == \"main\" {").unwrap();
        assert!(main.contains("quit_guard::page_replaced()"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn only_command_and_q_is_the_quit_key() {
        use objc2_app_kit::NSEventModifierFlags as Flag;
        // The low bits say which of the two Command keys.
        for flags in [
            Flag::Command,
            Flag::Command | Flag::CapsLock,
            Flag(Flag::Command.0 | 0x108),
        ] {
            assert!(is_quit_key("q", flags));
            assert!(is_quit_key("Q", flags));
            for other in ["", "a", "й", "qq", "w"] {
                assert!(!is_quit_key(other, flags), "{other}");
            }
        }
        for flags in [
            Flag::empty(),
            Flag::Shift,
            Flag::Control,
            Flag::Command | Flag::Shift,
            Flag::Command | Flag::Option,
            Flag::Command | Flag::Control,
            Flag::Command | Flag::Function,
        ] {
            assert!(!is_quit_key("q", flags), "{flags:?}");
        }
    }

    #[test]
    fn the_quit_item_in_five_languages() {
        for (locale, label) in [
            (None, "Quit GitWand"),
            (Some("en"), "Quit GitWand"),
            (Some("fr"), "Quitter GitWand"),
            (Some("es"), "Salir de GitWand"),
            (Some("pt-BR"), "Sair do GitWand"),
            (Some("zh-CN"), "退出 GitWand"),
        ] {
            assert_eq!(quit_item(locale), ("app:quit", label, "CmdOrCtrl+Q"));
        }
    }

    /// The menu, its key, the tray and the close button ask, and nothing else.
    #[test]
    fn the_ways_out_that_ask_and_no_other_event_does() {
        let lib = include_str!("../lib.rs");
        let tray = include_str!("agent_tray.rs");
        let here = include_str!("quit_guard.rs");
        let (here, _) = here.split_once("#[cfg(test)]").unwrap();
        let squeezed = |s: &str| s.split_whitespace().collect::<String>();
        let (lib, tray, here) = (squeezed(lib), squeezed(tray), squeezed(here));
        assert!(lib.contains(
            ".on_menu_event(|app,event|commands::quit_guard::on_menu_event(app,event.id().as_ref()))"
        ));
        // Held back only while there is a question.
        assert!(lib.contains(
            "tauri::WindowEvent::CloseRequested{api,..}ifwindow.label()==\"main\"=>{\
             ifcommands::quit_guard::keeps_open(window.app_handle()){api.prevent_close();}}"
        ));
        assert_eq!(lib.matches("prevent_close").count(), 1);
        assert!(!lib.contains("prevent_exit"));
        assert!(tray.contains("TrayAction::Quit=>crate::commands::quit_guard::request_quit(app)"));
        assert_eq!(tray.matches("request_quit").count(), 1);
        assert!(here.contains("ifid==MENU_QUIT{request_quit(app);}"));
        assert!(here.contains("if!key.isARepeat(){request_quit(&app);}"));
        assert_eq!(here.matches("request_quit(").count(), 3);
        assert_eq!(lib.matches("quit_guard::watch_quit_key(").count(), 1);
    }
}
