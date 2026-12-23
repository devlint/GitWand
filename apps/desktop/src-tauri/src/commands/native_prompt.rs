//! v4 — Questions asked in a native window, for what a script in the page must
//! not be able to grant by itself. The webview neither draws nor answers them:
//! it passes a locale code, never a text.

use std::sync::{Mutex, MutexGuard, TryLockError};

/// The most lines of paths in one question. A native alert does not scroll:
/// a longer list would push its first lines or its buttons off the screen.
pub(crate) const MAX_LINES: usize = 12;

/// Letters on one line of a native alert, at the least.
const LINE_WIDTH: usize = 50;

/// A native question.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Prompt {
    pub(crate) title: String,
    pub(crate) body: String,
    pub(crate) accept: String,
    pub(crate) decline: String,
}

pub(crate) type Ask<'a> = &'a dyn Fn(&Prompt) -> bool;

pub(crate) fn prompt(title: &str, body: String, accept: &str, decline: &str) -> Prompt {
    Prompt {
        title: title.to_string(),
        body,
        accept: accept.to_string(),
        decline: decline.to_string(),
    }
}

/// The lines `path` takes at most in a native alert, estimated: letters from
/// Hangul on (CJK, emoji) count double.
pub(crate) fn lines_of(path: &str) -> usize {
    let width: usize = path
        .chars()
        .map(|c| if c < '\u{1100}' { 1 } else { 2 })
        .sum();
    width.div_ceil(LINE_WIDTH)
}

/// Whether showing `path` could mislead: a control character or a line break
/// fakes a line of the list, a bidirectional mark reorders what is read, and
/// two names can differ by a character that shows nothing.
pub(crate) fn disguises(path: &str) -> bool {
    path.chars().any(|c| {
        c.is_control()
            || matches!(c,
                '\u{AD}' | '\u{34F}' | '\u{61C}' | '\u{115F}' | '\u{1160}' | '\u{180B}'..='\u{180F}'
                | '\u{200B}'..='\u{200F}' | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{2064}'
                | '\u{2066}'..='\u{206F}' | '\u{2800}' | '\u{3164}' | '\u{FEFF}' | '\u{FFA0}'
                | '\u{E0000}'..='\u{E007F}')
    })
}

/// `body` as the dialog must get it to show it as it is. On Linux, rfd 0.16
/// gives it to `gtk_message_dialog_format_secondary_text` as the format: a `%`
/// of a path or a command would be read as a conversion.
fn dialog_text(body: &str, is_a_format: bool) -> String {
    if is_a_format {
        body.replace('%', "%%")
    } else {
        body.to_string()
    }
}

/// Attached to the window the request came from: on Windows a dialog without a
/// parent can open behind the app.
fn dialog(
    window: &tauri::WebviewWindow,
    p: &Prompt,
) -> tauri_plugin_dialog::MessageDialogBuilder<tauri::Wry> {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    window
        .dialog()
        .message(dialog_text(&p.body, cfg!(target_os = "linux")))
        .parent(window)
        .title(&p.title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            p.accept.clone(),
            p.decline.clone(),
        ))
}

/// Blocks: call from a blocking thread.
pub(crate) fn ask_native(window: &tauri::WebviewWindow, p: &Prompt) -> bool {
    dialog(window, p).blocking_show()
}

/// Returns at once, so it can be called on the main thread. `answer` is called
/// from another one, or dropped if the question could not be asked.
pub(crate) fn ask_native_then(
    window: &tauri::WebviewWindow,
    p: &Prompt,
    answer: impl FnOnce(bool) + Send + 'static,
) {
    dialog(window, p).show(answer);
}

/// Held while a picker or a question is on screen, until its answer is
/// recorded: a script calling in a loop, or a page reloaded meanwhile, does
/// not stack windows, nor put one over another.
static WINDOW_ON_SCREEN: Mutex<()> = Mutex::new(());

pub(crate) fn one_window() -> Result<MutexGuard<'static, ()>, String> {
    match WINDOW_ON_SCREEN.try_lock() {
        Ok(guard) => Ok(guard),
        Err(TryLockError::Poisoned(e)) => Ok(e.into_inner()),
        Err(TryLockError::WouldBlock) => {
            Err("another GitWand window is already on screen".to_string())
        }
    }
}

pub(crate) async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_percent_sign_is_shown_and_never_read_as_a_format() {
        assert_eq!(dialog_text("/a/100%n/%s", true), "/a/100%%n/%%s");
        assert_eq!(dialog_text("/a/100%n/%s", false), "/a/100%n/%s");
    }
}
