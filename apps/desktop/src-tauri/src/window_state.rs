//! The main window opens as it was left: size, place, screen, maximised or
//! full screen. The first time, it opens maximised.
//!
//! The window is created hidden (`visible: false` in `tauri.conf.json`) and
//! shown once in place, so that the small one never flashes. Whatever fails
//! here, `restore` shows it.

use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{LogicalPosition, LogicalSize, PhysicalPosition, PhysicalSize};
use tauri::{Runtime, WebviewWindow};

/// A change is noted once the window has been still for this long: while it
/// is being maximised, macOS reports the sizes in between.
const STILL: Duration = Duration::from_millis(500);
/// The longest the window waits to be in place before it is shown.
const IN_PLACE: Duration = Duration::from_millis(500);

/// In the unit the system places windows in: pixels on Windows, points
/// elsewhere. A pixel means nothing across two screens of different scales on
/// macOS.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
struct Rect {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

impl Rect {
    fn center(&self) -> (f64, f64) {
        (self.x + self.width / 2.0, self.y + self.height / 2.0)
    }

    fn contains(&self, (x, y): (f64, f64)) -> bool {
        x >= self.x && x < self.x + self.width && y >= self.y && y < self.y + self.height
    }

    fn overlap(&self, other: &Rect) -> (f64, f64) {
        let side = |a: f64, al: f64, b: f64, bl: f64| ((a + al).min(b + bl) - a.max(b)).max(0.0);
        (
            side(self.x, self.width, other.x, other.width),
            side(self.y, self.height, other.y, other.height),
        )
    }

    fn is_sane(&self) -> bool {
        let near = |v: f64| v.is_finite() && v.abs() < 100_000.0;
        near(self.x)
            && near(self.y)
            && near(self.width)
            && near(self.height)
            && self.width >= 100.0
            && self.height >= 100.0
    }
}

/// `opened-repos.json`'s neighbour, `window.json`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct Saved {
    /// Neither maximised nor full screen: outer position, inner size.
    bounds: Option<Rect>,
    maximized: bool,
    fullscreen: bool,
    /// A point of the screen it was maximised or full screen on.
    screen: Option<(f64, f64)>,
}

/// What the window is now.
#[derive(Clone, Copy, Debug)]
struct Seen {
    rect: Rect,
    maximized: bool,
    fullscreen: bool,
    minimized: bool,
}

impl Saved {
    fn first_launch() -> Self {
        Self {
            maximized: true,
            ..Self::default()
        }
    }

    /// A missing or damaged file is a first launch.
    fn load(path: &Path) -> Self {
        let read = std::fs::read(path)
            .ok()
            .and_then(|b| serde_json::from_slice::<Self>(&b).ok());
        let Some(mut saved) = read else {
            return Self::first_launch();
        };
        saved.bounds = saved.bounds.filter(Rect::is_sane);
        if saved.bounds.is_none() && !saved.fullscreen {
            saved.maximized = true;
        }
        saved
    }

    fn write(&self, path: &Path) -> std::io::Result<()> {
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let temp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        std::fs::write(&temp, serde_json::to_vec_pretty(self)?)?;
        std::fs::rename(&temp, path).inspect_err(|_| {
            let _ = std::fs::remove_file(&temp);
        })
    }

    /// Maximised or full screen, the bounds to come back to are kept.
    fn note(&mut self, seen: Seen) {
        if seen.minimized {
            return;
        }
        self.fullscreen = seen.fullscreen;
        // Full screen, macOS calls any window maximised.
        if !seen.fullscreen {
            self.maximized = seen.maximized;
        }
        if seen.fullscreen || seen.maximized {
            self.screen = Some(seen.rect.center());
        } else if seen.rect.is_sane() {
            self.bounds = Some(seen.rect);
            self.screen = None;
        }
    }

