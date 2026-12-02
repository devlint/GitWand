//! Menu-bar / tray icon (macOS, Windows): the workspace's waiting and working
//! tasks, then Mark all as read, Show window, Settings…, Quit GitWand.
//!
//! The front owns the list and sends it here (`tray_set_tasks`); picking a task
//! emits `tray-select { taskPath, tabId }` back. Linux has no tray in this
//! slice: the command is a no-op there and no appindicator is linked.
#![cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(dead_code))]

use serde::Deserialize;
use std::sync::atomic::{AtomicBool, Ordering};

#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrayTask {
    pub task_path: String,
    pub tab_id: u64,
    pub label: String,
    pub section: TraySection,
}

#[derive(Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum TraySection {
    Blocked,
    YourTurn,
    Working,
}

#[derive(Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrayLabels {
    pub waiting: String,
    pub working: String,
    pub mark_all_read: String,
    pub show_window: String,
    pub settings: String,
    pub quit: String,
}

/// Menu item ids. Menu events are app-wide in Tauri: the `tray:` prefix keeps
/// these apart from the app menu's.
pub(crate) const ID_MARK_ALL_READ: &str = "tray:markAllRead";
pub(crate) const ID_SHOW: &str = "tray:show";
pub(crate) const ID_SETTINGS: &str = "tray:settings";
pub(crate) const ID_QUIT: &str = "tray:quit";
const TASK_PREFIX: &str = "tray:task:";

#[derive(Debug, PartialEq)]
pub(crate) enum MenuRow {
    Header(String),
    /// A task, named by the tab that put it there (tab ids are unique and
    /// stable: a click on a menu built from an older list still names the
    /// right task, or none).
    Task {
        id: String,
        label: String,
    },
    Separator,
    Fixed {
        id: &'static str,
        label: String,
    },
}

/// What a tray menu click asks for.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TrayAction {
    Task(u64),
    MarkAllRead,
    Show,
    Settings,
    Quit,
}

pub(crate) fn task_item_id(tab_id: u64) -> String {
    format!("{TASK_PREFIX}{tab_id}")
}

/// Pure. The action of a menu item id; `None` for any id that is not the
/// tray's (an app-menu item).
pub(crate) fn route(id: &str) -> Option<TrayAction> {
    if let Some(tab) = id.strip_prefix(TASK_PREFIX) {
        return tab.parse().ok().map(TrayAction::Task);
    }
    match id {
        ID_MARK_ALL_READ => Some(TrayAction::MarkAllRead),
        ID_SHOW => Some(TrayAction::Show),
        ID_SETTINGS => Some(TrayAction::Settings),
        ID_QUIT => Some(TrayAction::Quit),
        _ => None,
    }
}

/// Pure. Menu text: a single `&` is a mnemonic marker on Windows (and is
/// stripped on macOS), so a literal one is doubled.
pub(crate) fn menu_text(s: &str) -> String {
    s.replace('&', "&&")
}

/// Pure. The menu: section Waiting (blocked and your turn, in the given
/// order), section Working, then the fixed items. A section with no task has
/// no header; with no task at all, only the fixed items.
pub(crate) fn menu_rows(tasks: &[TrayTask], l: &TrayLabels) -> Vec<MenuRow> {
    let mut rows = Vec::new();
    let section = |rows: &mut Vec<MenuRow>, header: &str, waiting: bool| {
        let mut first = true;
        for t in tasks {
            if (t.section != TraySection::Working) != waiting {
                continue;
            }
            if first {
                rows.push(MenuRow::Header(menu_text(header)));
                first = false;
            }
            rows.push(MenuRow::Task {
                id: task_item_id(t.tab_id),
                label: menu_text(&t.label),
            });
        }
    };
    section(&mut rows, &l.waiting, true);
    section(&mut rows, &l.working, false);
    if !rows.is_empty() {
        rows.push(MenuRow::Separator);
    }
    for (id, label) in [
        (ID_MARK_ALL_READ, &l.mark_all_read),
        (ID_SHOW, &l.show_window),
        (ID_SETTINGS, &l.settings),
    ] {
        rows.push(MenuRow::Fixed {
            id,
            label: menu_text(label),
        });
    }
    rows.push(MenuRow::Separator);
    rows.push(MenuRow::Fixed {
        id: ID_QUIT,
        label: menu_text(&l.quit),
    });
    rows
}

