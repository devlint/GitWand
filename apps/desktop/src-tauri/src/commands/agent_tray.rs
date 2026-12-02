//! Menu-bar / tray icon (macOS, Windows): the workspace's waiting and working
//! tasks, then Mark all as read, Show window, Settings…, Quit GitWand.
//!
//! The front owns the list and sends it here (`tray_set_tasks`); picking a task
//! emits `tray-select { taskPath, tabId }` back. Linux has no tray in this
//! slice: the command is a no-op there and no appindicator is linked.
#![cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(dead_code))]

use serde::Deserialize;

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

#[derive(Debug, PartialEq)]
pub(crate) enum MenuRow {
    Header(String),
    /// `index` into the task list the menu was built from.
    Task {
        index: usize,
        label: String,
    },
    Separator,
    Fixed {
        id: &'static str,
        label: String,
    },
}

/// Pure. The menu: section Waiting (blocked and your turn, in the given
/// order), section Working, then the fixed items. A section with no task has
/// no header; with no task at all, only the fixed items.
pub(crate) fn menu_rows(tasks: &[TrayTask], l: &TrayLabels) -> Vec<MenuRow> {
    let mut rows = Vec::new();
    let section = |rows: &mut Vec<MenuRow>, header: &str, waiting: bool| {
        let mut first = true;
        for (index, t) in tasks.iter().enumerate() {
            if (t.section != TraySection::Working) != waiting {
                continue;
            }
            if first {
                rows.push(MenuRow::Header(header.to_string()));
                first = false;
            }
            rows.push(MenuRow::Task {
                index,
                label: t.label.clone(),
            });
        }
    };
    section(&mut rows, &l.waiting, true);
    section(&mut rows, &l.working, false);
    if !rows.is_empty() {
        rows.push(MenuRow::Separator);
    }
    for (id, label) in [
        ("markAllRead", &l.mark_all_read),
        ("show", &l.show_window),
        ("settings", &l.settings),
    ] {
        rows.push(MenuRow::Fixed {
            id,
            label: label.clone(),
        });
    }
    rows.push(MenuRow::Separator);
    rows.push(MenuRow::Fixed {
        id: "quit",
        label: l.quit.clone(),
    });
    rows
}