    /// Where the window goes, given what is usable of each screen, the main
    /// one first. `now`: its bounds as created; `frame`: what its title bar
    /// and borders add. `None`: no screen is known, leave it.
    fn place(&self, screens: &[Rect], now: Rect, frame: (f64, f64)) -> Option<Rect> {
        let main = screens.first()?;
        let mut rect = self.bounds.unwrap_or(now);
        let outer = |r: &Rect| Rect {
            width: r.width + frame.0,
            height: r.height + frame.1,
            ..*r
        };
        // Enough of the top edge to take hold of.
        let grip = Rect {
            height: 30.0,
            ..outer(&rect)
        };
        let reachable = |s: &&Rect| {
            let (w, h) = grip.overlap(s);
            w >= 100.0 && h >= 15.0
        };
        let left_on = self
            .screen
            .and_then(|p| screens.iter().find(|s| s.contains(p)));
        let holding = screens.iter().filter(reachable).max_by(|a, b| {
            let area = |s: &Rect| {
                let (w, h) = outer(&rect).overlap(s);
                w * h
            };
            area(a).total_cmp(&area(b))
        });
        let target = left_on.or(holding).unwrap_or(main);

        // Wider or taller than its screen: as left when it spans several, or
        // from a larger screen that is gone.
        let whole = outer(&rect);
        let covered: f64 = screens
            .iter()
            .map(|s| {
                let (w, h) = whole.overlap(s);
                w * h
            })
            .sum();
        let too_large = whole.width > target.width || whole.height > target.height;
        let shrink = too_large && covered < 0.9 * whole.width * whole.height;
        if shrink {
            rect.width = rect.width.min(target.width - frame.0);
            rect.height = rect.height.min(target.height - frame.1);
        }
        if shrink || !reachable(&target) {
            let whole = outer(&rect);
            rect.x = target.x + ((target.width - whole.width) / 2.0).max(0.0);
            rect.y = target.y + ((target.height - whole.height) / 2.0).max(0.0);
        }
        Some(rect)
    }
}

struct Keeper {
    path: PathBuf,
    saved: Saved,
    /// Of the change not noted yet; a thread waits for it to settle.
    changed: Option<Instant>,
}

/// Empty until the window is shown: its first moves are ours.
static KEEPER: Mutex<Option<Keeper>> = Mutex::new(None);

fn keeper() -> std::sync::MutexGuard<'static, Option<Keeper>> {
    KEEPER.lock().unwrap_or_else(|e| e.into_inner())
}

/// Beside the list of opened repositories.
pub(crate) fn store_path() -> Option<PathBuf> {
    Some(dirs::data_local_dir()?.join("gitwand").join("window.json"))
}

fn unit(scale: f64) -> f64 {
    if cfg!(windows) {
        1.0
    } else {
        scale
    }
}

fn seen<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<Seen> {
    let (at, size) = (window.outer_position()?, window.inner_size()?);
    let unit = unit(window.scale_factor()?);
    Ok(Seen {
        rect: Rect {
            x: f64::from(at.x) / unit,
            y: f64::from(at.y) / unit,
            width: f64::from(size.width) / unit,
            height: f64::from(size.height) / unit,
        },
        maximized: window.is_maximized()?,
        fullscreen: window.is_fullscreen()?,
        minimized: window.is_minimized()?,
    })
}

fn screens<R: Runtime>(window: &WebviewWindow<R>) -> tauri::Result<Vec<Rect>> {
    let area = |m: &tauri::Monitor| {
        let (a, unit) = (m.work_area(), unit(m.scale_factor()));
        Rect {
            x: f64::from(a.position.x) / unit,
            y: f64::from(a.position.y) / unit,
            width: f64::from(a.size.width) / unit,
            height: f64::from(a.size.height) / unit,
        }
    };
    let main = window.primary_monitor()?.as_ref().map(area);
    let mut all: Vec<Rect> = window.available_monitors()?.iter().map(area).collect();
    all.retain(|s| Some(*s) != main);
    Ok(main.into_iter().chain(all).collect())
}

fn put<R: Runtime>(window: &WebviewWindow<R>, r: Rect) -> tauri::Result<()> {
    let to = || -> tauri::Result<()> {
        if cfg!(windows) {
            window.set_position(PhysicalPosition::new(r.x, r.y))
        } else {
            window.set_position(LogicalPosition::new(r.x, r.y))
        }
    };
    // First onto its screen, whose scale the size depends on; then again, as
    // resizing may move a corner.
    to()?;
    if cfg!(windows) {
        window.set_size(PhysicalSize::new(r.width, r.height))?;
    } else {
        window.set_size(LogicalSize::new(r.width, r.height))?;
    }
    to()
}

/// Puts the hidden window where it goes. Returns its bounds, when they were set.
fn arrange<R: Runtime>(window: &WebviewWindow<R>, saved: &Saved) -> tauri::Result<Option<Rect>> {
    let mut placed = None;
    if saved.bounds.is_some() || saved.screen.is_some() {
        let now = seen(window)?.rect;
        let outer = window.outer_size()?;
        let unit = unit(window.scale_factor()?);
        let frame = (
            (f64::from(outer.width) / unit - now.width).max(0.0),
            (f64::from(outer.height) / unit - now.height).max(0.0),
        );
        placed = saved.place(&screens(window)?, now, frame);
        if let Some(rect) = placed {
            put(window, rect)?;
        }
    }
    if saved.maximized {
        window.maximize()?;
    }
    Ok(placed)
}