/// Pure. The icon shows its dot while a task needs an answer.
pub(crate) fn any_blocked(tasks: &[TrayTask]) -> bool {
    tasks.iter().any(|t| t.section == TraySection::Blocked)
}

/// True the first time only: the tray's menu handler is app-wide and
/// `remove_tray_by_id` never drops it, so it is registered once per process.
pub(crate) fn claim_once(flag: &AtomicBool) -> bool {
    !flag.swap(true, Ordering::SeqCst)
}

/// Rebuilds the tray menu from the front's list (creating the tray on the
/// first call). Nothing is rebuilt when the list and labels did not change.
#[tauri::command]
pub(crate) fn tray_set_tasks(
    app: tauri::AppHandle,
    tasks: Vec<TrayTask>,
    labels: TrayLabels,
) -> Result<(), String> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        native::set(&app, tasks, labels)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = (app, tasks, labels);
        Ok(())
    }
}

/// Drops the tray (a reload: the new page sends its list again, or, in the
/// classic interface, never creates one).
pub(crate) fn remove(app: &tauri::AppHandle) {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    native::remove(app);
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = app;
}

#[cfg(any(target_os = "macos", target_os = "windows"))]
mod native {
    use super::{
        any_blocked, claim_once, menu_rows, route, MenuRow, TrayAction, TrayLabels, TrayTask,
    };
    use serde::Serialize;
    use std::sync::atomic::AtomicBool;
    use std::sync::{Mutex, MutexGuard};
    use tauri::image::Image;
    use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tauri::tray::{TrayIcon, TrayIconBuilder};
    use tauri::{AppHandle, Emitter, Manager};

    const TRAY_ID: &str = "gitwand-agent-tray";

    /// The list the menu was last built from: a task click looks its tab up here.
    static LAST: Mutex<Option<(Vec<TrayTask>, TrayLabels)>> = Mutex::new(None);
    static HANDLER: AtomicBool = AtomicBool::new(false);

