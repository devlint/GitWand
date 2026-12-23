//! v4 — One way to quit, that knows what would be lost.
//!
//! Quitting must never become impossible: whatever goes wrong with the
//! question (no window, an error, a panic, a poisoned lock), GitWand quits.
//! Rust never waits for the page: the page says in advance what text it holds
//! (`quit_unsaved_set`), and Rust counts the sessions itself.

use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::{Arc, Mutex, Once};
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Manager};

use super::native_prompt::{ask_native_then, prompt, Prompt};
use super::terminal::{self, Active};

/// A second request is a double press before this, and "just quit" after.
const INSISTS_AFTER: Duration = Duration::from_secs(2);

/// Nobody reads a question and declines it this fast: Windows answers
/// "Cancel" at once when it could not show the dialog.
const UNSEEN: Duration = Duration::from_millis(100);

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
    #[allow(dead_code)]
    Update,
}

struct State {
    /// When the question on screen was asked.
    asked: Option<Instant>,
    unsaved: UnsavedText,
    locale: Option<String>,
}

impl State {
    const fn new() -> Self {
        State {
            asked: None,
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
/// stays, for the sessions that survive a reload.
pub(crate) fn page_replaced() {
    forget_text(&STATE);
}

fn forget_text(state: &Mutex<State>) {
    if let Ok(mut s) = state.lock() {
        s.unsaved = UnsavedText::default();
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
        quit: [&'static str; 3],
        update: [&'static str; 3],
        /// Each `{}` is the list.
        running: &'static str,
        not_saved: &'static str,
        agents: [&'static str; 2],
        runs: [&'static str; 2],
        shells: [&'static str; 2],
        files: [&'static str; 2],
        merge: &'static str,
        pr_text: &'static str,
        drafts: [&'static str; 2],
        comma: &'static str,
    }
    let w = match locale.unwrap_or("en") {
        "fr" => Words {
            quit: ["Quitter GitWand\u{a0}?", "Quitter", "Annuler"],
            update: [
                "Installer la mise à jour et redémarrer\u{a0}?",
                "Installer",
                "Plus tard",
            ],
            running: "Encore en cours, et arrêtés si vous quittez\u{a0}: {}.",
            not_saved: "Pas enregistrés, et perdus si vous quittez\u{a0}: {}.",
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
            comma: ", ",
        },
        "es" => Words {
            quit: ["¿Salir de GitWand?", "Salir", "Cancelar"],
            update: [
                "¿Instalar la actualización y reiniciar?",
                "Instalar",
                "Más tarde",
            ],
            running: "Aún en curso, y se detendrán si sales: {}.",
            not_saved: "Sin guardar, y se perderán si sales: {}.",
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
            comma: ", ",
        },
        "pt-BR" => Words {
            quit: ["Sair do GitWand?", "Sair", "Cancelar"],
            update: [
                "Instalar a atualização e reiniciar?",
                "Instalar",
                "Mais tarde",
            ],
            running: "Ainda em andamento, e interrompidos se você sair: {}.",
            not_saved: "Não salvos, e perdidos se você sair: {}.",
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
            comma: ", ",
        },
        "zh-CN" => Words {
            quit: ["退出 GitWand？", "退出", "取消"],
            update: ["安装更新并重新启动？", "安装", "稍后"],
            running: "仍在运行，退出后将停止：{}。",
            not_saved: "尚未保存，退出后将丢失：{}。",
            agents: ["{} 个智能体", "{} 个智能体"],
            runs: ["{} 个后台运行", "{} 个后台运行"],
            shells: ["{} 个终端", "{} 个终端"],
            files: ["{} 个文件", "{} 个文件"],
            merge: "正在进行的合并",
            pr_text: "正在撰写的拉取请求",
            drafts: ["另外 {} 段文本", "另外 {} 段文本"],
            comma: "、",
        },
        _ => Words {
            quit: ["Quit GitWand?", "Quit", "Cancel"],
            update: ["Install the update and restart?", "Install", "Later"],
            running: "Still running, and stopped if you quit: {}.",
            not_saved: "Not saved, and lost if you quit: {}.",
            agents: ["{} agent", "{} agents"],
            runs: ["{} background run", "{} background runs"],
            shells: ["{} terminal", "{} terminals"],
            files: ["{} file", "{} files"],
            merge: "a merge in progress",
            pr_text: "a pull request being written",
            drafts: ["{} other text", "{} other texts"],
            comma: ", ",
        },
    };
    let line = |sentence: &str, items: Vec<Option<String>>| {
        let items: Vec<String> = items.into_iter().flatten().collect();
        (!items.is_empty()).then(|| sentence.replace("{}", &items.join(w.comma)))
    };
    let lines = [
        line(
            w.running,
            vec![
                counted(active.agents, w.agents),
                counted(active.runs, w.runs),
                counted(active.shells, w.shells),
            ],
        ),
        line(
            w.not_saved,
            vec![
                counted(unsaved.files as usize, w.files),
                unsaved.merge.then(|| w.merge.to_string()),
                unsaved.pr_text.then(|| w.pr_text.to_string()),
                counted(unsaved.drafts as usize, w.drafts),
            ],
        ),
    ];
    let body = lines.into_iter().flatten().collect::<Vec<_>>().join("\n");
    let [title, accept, decline] = match cause {
        Cause::Quit => w.quit,
        Cause::Update => w.update,
    };
    (!body.is_empty()).then(|| prompt(title, body, accept, decline))
}

type Exit = Arc<dyn Fn() + Send + Sync>;

/// The answer still to come. Dropped without one (no window, a dialog that
/// failed, a panic), it quits.
struct Answer {
    state: &'static Mutex<State>,
    exit: Exit,
    asked: Instant,
    given: bool,
}

impl Answer {
    fn give(self, yes: bool) {
        self.give_at(yes, Instant::now());
    }

    fn give_at(mut self, yes: bool, now: Instant) {
        self.given = true;
        if yes || now.saturating_duration_since(self.asked) < UNSEEN {
            return (self.exit)();
        }
        match self.state.lock() {
            Ok(mut s) => s.asked = None,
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
    /// The question is already on screen.
    Wait,
}

fn next_step(state: &Mutex<State>, now: Instant, active: &Active) -> Step {
    let Ok(mut s) = state.lock() else {
        return Step::Quit;
    };
    let Some(question) = quit_prompt(s.locale.as_deref(), Cause::Quit, active, &s.unsaved) else {
        return Step::Quit;
    };
    match s.asked {
        Some(at) if now.saturating_duration_since(at) < INSISTS_AFTER => Step::Wait,
        Some(_) => Step::Quit,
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
    now: Instant,
    active: impl FnOnce() -> Active,
    ask: impl FnOnce(&Prompt, Answer),
    exit: Exit,
) -> bool {
    let step = catch_unwind(AssertUnwindSafe(|| next_step(state, now, &active())));
    match step.unwrap_or(Step::Quit) {
        Step::Quit => true,
        Step::Wait => false,
        Step::Ask(question) => {
            let answer = Answer {
                state,
                exit,
                asked: now,
                given: false,
            };
            // A panic drops `answer`, which quits.
            let _ = catch_unwind(AssertUnwindSafe(|| ask(&question, answer)));
            false
        }
    }
}

/// On a thread of its own: the menu and the close button call from inside an
/// event of the main thread, which must end before the window is touched.
/// Whatever fails drops `answer`, which quits.
fn show(app: AppHandle, question: Prompt, answer: Answer) {
    let _ = std::thread::Builder::new().spawn(move || {
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        // The question hangs from the window, which may be hidden.
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        ask_native_then(&window, &question, move |yes| answer.give(yes));
    });
}

fn ask_to_quit(app: &AppHandle) -> bool {
    let to_exit = app.clone();
    may_quit(
        &STATE,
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

/// Ends `submenu`, one of the menu the page is building, with the Quit item.
/// Made here, and handled here, so that it works when the page does not.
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

/// Stops every process GitWand started, once per process whatever calls it.
/// Another caller waits until it is done.
pub(crate) fn cleanup() {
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
    use std::sync::atomic::{AtomicUsize, Ordering};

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
            (text(0, false, false, 1), "1 other text."),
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
                self.at(at_ms),
                || active(agents, 0, 0),
                ask,
                Arc::new(move || {
                    exits.fetch_add(1, Ordering::SeqCst);
                }),
            )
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
            a.give_at(false, case.at(500));
        }));
        assert_eq!(shown.unwrap().title, "Quitter GitWand\u{a0}?");
        forget_text(case.state);
        assert!(case.request(1000, 0, |_, _| unreachable!()));
        // The language outlives the page: its sessions do too.
        let mut shown = None;
        assert!(!case.request(2000, 1, |p, a| {
            shown = Some(p.clone());
            a.give_at(true, case.at(2500));
        }));
        assert_eq!(shown.unwrap().title, "Quitter GitWand\u{a0}?");
    }

    #[test]
    fn a_double_press_is_ignored_and_insisting_quits() {
        let case = Case::new();
        let answer = case.asked(0);
        assert!(!case.request(1, 1, |_, _| unreachable!()));
        assert!(!case.request(1999, 1, |_, _| unreachable!()));
        assert_eq!(case.exits(), 0);
        // Insisting quits at once, without a second question.
        assert!(case.request(2000, 1, |_, _| unreachable!()));
        answer.give_at(false, case.at(3000));
    }

    #[test]
    fn yes_quits_and_no_allows_a_new_question() {
        let case = Case::new();
        case.asked(0).give_at(false, case.at(900));
        assert_eq!(case.exits(), 0);
        // At once, not after the 2 seconds of a question on screen.
        let answer = case.asked(1000);
        answer.give_at(true, case.at(1800));
        assert_eq!(case.exits(), 1);
    }

    #[test]
    fn a_no_that_nobody_could_give_quits() {
        let case = Case::new();
        case.asked(0).give_at(false, case.at(20));
        assert_eq!(case.exits(), 1);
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
        answer.give_at(false, case.at(900));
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

    /// Every way out that GitWand sees ends in `RunEvent::Exit`.
    #[test]
    fn lib_rs_cleans_up_on_exit_and_forgets_the_text_of_a_replaced_page() {
        let lib = include_str!("../lib.rs");
        let (_, exit) = lib.split_once("tauri::RunEvent::Exit").expect("Exit");
        assert!(
            exit[..80].contains("quit_guard::cleanup()"),
            "{}",
            &exit[..80]
        );
        let (_, load) = lib.split_once("PageLoadEvent::Started {").unwrap();
        let (load, _) = load.split_once("PageLoadEvent::Finished").unwrap();
        let (_, main) = load.split_once("webview.label() == \"main\" {").unwrap();
        assert!(main.contains("quit_guard::page_replaced()"));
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

    /// The menu, the tray and the close button all ask, and nothing else does.
    #[test]
    fn three_ways_out_ask_and_no_other_event_does() {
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
        assert_eq!(here.matches("request_quit(").count(), 2);
    }
}
