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
///
/// Unicode's `Default_Ignorable_Code_Point` and `Format` (17.0), with the line
/// separators and the blank braille pattern.
pub(crate) fn disguises(path: &str) -> bool {
    path.chars().any(|c| {
        c.is_control()
            || matches!(c,
                '\u{AD}' | '\u{34F}' | '\u{600}'..='\u{605}' | '\u{61C}' | '\u{6DD}' | '\u{70F}'
                | '\u{890}'..='\u{891}' | '\u{8E2}' | '\u{115F}'..='\u{1160}'
                | '\u{17B4}'..='\u{17B5}' | '\u{180B}'..='\u{180F}' | '\u{200B}'..='\u{200F}'
                | '\u{2028}'..='\u{202E}' | '\u{2060}'..='\u{206F}' | '\u{2800}' | '\u{3164}'
                | '\u{FE00}'..='\u{FE0F}' | '\u{FEFF}' | '\u{FFA0}' | '\u{FFF0}'..='\u{FFFB}'
                | '\u{110BD}' | '\u{110CD}' | '\u{13430}'..='\u{1343F}'
                | '\u{1BCA0}'..='\u{1BCA3}' | '\u{1D173}'..='\u{1D17A}'
                | '\u{E0000}'..='\u{E0FFF}')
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

/// Asks what a script in the page can make GitWand ask: only a click on
/// `accept` is a yes. Enter declines, as the user may be typing when the
/// question comes; Escape, the close button and a dialog that could not be
/// shown never accept. Attached to the window the request came from. Blocks:
/// call from a blocking thread, never from the main one.
///
/// Not through `tauri-plugin-dialog` 2.7: it makes the first of two buttons
/// the default one, and gives Escape and a failure as the second.
pub(crate) fn ask_native(window: &tauri::WebviewWindow, p: &Prompt) -> bool {
    accepted(clicked(window, p).as_deref(), p)
}

/// `label`: of the button that was clicked, if one was.
fn accepted(label: Option<&str>, p: &Prompt) -> bool {
    label == Some(&p.accept) && p.accept != p.decline
}

/// `decline` is the first button and the one with the focus: Return is its
/// shortcut, and Space, which presses the button that has the focus, cannot
/// reach `accept`. `NSAlert` alone would give the focus to the second.
#[cfg(target_os = "macos")]
fn clicked(window: &tauri::WebviewWindow, p: &Prompt) -> Option<String> {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSAlert, NSAlertSecondButtonReturn, NSAlertStyle, NSWindow};
    use objc2_foundation::NSString;

    let (answer, answered) = std::sync::mpsc::channel();
    let (parent, p) = (window.clone(), p.clone());
    window
        .run_on_main_thread(move || {
            let (Some(main), Ok(parent)) = (MainThreadMarker::new(), parent.ns_window()) else {
                return;
            };
            // SAFETY: Tauri gives the `NSWindow` of a window it holds, and
            // this is the main thread, which alone could close it.
            let Some(parent) = (unsafe { parent.cast::<NSWindow>().as_ref() }) else {
                return;
            };
            let alert = NSAlert::new(main);
            alert.setAlertStyle(NSAlertStyle::Warning);
            alert.setMessageText(&NSString::from_str(&p.title));
            alert.setInformativeText(&NSString::from_str(&p.body));
            let decline = alert.addButtonWithTitle(&NSString::from_str(&p.decline));
            let accept = alert.addButtonWithTitle(&NSString::from_str(&p.accept));
            // Said, not left to the titles: AppKit gives "Cancel" Escape
            // instead of Return.
            decline.setKeyEquivalent(&NSString::from_str("\r"));
            accept.setKeyEquivalent(&NSString::from_str(""));
            alert.layout();
            alert.window().setInitialFirstResponder(Some(&decline));
            let shown = alert.clone();
            let done = block2::RcBlock::new(move |response| {
                // Kept until it is answered.
                let _ = &shown;
                let label = (response == NSAlertSecondButtonReturn).then(|| p.accept.clone());
                let _ = answer.send(label);
            });
            alert.beginSheetModalForWindow_completionHandler(parent, Some(&done));
            alert.window().makeFirstResponder(Some(&decline));
        })
        .ok()?;
    // Never sent when the question could not be asked.
    answered.recv().ok().flatten()
}

/// `decline` is the first button: the default one of a Windows task dialog,
/// and the one GTK gives the focus to. Escape, the close button and a failure
/// come back as `Cancel`, which is no button here. Not `AsyncMessageDialog`:
/// on GTK it gives the second button as `Cancel` too.
#[cfg(not(target_os = "macos"))]
fn clicked(window: &tauri::WebviewWindow, p: &Prompt) -> Option<String> {
    use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
    let result = MessageDialog::new()
        .set_parent(window)
        .set_title(&p.title)
        .set_description(dialog_text(&p.body, cfg!(target_os = "linux")))
        .set_level(MessageLevel::Warning)
        .set_buttons(MessageButtons::OkCancelCustom(
            p.decline.clone(),
            p.accept.clone(),
        ))
        .show();
    match result {
        MessageDialogResult::Custom(label) => Some(label),
        _ => None,
    }
}

/// For a question no page can start: Enter accepts. Returns at once, so it can
/// be called on the main thread. `answer` is called from another one, or
/// dropped if the question could not be asked. Attached to the window: on
/// Windows a dialog without a parent can open behind the app.
pub(crate) fn ask_native_then(
    window: &tauri::WebviewWindow,
    p: &Prompt,
    answer: impl FnOnce(bool) + Send + 'static,
) {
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
        .show(answer);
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

    #[test]
    fn only_the_accepting_button_is_a_yes() {
        let p = prompt("t", "b".into(), "Add", "Cancel");
        assert!(accepted(Some("Add"), &p));
        // Closed or not shown; declined; what no button says.
        for other in [None, Some("Cancel"), Some(""), Some("Ok"), Some("add")] {
            assert!(!accepted(other, &p), "{other:?}");
        }
        assert!(!accepted(Some("X"), &prompt("t", "b".into(), "X", "X")));
    }
}
