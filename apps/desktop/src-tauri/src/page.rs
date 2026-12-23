//! Which page of a webview sent a command.
//!
//! A command that runs off the main thread may end after its page was
//! replaced (a reload): what the reload cleaned up would then be added again
//! for a page that is gone. Such a command takes a [`Page`] and compares it
//! under the lock where it adds something.

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};

use tauri::ipc::{CommandArg, CommandItem, InvokeError};
use tauri::Runtime;

/// How many pages each webview had before its current one.
fn replaced_pages() -> MutexGuard<'static, HashMap<String, u64>> {
    static PAGES: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
    PAGES
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

/// The page that sent a command. As an argument it comes first: arguments are
/// read in order, and the check of a folder may take as long as its disk.
#[derive(Clone, Debug)]
pub(crate) struct Page {
    webview: String,
    generation: u64,
}

impl Page {
    /// The current page of `webview`.
    pub(crate) fn of(webview: &str) -> Self {
        Page {
            webview: webview.to_string(),
            generation: replaced_pages().get(webview).copied().unwrap_or(0),
        }
    }

    pub(crate) fn webview(&self) -> &str {
        &self.webview
    }

    pub(crate) fn is_current(&self) -> bool {
        Page::of(&self.webview).generation == self.generation
    }
}

impl<'de, R: Runtime> CommandArg<'de, R> for Page {
    fn from_command(command: CommandItem<'de, R>) -> Result<Self, InvokeError> {
        Ok(Page::of(command.message.webview_ref().label()))
    }
}

/// The page of `webview` is going away. Called before what it held is dropped:
/// a command still running then either added its part before, and the cleanup
/// finds it, or sees here that its page is gone.
pub(crate) fn replaced(webview: &str) {
    *replaced_pages().entry(webview.to_string()).or_insert(0) += 1;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_page_is_current_until_its_own_webview_loads_another() {
        let page = Page::of("page-test-a");
        assert!(page.is_current());
        replaced("page-test-b");
        assert!(page.is_current());
        replaced("page-test-a");
        assert!(!page.is_current());
        assert!(Page::of("page-test-a").is_current());
        assert!(!page.is_current());
    }

    /// Without it, or after the cleanups, every page looks current to them.
    #[test]
    fn a_page_is_replaced_before_anything_is_cleaned_up() {
        let lib = include_str!("lib.rs");
        for event in [
            "PageLoadEvent::Started {\n",
            "WindowEvent::Destroyed = event {\n",
        ] {
            let (_, block) = lib.split_once(event).expect(event);
            let first = block
                .lines()
                .map(str::trim)
                .find(|l| !l.starts_with("//"))
                .unwrap();
            assert!(first.starts_with("page::replaced("), "{event} {first}");
        }
    }
}