/// Whether what `arrange` asked for has happened: macOS does it later.
fn in_place<R: Runtime>(window: &WebviewWindow<R>, saved: &Saved, placed: Option<Rect>) -> bool {
    let Ok(now) = seen(window) else { return true };
    if saved.maximized {
        return now.maximized;
    }
    placed.is_none_or(|r| {
        let near = |a: f64, b: f64| (a - b).abs() <= 2.0;
        near(r.x, now.rect.x)
            && near(r.y, now.rect.y)
            && near(r.width, now.rect.width)
            && near(r.height, now.rect.height)
    })
}

fn reveal<R: Runtime>(window: &WebviewWindow<R>, saved: Saved, path: Option<PathBuf>) {
    let _ = window.show();
    let _ = window.set_focus();
    // macOS enters full screen from a visible window only.
    if saved.fullscreen {
        let _ = window.set_fullscreen(true);
    }
    *keeper() = path.map(|path| Keeper {
        path,
        saved,
        changed: None,
    });
}

/// Puts the main window back as `path` says, and shows it. From then on, its
/// changes are written there.
pub(crate) fn restore<R: Runtime>(window: &WebviewWindow<R>, path: Option<PathBuf>) {
    let saved = path
        .as_deref()
        .map_or_else(Saved::first_launch, Saved::load);
    let placed = arrange(window, &saved).unwrap_or_else(|e| {
        eprintln!("[gitwand] window not put back: {e}");
        None
    });
    if cfg!(target_os = "macos") {
        // Shown now, it would show before it is resized. Off this thread, the
        // one that resizes it.
        let (w, s, p) = (window.clone(), saved.clone(), path.clone());
        let waiting = std::thread::Builder::new()
            .name("window-reveal".into())
            .spawn(move || {
                let start = Instant::now();
                while !in_place(&w, &s, placed) && start.elapsed() < IN_PLACE {
                    std::thread::sleep(Duration::from_millis(10));
                }
                reveal(&w, s, p);
            });
        if waiting.is_ok() {
            return;
        }
    }
    reveal(window, saved, path);
}

/// Follows the main window.
pub(crate) fn on_event<R: Runtime>(window: &tauri::Window<R>, event: &tauri::WindowEvent) {
    use tauri::{Manager, WindowEvent};
    if window.label() != "main" {
        return;
    }
    let Some(main) = window.get_webview_window("main") else {
        return;
    };
    match event {
        WindowEvent::Moved(_) | WindowEvent::Resized(_) => changed(&main),
        WindowEvent::CloseRequested { .. } => note_now(&main),
        _ => {}
    }
}

/// The window moved or changed size: noted once it is still.
fn changed<R: Runtime>(window: &WebviewWindow<R>) {
    let first = match keeper().as_mut() {
        Some(k) => k.changed.replace(Instant::now()).is_none(),
        None => return,
    };
    if !first {
        return;
    }
    let window = window.clone();
    let waiting = std::thread::Builder::new()
        .name("window-state".into())
        .spawn(move || loop {
            let last = keeper().as_ref().and_then(|k| k.changed);
            // Noted meanwhile, by `note_now`.
            let Some(last) = last else { return };
            match STILL.checked_sub(last.elapsed()) {
                Some(left) if !left.is_zero() => std::thread::sleep(left),
                _ => return note_now(&window),
            }
        });
    if waiting.is_err() {
        if let Some(k) = keeper().as_mut() {
            k.changed = None;
        }
    }
}

