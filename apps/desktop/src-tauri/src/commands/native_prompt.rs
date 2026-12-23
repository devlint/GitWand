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

/// Whether showing `text` could mislead: a control character or a line break
/// fakes a line of the list, a bidirectional mark reorders what is read, two
/// texts can differ by a character that shows nothing, and stacked marks draw
/// over the other lines.
pub(crate) fn disguises(text: &str) -> bool {
    text.chars().any(hides) || stacks_marks(text)
}

/// `disguises`, for a folder the user has: its name may hold an emoji written
/// with U+FE0F (`⚙️ config`), only after a sign that this selector changes.
pub(crate) fn disguises_folder(path: &str) -> bool {
    let mut before = None;
    let hidden = path.chars().any(|c| {
        let after = before.replace(c);
        hides(c) && !(c == '\u{FE0F}' && after.is_some_and(has_an_emoji_form))
    });
    hidden || stacks_marks(path)
}

/// Unicode's `Default_Ignorable_Code_Point` and `Format` (17.0), with the line
/// separators and the blank braille pattern.
fn hides(c: char) -> bool {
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
}

/// The blocks of symbols that hold the signs with an emoji form; not the
/// digits nor the letters.
fn has_an_emoji_form(c: char) -> bool {
    matches!(c, '\u{A9}' | '\u{AE}' | '\u{203C}' | '\u{2049}' | '\u{2100}'..='\u{27BF}'
        | '\u{2900}'..='\u{297F}' | '\u{2B00}'..='\u{2BFF}' | '\u{3030}' | '\u{303D}'
        | '\u{3297}' | '\u{3299}' | '\u{1F000}'..='\u{1FAFF}')
}

/// Marks drawn on the letter before them: more than 3 in a row, which no
/// language writes, or one that encloses it.
fn stacks_marks(text: &str) -> bool {
    let mut row = 0;
    text.chars().any(|c| {
        let mark = matches!(c, '\u{300}'..='\u{36F}' | '\u{483}'..='\u{489}'
            | '\u{1AB0}'..='\u{1AFF}' | '\u{1DC0}'..='\u{1DFF}' | '\u{20D0}'..='\u{20FF}'
            | '\u{FE20}'..='\u{FE2F}');
        let encloses = matches!(c, '\u{488}'..='\u{489}' | '\u{1ABE}' | '\u{20DD}'..='\u{20E0}'
            | '\u{20E2}'..='\u{20E4}' | '\u{A670}'..='\u{A672}');
        row = if mark { row + 1 } else { 0 };
        encloses || row > 3
    })
}

/// What became of a question.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Reply {
    Accepted,
    /// A button, a key or the close button of the dialog.
    Declined,
    /// Nobody saw it, for certain.
    NotShown,
    /// Not accepted, and the system does not say more: closed, or not shown.
    Unclear,
}

/// Asks what a script in the page can make GitWand ask: only a click on
/// `accept` is a yes. See `reply`.
pub(crate) fn ask_native(window: &tauri::WebviewWindow, p: &Prompt) -> bool {
    reply(window, p) == Reply::Accepted
}

/// Asks, attached to `window`, and waits for the answer: call from a thread
/// that may block, never from the main one. That one stays free: it draws the
/// dialog and goes on with its events, so GitWand can still quit meanwhile.
///
/// Enter declines, as the user may be typing when the question comes; so does
/// Escape. Not through `tauri-plugin-dialog` 2.7: it makes the first of two
/// buttons the default one, and gives Escape and a failure as the second.
#[cfg(not(windows))]
pub(crate) fn reply(window: &tauri::WebviewWindow, p: &Prompt) -> Reply {
    let (answer, answered) = std::sync::mpsc::channel();
    let (parent, p) = (window.clone(), p.clone());
    // `answer` goes with the dialog: dropped without a word if there is none.
    match window.run_on_main_thread(move || show(&parent, &p, answer)) {
        Ok(()) => answered.recv().unwrap_or(Reply::NotShown),
        Err(_) => Reply::NotShown,
    }
}