/// Pure. The icon shows its dot while a task needs an answer.
pub(crate) fn any_blocked(tasks: &[TrayTask]) -> bool {
    tasks.iter().any(|t| t.section == TraySection::Blocked)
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
    use super::{any_blocked, menu_rows, MenuRow, TrayLabels, TrayTask};
    use serde::Serialize;
    use std::sync::{Mutex, MutexGuard};
    use tauri::image::Image;
    use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
    use tauri::tray::TrayIconBuilder;
    use tauri::{AppHandle, Emitter, Manager};

    const TRAY_ID: &str = "gitwand-agent-tray";

    /// The list the menu was last built from: `task:<index>` reads into it.
    static LAST: Mutex<Option<(Vec<TrayTask>, TrayLabels)>> = Mutex::new(None);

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

    /// macOS: a template image (black + alpha, tinted by the system), the
    /// @2x one since the status bar draws it at 18 pt.
    #[cfg(target_os = "macos")]
    fn icon(blocked: bool) -> tauri::Result<Image<'static>> {
        let bytes: &[u8] = if blocked {
            include_bytes!("../../icons/tray/tray-template-dot@2x.png")
        } else {
            include_bytes!("../../icons/tray/tray-template@2x.png")
        };
        Image::from_bytes(bytes)
    }

    /// Windows has no template images (a black glyph vanishes on a dark
    /// taskbar): the app icon, with a dot in its corner while a task is blocked.
    #[cfg(target_os = "windows")]
    fn icon_for(app: &AppHandle, blocked: bool) -> tauri::Result<Image<'static>> {
        let fallback = || Image::from_bytes(include_bytes!("../../icons/32x32.png"));
        let base = match app.default_window_icon() {
            Some(i) => Image::new_owned(i.rgba().to_vec(), i.width(), i.height()),
            None => fallback()?,
        };
        if !blocked {
            return Ok(base);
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
        Ok(Image::new_owned(rgba, w, h))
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

    fn on_menu_event(app: &AppHandle, event: MenuEvent) {
        let id = event.id().as_ref();
        if let Some(index) = id.strip_prefix("task:") {
            let picked = index
                .parse::<usize>()
                .ok()
                .and_then(|i| last().as_ref().and_then(|(tasks, _)| tasks.get(i).cloned()));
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
            return;
        }
        match id {
            "markAllRead" => {
                let _ = app.emit(
                    "tray-action",
                    ActionPayload {
                        action: "markAllRead",
                    },
                );
            }
            "show" => show_window(app),
            "settings" => {
                show_window(app);
                let _ = app.emit("tray-action", ActionPayload { action: "settings" });
            }
            "quit" => quit(app),
            _ => {}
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
                MenuRow::Task { index, label } => {
                    menu.append(&MenuItem::with_id(
                        app,
                        format!("task:{index}"),
                        label,
                        true,
                        None::<&str>,
                    )?)?;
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
        let image = icon(blocked).map_err(|e| e.to_string())?;
        #[cfg(target_os = "windows")]
        let image = icon_for(app, blocked).map_err(|e| e.to_string())?;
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
        existing: Option<tauri::tray::TrayIcon>,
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
                    .on_menu_event(on_menu_event)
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

    fn task(label: &str, section: TraySection) -> TrayTask {
        TrayTask {
            task_path: format!("/wt/{label}"),
            tab_id: 1,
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
                id: "markAllRead",
                label: "Mark all as read".into(),
            },
            MenuRow::Fixed {
                id: "show",
                label: "Show window".into(),
            },
            MenuRow::Fixed {
                id: "settings",
                label: "Settings…".into(),
            },
            MenuRow::Separator,
            MenuRow::Fixed {
                id: "quit",
                label: "Quit GitWand".into(),
            },
        ]
    }

    #[test]
    fn only_fixed_items_when_nothing_waits_or_works() {
        let rows = menu_rows(&[], &labels());
        assert_eq!(
            fixed_ids(&rows),
            vec!["markAllRead", "show", "settings", "quit"]
        );
        assert!(!rows
            .iter()
            .any(|r| matches!(r, MenuRow::Header(_) | MenuRow::Task { .. })));
        assert_eq!(rows, fixed_tail());
    }

    #[test]
    fn waiting_then_working_in_the_given_order() {
        let tasks = [
            task("a", TraySection::Blocked),
            task("b", TraySection::YourTurn),
            task("c", TraySection::Working),
        ];
        let mut expected = vec![
            MenuRow::Header("Waiting".into()),
            MenuRow::Task {
                index: 0,
                label: "a".into(),
            },
            MenuRow::Task {
                index: 1,
                label: "b".into(),
            },
            MenuRow::Header("Working".into()),
            MenuRow::Task {
                index: 2,
                label: "c".into(),
            },
            MenuRow::Separator,
        ];
        expected.extend(fixed_tail());
        assert_eq!(menu_rows(&tasks, &labels()), expected);
    }

    #[test]
    fn only_working_tasks_have_no_waiting_header() {
        let tasks = [task("c", TraySection::Working)];
        let rows = menu_rows(&tasks, &labels());
        assert_eq!(rows[0], MenuRow::Header("Working".into()));
        assert!(!rows.contains(&MenuRow::Header("Waiting".into())));
    }

    #[test]
    fn the_dot_follows_blocked_tasks() {
        assert!(any_blocked(&[
            task("a", TraySection::Working),
            task("b", TraySection::Blocked)
        ]));
        assert!(!any_blocked(&[
            task("a", TraySection::YourTurn),
            task("b", TraySection::Working)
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