    fn last() -> MutexGuard<'static, Option<(Vec<TrayTask>, TrayLabels)>> {
        LAST.lock().unwrap_or_else(|e| e.into_inner())
    }

    #[derive(Serialize, Clone)]
    #[serde(rename_all = "camelCase")]
    struct SelectPayload {
        task_path: String,
        tab_id: u64,
    }

    #[derive(Serialize, Clone)]
    struct ActionPayload {
        action: &'static str,
    }

    /// macOS: a template image (black + alpha, tinted by the system). A tray
    /// image is one bitmap, drawn at 18 pt: the @2x one stays sharp on Retina.
    /// Decoded at compile time (`include_image!`): no PNG decoder is linked.
    #[cfg(target_os = "macos")]
    fn icon(blocked: bool) -> Image<'static> {
        if blocked {
            tauri::include_image!("icons/tray/tray-template-dot@2x.png")
        } else {
            tauri::include_image!("icons/tray/tray-template@2x.png")
        }
    }

    /// Windows has no template images (a black glyph vanishes on a dark
    /// taskbar): the app icon, with a dot in its corner while a task is blocked.
    #[cfg(target_os = "windows")]
    fn icon_for(app: &AppHandle, blocked: bool) -> Image<'static> {
        let base = match app.default_window_icon() {
            Some(i) => Image::new_owned(i.rgba().to_vec(), i.width(), i.height()),
            None => tauri::include_image!("icons/32x32.png"),
        };
        if !blocked {
            return base;
        }
        let (w, h) = (base.width(), base.height());
        let mut rgba = base.rgba().to_vec();
        let r = (w.min(h) as f32) * 0.22;
        let (cx, cy) = (w as f32 - r - 1.0, r + 1.0);
        for y in 0..h {
            for x in 0..w {
                let (dx, dy) = (x as f32 + 0.5 - cx, y as f32 + 0.5 - cy);
                if dx * dx + dy * dy <= r * r {
                    let i = ((y * w + x) * 4) as usize;
                    rgba[i..i + 4].copy_from_slice(&[0xE5, 0x48, 0x4D, 0xFF]);
                }
            }
        }
        Image::new_owned(rgba, w, h)
    }

    fn show_window(app: &AppHandle) {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.show();
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }

    /// Quit GitWand: as Cmd+Q does today, no confirmation, with the cleanup
    /// of the window's `Destroyed` handler (lib.rs) before the exit.
    fn quit(app: &AppHandle) {
        crate::commands::terminal::terminal_close_all();
        for label in app.webview_windows().keys() {
            crate::commands::watcher::stop_all_for_webview(label);
        }
        app.exit(0);
    }

    /// App-wide: receives every menu event, acts on the tray's only.
    fn on_menu_event(app: &AppHandle, event: MenuEvent) {
        let Some(action) = route(event.id().as_ref()) else {
            return;
        };
        match action {
            TrayAction::Task(tab_id) => {
                let picked = last()
                    .as_ref()
                    .and_then(|(tasks, _)| tasks.iter().find(|t| t.tab_id == tab_id).cloned());
                // A tab no longer listed (the menu was older than the list): nothing.
                if let Some(t) = picked {
                    show_window(app);
                    let _ = app.emit(
                        "tray-select",
                        SelectPayload {
                            task_path: t.task_path,
                            tab_id: t.tab_id,
                        },
                    );
                }
            }
            TrayAction::MarkAllRead => {
                let _ = app.emit(
                    "tray-action",
                    ActionPayload {
                        action: "markAllRead",
                    },
                );
            }
            TrayAction::Show => show_window(app),
            TrayAction::Settings => {
                show_window(app);
                let _ = app.emit("tray-action", ActionPayload { action: "settings" });
            }
            TrayAction::Quit => quit(app),
        }
    }

    fn build_menu(
        app: &AppHandle,
        tasks: &[TrayTask],
        labels: &TrayLabels,
    ) -> tauri::Result<Menu<tauri::Wry>> {
        let menu = Menu::new(app)?;
        for row in menu_rows(tasks, labels) {
            match row {
                MenuRow::Header(text) => {
                    menu.append(&MenuItem::new(app, text, false, None::<&str>)?)?;
                }
                MenuRow::Task { id, label } => {
                    menu.append(&MenuItem::with_id(app, id, label, true, None::<&str>)?)?;
                }
                MenuRow::Separator => menu.append(&PredefinedMenuItem::separator(app)?)?,
                MenuRow::Fixed { id, label } => {
                    menu.append(&MenuItem::with_id(app, id, label, true, None::<&str>)?)?;
                }
            }
        }
        Ok(menu)
    }

    pub(super) fn set(
        app: &AppHandle,
        tasks: Vec<TrayTask>,
        labels: TrayLabels,
    ) -> Result<(), String> {
        if claim_once(&HANDLER) {
            app.on_menu_event(on_menu_event);
        }
        // The lock is never held across a menu or tray call: those may wait
        // for the main thread, where a menu click takes the lock too.
        let existing = app.tray_by_id(TRAY_ID);
        let unchanged = {
            let last = last();
            last.as_ref()
                .is_some_and(|(t, l)| *t == tasks && *l == labels)
        };
        if existing.is_some() && unchanged {
            return Ok(());
        }
        let blocked = any_blocked(&tasks);
        let menu = build_menu(app, &tasks, &labels).map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        let image = icon(blocked);
        #[cfg(target_os = "windows")]
        let image = icon_for(app, blocked);
        // Stored before the menu goes up, so its first click reads this list;
        // cleared again if it does not, so the next call rebuilds.
        *last() = Some((tasks, labels));
        let shown = apply(app, existing, menu, image);
        if shown.is_err() {
            *last() = None;
        }
        shown
    }

    fn apply(
        app: &AppHandle,
        existing: Option<TrayIcon>,
        menu: Menu<tauri::Wry>,
        image: Image<'static>,
    ) -> Result<(), String> {
        match existing {
            Some(tray) => {
                tray.set_menu(Some(menu)).map_err(|e| e.to_string())?;
                tray.set_icon_with_as_template(Some(image), cfg!(target_os = "macos"))
                    .map_err(|e| e.to_string())?;
            }
            None => {
                TrayIconBuilder::with_id(TRAY_ID)
                    .icon(image)
                    .icon_as_template(cfg!(target_os = "macos"))
                    .tooltip("GitWand")
                    .menu(&menu)
                    .show_menu_on_left_click(true)
                    .build(app)
                    .map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    }

    pub(super) fn remove(app: &AppHandle) {
        app.remove_tray_by_id(TRAY_ID);
        *last() = None;
    }

    #[cfg(test)]
    mod tests {
        #[cfg(target_os = "macos")]
        #[test]
        fn the_template_images_are_36_px_black_and_alpha() {
            for blocked in [false, true] {
                let img = super::icon(blocked);
                assert_eq!((img.width(), img.height()), (36, 36));
                let rgba = img.rgba();
                assert_eq!(rgba.len(), 36 * 36 * 4);
                assert!(rgba.chunks(4).all(|p| p[0] == 0 && p[1] == 0 && p[2] == 0));
                assert!(rgba.chunks(4).any(|p| p[3] == 255));
            }
            assert_ne!(super::icon(false).rgba(), super::icon(true).rgba());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels() -> TrayLabels {
        TrayLabels {
            waiting: "Waiting".into(),
            working: "Working".into(),
            mark_all_read: "Mark all as read".into(),
            show_window: "Show window".into(),
            settings: "Settings…".into(),
            quit: "Quit GitWand".into(),
        }
    }

    fn task(label: &str, tab_id: u64, section: TraySection) -> TrayTask {
        TrayTask {
            task_path: format!("/wt/{label}"),
            tab_id,
            label: label.into(),
            section,
        }
    }

    fn fixed_ids(rows: &[MenuRow]) -> Vec<&'static str> {
        rows.iter()
            .filter_map(|r| match r {
                MenuRow::Fixed { id, .. } => Some(*id),
                _ => None,
            })
            .collect()
    }

    fn fixed_tail() -> Vec<MenuRow> {
        vec![
            MenuRow::Fixed {
                id: "tray:markAllRead",
                label: "Mark all as read".into(),
            },
            MenuRow::Fixed {
                id: "tray:show",
                label: "Show window".into(),
            },
            MenuRow::Fixed {
                id: "tray:settings",
                label: "Settings…".into(),
            },
            MenuRow::Separator,
            MenuRow::Fixed {
                id: "tray:quit",
                label: "Quit GitWand".into(),
            },
        ]
    }

    #[test]
    fn only_fixed_items_when_nothing_waits_or_works() {
        let rows = menu_rows(&[], &labels());
        assert_eq!(
            fixed_ids(&rows),
            vec![
                "tray:markAllRead",
                "tray:show",
                "tray:settings",
                "tray:quit"
            ]
        );
        assert!(!rows
            .iter()
            .any(|r| matches!(r, MenuRow::Header(_) | MenuRow::Task { .. })));
        assert_eq!(rows, fixed_tail());
    }

    #[test]
    fn waiting_then_working_in_the_given_order() {
        let tasks = [
            task("a", 7, TraySection::Blocked),
            task("b", 3, TraySection::YourTurn),
            task("c", 12, TraySection::Working),
        ];
        let mut expected = vec![
            MenuRow::Header("Waiting".into()),
            MenuRow::Task {
                id: "tray:task:7".into(),
                label: "a".into(),
            },
            MenuRow::Task {
                id: "tray:task:3".into(),
                label: "b".into(),
            },
            MenuRow::Header("Working".into()),
            MenuRow::Task {
                id: "tray:task:12".into(),
                label: "c".into(),
            },
            MenuRow::Separator,
        ];
        expected.extend(fixed_tail());
        assert_eq!(menu_rows(&tasks, &labels()), expected);
    }

    #[test]
    fn only_working_tasks_have_no_waiting_header() {
        let tasks = [task("c", 1, TraySection::Working)];
        let rows = menu_rows(&tasks, &labels());
        assert_eq!(rows[0], MenuRow::Header("Working".into()));
        assert!(!rows.contains(&MenuRow::Header("Waiting".into())));
    }

    #[test]
    fn an_ampersand_is_shown_literally() {
        assert_eq!(menu_text("R&D · A && B"), "R&&D · A &&&& B");
        let mut l = labels();
        l.quit = "Quit R&D".into();
        l.waiting = "Q&A".into();
        let rows = menu_rows(&[task("fix&go", 1, TraySection::Blocked)], &l);
        assert_eq!(rows[0], MenuRow::Header("Q&&A".into()));
        assert_eq!(
            rows[1],
            MenuRow::Task {
                id: "tray:task:1".into(),
                label: "fix&&go".into()
            }
        );
        assert_eq!(
            rows.last(),
            Some(&MenuRow::Fixed {
                id: "tray:quit",
                label: "Quit R&&D".into()
            })
        );
    }

    #[test]
    fn ids_route_back_to_their_action_and_others_are_ignored() {
        assert_eq!(route(&task_item_id(42)), Some(TrayAction::Task(42)));
        assert_eq!(route(ID_MARK_ALL_READ), Some(TrayAction::MarkAllRead));
        assert_eq!(route(ID_SHOW), Some(TrayAction::Show));
        assert_eq!(route(ID_SETTINGS), Some(TrayAction::Settings));
        assert_eq!(route(ID_QUIT), Some(TrayAction::Quit));
        for other in [
            "quit",
            "settings",
            "task:3",
            "tray:task:",
            "tray:task:x",
            "app-settings",
            "",
        ] {
            assert_eq!(route(other), None, "{other}");
        }
        // Every row id the menu builds routes somewhere.
        let rows = menu_rows(&[task("a", 9, TraySection::Working)], &labels());
        for r in &rows {
            match r {
                MenuRow::Task { id, .. } => assert_eq!(route(id), Some(TrayAction::Task(9))),
                MenuRow::Fixed { id, .. } => assert!(route(id).is_some()),
                _ => {}
            }
        }
    }

    #[test]
    fn the_menu_handler_is_claimed_once() {
        let flag = AtomicBool::new(false);
        assert!(claim_once(&flag));
        assert!(!claim_once(&flag));
        assert!(!claim_once(&flag));
    }

    #[test]
    fn the_dot_follows_blocked_tasks() {
        assert!(any_blocked(&[
            task("a", 1, TraySection::Working),
            task("b", 2, TraySection::Blocked)
        ]));
        assert!(!any_blocked(&[
            task("a", 1, TraySection::YourTurn),
            task("b", 2, TraySection::Working)
        ]));
        assert!(!any_blocked(&[]));
    }

    #[test]
    fn the_payload_reads_camel_case() {
        let t: TrayTask = serde_json::from_str(
            r#"{"taskPath":"/wt/a","tabId":4,"label":"a · GitWand · Claude Code","section":"yourTurn"}"#,
        )
        .unwrap();
        assert_eq!(t.section, TraySection::YourTurn);
        assert_eq!(t.tab_id, 4);
        let l: TrayLabels = serde_json::from_str(
            r#"{"waiting":"W","working":"K","markAllRead":"M","showWindow":"S","settings":"T","quit":"Q"}"#,
        )
        .unwrap();
        assert_eq!(l.mark_all_read, "M");
        assert_eq!(l.show_window, "S");
    }
}
