//! Launch-telemetry opt-out.
//!
//! The launch event fires from the Rust `setup` hook, before the webview has
//! loaded any setting, so the preference cannot live in localStorage: it is a
//! marker file next to `install_id` (`<data_local_dir>/gitwand/`). Its
//! presence means "do not send". The `DO_NOT_TRACK` convention and
//! `GITWAND_NO_TELEMETRY` are honoured too, for managed / enterprise machines
//! that set policy through the environment rather than per-user settings.

use std::path::PathBuf;

fn opt_out_marker() -> PathBuf {
    dirs::data_local_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("gitwand")
        .join("telemetry-disabled")
}

/// Whether an env value reads as "set" (`1`, `true`, `yes`, any case).
fn env_flag_set(v: Option<String>) -> bool {
    matches!(
        v.as_deref()
            .map(|s| s.trim().to_ascii_lowercase())
            .as_deref(),
        Some("1" | "true" | "yes")
    )
}

/// Whether the environment opts this machine out, whatever the user setting.
fn env_opt_out() -> bool {
    env_flag_set(std::env::var("DO_NOT_TRACK").ok())
        || env_flag_set(std::env::var("GITWAND_NO_TELEMETRY").ok())
}

/// Whether the launch event may be sent. Only called by the `telemetry` build.
#[cfg_attr(not(feature = "telemetry"), allow(dead_code))]
pub(crate) fn telemetry_allowed() -> bool {
    !env_opt_out() && !opt_out_marker().exists()
}

#[derive(serde::Serialize)]
pub(crate) struct TelemetryState {
    /// The user setting.
    pub enabled: bool,
    /// True when the environment forces it off (the toggle is moot).
    pub forced_off_by_env: bool,
}

#[tauri::command]
pub(crate) async fn telemetry_get_state() -> Result<TelemetryState, String> {
    Ok(TelemetryState {
        enabled: !opt_out_marker().exists(),
        forced_off_by_env: env_opt_out(),
    })
}

#[tauri::command]
pub(crate) async fn telemetry_set_enabled(enabled: bool) -> Result<(), String> {
    let marker = opt_out_marker();
    if enabled {
        match std::fs::remove_file(&marker) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("Failed to update telemetry setting: {}", e)),
        }
    } else {
        if let Some(parent) = marker.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Failed to update telemetry setting: {}", e))?;
        }
        std::fs::write(&marker, b"")
            .map_err(|e| format!("Failed to update telemetry setting: {}", e))
    }
}

/// The properties of an interface event (GitWand 4 rollout), or why it is refused.
///
/// Only three events and fixed values pass: what the webview sends is never
/// forwarded as free text. `ui_opened` says which interface a window opened
/// in, and whether the person had chosen it; `launch_choice` what was answered
/// to the launch screen, and by whom; `ui_switched` which one the user switched to, and from which control.
fn ui_event_props(
    event: &str,
    mode: &str,
    from_where: Option<&str>,
) -> Result<serde_json::Value, String> {
    if !matches!(mode, "classic" | "workspace") {
        return Err(format!("unknown interface: {mode}"));
    }
    match (event, from_where) {
        ("ui_opened", Some(choice @ ("chosen" | "default"))) => {
            Ok(serde_json::json!({ "mode": mode, "choice": choice }))
        }
        ("launch_choice", Some(who @ ("new" | "update" | "already" | "later"))) => {
            Ok(serde_json::json!({ "mode": mode, "who": who }))
        }
        ("ui_switched", Some(from @ ("header" | "settings" | "workspace" | "crash"))) => {
            Ok(serde_json::json!({ "mode": mode, "from_where": from }))
        }
        ("ui_opened" | "launch_choice" | "ui_switched", _) => {
            Err(format!("{event} needs a known from_where"))
        }
        _ => Err(format!("unknown telemetry event: {event}")),
    }
}

/// Sends an interface event (`ui_opened` / `launch_choice` / `ui_switched`), with the launch
/// event's install id, under the same opt-out. A no-op in builds without the
/// `telemetry` feature (dev, tests).
#[tauri::command]
pub(crate) async fn telemetry_track_ui(
    app: tauri::AppHandle,
    event: String,
    mode: String,
    from_where: Option<String>,
) -> Result<(), String> {
    let props = ui_event_props(&event, &mode, from_where.as_deref())?;
    #[cfg(feature = "telemetry")]
    if telemetry_allowed() {
        use tauri_plugin_aptabase::EventTracker;
        let mut props = props;
        props["install_id"] = crate::get_or_create_install_id().into();
        let _ = app.track_event(&event, Some(props));
    }
    #[cfg(not(feature = "telemetry"))]
    let _ = (app, props);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ui_events_take_only_known_values() {
        assert_eq!(
            ui_event_props("ui_opened", "workspace", Some("default")).unwrap(),
            serde_json::json!({ "mode": "workspace", "choice": "default" })
        );
        for who in ["new", "update", "already", "later"] {
            assert_eq!(
                ui_event_props("launch_choice", "classic", Some(who)).unwrap(),
                serde_json::json!({ "mode": "classic", "who": who })
            );
        }
        assert!(ui_event_props("launch_choice", "classic", Some("chosen")).is_err());
        assert_eq!(
            ui_event_props("ui_switched", "classic", Some("header")).unwrap(),
            serde_json::json!({ "mode": "classic", "from_where": "header" })
        );
        for from in ["settings", "workspace", "crash"] {
            assert!(ui_event_props("ui_switched", "workspace", Some(from)).is_ok());
        }
        assert!(ui_event_props("ui_opened", "v5", Some("chosen")).is_err());
        assert!(ui_event_props("ui_opened", "classic", Some("header")).is_err());
        assert!(ui_event_props("ui_opened", "classic", None).is_err());
        assert!(ui_event_props("ui_switched", "classic", None).is_err());
        assert!(ui_event_props("ui_switched", "classic", Some("/Users/me/repo")).is_err());
        assert!(ui_event_props("launch", "classic", None).is_err());
    }

    #[test]
    fn env_flag_parsing() {
        assert!(env_flag_set(Some("1".into())));
        assert!(env_flag_set(Some(" TRUE ".into())));
        assert!(env_flag_set(Some("yes".into())));
        assert!(!env_flag_set(Some("0".into())));
        assert!(!env_flag_set(Some("".into())));
        assert!(!env_flag_set(None));
    }
}