/// `decline` is the first button and the one with the focus: Return is its
/// shortcut, and Space, which presses the button that has the focus, cannot
/// reach `accept`. `NSAlert` alone would give the focus to the second.
#[cfg(target_os = "macos")]
fn show(window: &tauri::WebviewWindow, p: &Prompt, answer: std::sync::mpsc::Sender<Reply>) {
    use objc2::MainThreadMarker;
    use objc2_app_kit::{NSAlertFirstButtonReturn, NSAlertSecondButtonReturn, NSWindow};

    let (Some(main), Ok(parent)) = (MainThreadMarker::new(), window.ns_window()) else {
        return;
    };
    // SAFETY: Tauri gives the `NSWindow` of a window it holds, and this is the
    // main thread, which alone could close it.
    let Some(parent) = (unsafe { parent.cast::<NSWindow>().as_ref() }) else {
        return;
    };
    let (alert, decline) = alert(main, p);
    let shown = alert.clone();
    let done = block2::RcBlock::new(move |response| {
        // Kept until it is answered.
        let _ = &shown;
        let _ = answer.send(if response == NSAlertSecondButtonReturn {
            Reply::Accepted
        } else if response == NSAlertFirstButtonReturn {
            Reply::Declined
        } else {
            // Ended by something else than its buttons.
            Reply::Unclear
        });
    });
    alert.beginSheetModalForWindow_completionHandler(parent, Some(&done));
    alert.window().makeFirstResponder(Some(&decline));
}

/// The alert, and its declining button.
#[cfg(target_os = "macos")]
fn alert(
    main: objc2::MainThreadMarker,
    p: &Prompt,
) -> (
    objc2::rc::Retained<objc2_app_kit::NSAlert>,
    objc2::rc::Retained<objc2_app_kit::NSButton>,
) {
    use objc2_app_kit::{NSAccessibility, NSAlert, NSAlertStyle, NSButton};
    use objc2_foundation::NSString;

    let alert = NSAlert::new(main);
    alert.setAlertStyle(NSAlertStyle::Warning);
    alert.setMessageText(&NSString::from_str(&p.title));
    alert.setInformativeText(&NSString::from_str(&p.body));
    let decline = alert.addButtonWithTitle(&NSString::from_str(&p.decline));
    let accept = alert.addButtonWithTitle(&NSString::from_str(&p.accept));
    // Said, not left to the titles: AppKit gives "Cancel" Escape instead of
    // Return.
    decline.setKeyEquivalent(&NSString::from_str("\r"));
    accept.setKeyEquivalent(&NSString::from_str(""));
    // A button has one shortcut. Escape belongs to another, which shows
    // nothing and can only press the declining one.
    let escape = NSButton::new(main);
    escape.setTitle(&NSString::from_str(""));
    escape.setBordered(false);
    escape.setTransparent(true);
    escape.setRefusesFirstResponder(true);
    escape.setAccessibilityElement(false);
    escape.setKeyEquivalent(&NSString::from_str("\u{1b}"));
    // SAFETY: the target is a button, which has this action. `escape` holds it
    // weakly, and is in the same window.
    unsafe {
        escape.setTarget(Some(&decline));
        escape.setAction(Some(objc2::sel!(performClick:)));
    }
    alert.setAccessoryView(Some(&escape));
    alert.layout();
    alert.window().setInitialFirstResponder(Some(&decline));
    (alert, decline)
}

/// GTK's own dialog, shown without `gtk_dialog_run`: that one, which rfd's
/// blocking form uses, would run a loop inside tao's, and GitWand would handle
/// no event, not even its exit, until the answer.
///
/// `decline` is the default button and has the focus. Escape and the close
/// button give `DeleteEvent`. The text is given as a text, never as a format:
/// a `%` is shown as it is.
#[cfg(target_os = "linux")]
fn show(window: &tauri::WebviewWindow, p: &Prompt, answer: std::sync::mpsc::Sender<Reply>) {
    use gtk::prelude::*;
    use gtk::{ButtonsType, DialogFlags, MessageDialog, MessageType, ResponseType};

    let Ok(parent) = window.gtk_window() else {
        return;
    };
    let dialog = MessageDialog::new(
        Some(&parent),
        DialogFlags::MODAL | DialogFlags::DESTROY_WITH_PARENT,
        MessageType::Warning,
        ButtonsType::None,
        &p.title,
    );
    dialog.set_title(&p.title);
    dialog.set_secondary_text(Some(&p.body));
    let decline = dialog.add_button(&p.decline, ResponseType::Cancel);
    dialog.add_button(&p.accept, ResponseType::Accept);
    dialog.set_default_response(ResponseType::Cancel);
    dialog.connect_response(move |dialog, response| {
        let _ = answer.send(match response {
            ResponseType::Accept => Reply::Accepted,
            ResponseType::Cancel | ResponseType::DeleteEvent => Reply::Declined,
            _ => Reply::Unclear,
        });
        // SAFETY: nothing uses the dialog after its answer.
        unsafe { dialog.destroy() };
    });
    dialog.show_all();
    decline.grab_focus();
}