/// Notes the window as it is; also when it is about to close.
fn note_now<R: Runtime>(window: &WebviewWindow<R>) {
    // Asked without the lock: the main thread answers, and may want it.
    let seen = seen(window);
    let mut keeper = keeper();
    let Some(k) = keeper.as_mut() else { return };
    k.changed = None;
    let Ok(seen) = seen else { return };
    let before = k.saved.clone();
    k.saved.note(seen);
    if k.saved != before {
        if let Err(e) = k.saved.write(&k.path) {
            eprintln!("[gitwand] window state not written: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }
    const MAIN: Rect = rect(0.0, 25.0, 1440.0, 875.0);
    const RIGHT: Rect = rect(1440.0, 0.0, 2560.0, 1440.0);
    const NOW: Rect = rect(120.0, 50.0, 1200.0, 800.0);
    const FRAME: (f64, f64) = (0.0, 28.0);

    fn at(bounds: Rect) -> Saved {
        Saved {
            bounds: Some(bounds),
            ..Saved::default()
        }
    }
    fn seen(rect: Rect) -> Seen {
        Seen {
            rect,
            maximized: false,
            fullscreen: false,
            minimized: false,
        }
    }

    #[test]
    fn it_comes_back_where_it_was_left() {
        for bounds in [
            rect(200.0, 100.0, 1000.0, 700.0),
            // On the second screen, larger than the first.
            rect(1500.0, 40.0, 2400.0, 1300.0),
            // Partly off the screen, but within reach.
            rect(1200.0, 100.0, 1000.0, 700.0),
            rect(-800.0, 300.0, 1000.0, 700.0),
            // Across both.
            rect(400.0, 30.0, 3000.0, 800.0),
        ] {
            assert_eq!(
                at(bounds).place(&[MAIN, RIGHT], NOW, FRAME),
                Some(bounds),
                "{bounds:?}"
            );
        }
        let half_out = rect(900.0, 100.0, 1000.0, 700.0);
        assert_eq!(at(half_out).place(&[MAIN], NOW, FRAME), Some(half_out));
    }

    #[test]
    fn a_screen_that_is_gone_brings_it_to_one_that_is_there() {
        for bounds in [
            rect(1500.0, 40.0, 2400.0, 1300.0),
            rect(2000.0, 200.0, 1000.0, 700.0),
            // Its title bar is out of reach above the screen.
            rect(200.0, -300.0, 1000.0, 700.0),
        ] {
            let r = at(bounds).place(&[MAIN], NOW, FRAME).unwrap();
            assert!(r.x >= MAIN.x && r.y >= MAIN.y, "{r:?}");
            assert!(r.x + r.width <= MAIN.x + MAIN.width, "{r:?}");
            assert!(
                r.y + r.height + FRAME.1 <= MAIN.y + MAIN.height,
                "{r:?}: the title bar counts"
            );
        }
        assert_eq!(at(NOW).place(&[], NOW, FRAME), None);
    }

    #[test]
    fn maximized_it_goes_back_to_its_screen() {
        // Left maximised on the right screen; its bounds are on the main one.
        let mut saved = at(rect(200.0, 100.0, 1000.0, 700.0));
        saved.maximized = true;
        saved.screen = Some(RIGHT.center());
        let r = saved.place(&[MAIN, RIGHT], NOW, FRAME).unwrap();
        assert!(RIGHT.contains(r.center()), "{r:?}");
        assert_eq!((r.width, r.height), (1000.0, 700.0));
        // That screen is gone: its bounds decide.
        assert_eq!(saved.place(&[MAIN], NOW, FRAME), saved.bounds);
        // Never seen at another size.
        saved.bounds = None;
        let r = saved.place(&[MAIN, RIGHT], NOW, FRAME).unwrap();
        assert!(RIGHT.contains(r.center()), "{r:?}");
    }

    #[test]
    fn maximizing_keeps_the_bounds_to_come_back_to() {
        let mut saved = Saved::first_launch();
        saved.note(seen(NOW));
        assert_eq!(saved, at(NOW));
        saved.note(Seen {
            maximized: true,
            ..seen(MAIN)
        });
        assert_eq!((saved.bounds, saved.maximized), (Some(NOW), true));
        // From maximised to full screen, and minimised: nothing is lost.
        saved.note(Seen {
            fullscreen: true,
            maximized: true,
            ..seen(RIGHT)
        });
        let full = saved.clone();
        assert!(full.fullscreen && full.maximized);
        assert_eq!(full.screen, Some(RIGHT.center()));
        saved.note(Seen {
            minimized: true,
            ..seen(rect(0.0, 0.0, 160.0, 28.0))
        });
        assert_eq!(saved, full);
        // Full screen from a plain window does not make it maximised.
        let mut plain = at(NOW);
        plain.note(Seen {
            fullscreen: true,
            maximized: true,
            ..seen(MAIN)
        });
        assert!(!plain.maximized);
    }

    #[test]
    fn a_missing_or_damaged_file_opens_maximized() {
        let dir = std::env::temp_dir().join(format!("gitwand-window-{}", uuid::Uuid::new_v4()));
        let path = dir.join("gitwand/window.json");
        assert_eq!(Saved::load(&path), Saved::first_launch());

        let mut saved = at(NOW);
        saved.screen = Some((1.0, 2.0));
        saved.write(&path).unwrap();
        assert_eq!(Saved::load(&path), saved);
        saved.fullscreen = true;
        saved.write(&path).unwrap();
        assert_eq!(Saved::load(&path), saved);
        let left = std::fs::read_dir(path.parent().unwrap()).unwrap().count();
        assert_eq!(left, 1, "a temporary file is left");

        for text in [
            "",
            "{",
            "[]",
            "{}",
            r#"{"bounds":{"x":0,"y":0,"width":3,"height":3}}"#,
            r#"{"bounds":{"x":1e300,"y":0,"width":900,"height":900}}"#,
        ] {
            std::fs::write(&path, text).unwrap();
            assert_eq!(Saved::load(&path), Saved::first_launch(), "{text}");
        }
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