/// Windows shows it on the calling thread, with a loop of its own. `decline`
/// is the first button: the default one of a task dialog. Escape, the close
/// button and a failure all come back as `Cancel`, which is no button here.
#[cfg(windows)]
pub(crate) fn reply(window: &tauri::WebviewWindow, p: &Prompt) -> Reply {
    use rfd::{MessageButtons, MessageDialog, MessageDialogResult, MessageLevel};
    let result = MessageDialog::new()
        .set_parent(window)
        .set_title(&p.title)
        .set_description(&p.body)
        .set_level(MessageLevel::Warning)
        .set_buttons(MessageButtons::OkCancelCustom(
            p.decline.clone(),
            p.accept.clone(),
        ))
        .show();
    match result {
        MessageDialogResult::Custom(label) => pressed(Some(&label), p),
        _ => pressed(None, p),
    }
}

/// `label`: of the button that was pressed, if one was.
#[cfg(any(windows, test))]
fn pressed(label: Option<&str>, p: &Prompt) -> Reply {
    match label {
        Some(l) if l == p.decline => Reply::Declined,
        Some(l) if l == p.accept => Reply::Accepted,
        _ => Reply::Unclear,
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
        .message(&p.body)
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
    fn stacked_marks_that_draw_over_other_lines_are_refused() {
        let over = |marks: &str, n: usize| format!("/evil{}/x", marks.repeat(n));
        for text in [
            over("\u{489}", 60),
            over("\u{310}\u{323}", 200),
            // One more than any language needs, whatever the ranges.
            over("\u{301}", 4),
            "a\u{301}\u{483}\u{1ab0}\u{1dc0}".into(),
            "a\u{20d0}\u{fe20}\u{36f}\u{1aff}".into(),
            // Enclosing marks, even alone.
            over("\u{488}", 1),
            over("\u{489}", 1),
            over("\u{20dd}", 1),
            over("\u{20e0}", 1),
            over("\u{20e3}", 1),
            over("\u{1abe}", 1),
            over("\u{a670}", 1),
        ] {
            assert!(disguises(&text), "{text:?}");
            assert!(disguises_folder(&text), "{text:?}");
        }
        for text in [
            "/e\u{301}te\u{301}/c\u{327}a",
            // Vietnamese, decomposed: two marks on one letter.
            "/Tie\u{302}\u{301}ng Vie\u{323}\u{302}t",
            "/a\u{301}\u{302}\u{303}/b\u{301}\u{302}\u{303}",
        ] {
            assert!(!disguises(text), "{text:?}");
            assert!(!disguises_folder(text), "{text:?}");
        }
    }

    #[test]
    fn an_emoji_folder_is_shown_and_an_emoji_in_a_command_is_not() {
        for name in [
            "/⚙\u{fe0f} config",
            "/x/❤\u{fe0f}",
            "/🖥\u{fe0f}/🏷\u{fe0f} b",
        ] {
            assert!(!disguises_folder(name), "{name:?}");
            assert!(disguises(name), "{name:?}");
        }
        // Where the selector shows nothing, two folders would read the same.
        for name in [
            "/x\u{fe0f}y",
            "/\u{fe0f}x",
            "\u{fe0f}",
            "/1\u{fe0f}",
            "/⚙\u{fe0f}\u{fe0f}",
            "/⚙\u{fe0e}",
            "/⚙\u{fe0f}\u{200b}",
        ] {
            assert!(disguises_folder(name), "{name:?}");
        }
    }

    #[test]
    fn only_the_accepting_button_is_a_yes() {
        let p = prompt("t", "b".into(), "Add", "Cancel");
        assert_eq!(pressed(Some("Add"), &p), Reply::Accepted);
        assert_eq!(pressed(Some("Cancel"), &p), Reply::Declined);
        // Closed or not shown; what no button says.
        for other in [None, Some(""), Some("Ok"), Some("add")] {
            assert_eq!(pressed(other, &p), Reply::Unclear, "{other:?}");
        }
        let same = prompt("t", "b".into(), "X", "X");
        assert_eq!(pressed(Some("X"), &same), Reply::Declined);
    }

    /// GTK's blocking form would hold GitWand's event loop until the answer.
    #[test]
    fn linux_shows_the_question_without_a_loop_of_its_own() {
        let here = include_str!("native_prompt.rs");
        let (_, linux) = here
            .split_once("#[cfg(target_os = \"linux\")]\nfn show")
            .unwrap();
        let (linux, _) = linux.split_once("\n}\n").unwrap();
        assert!(linux.contains("dialog.show_all()") && linux.contains("connect_response"));
        assert!(!linux.contains(".run(") && !linux.contains("rfd"));
    }
}
