use crate::video::jobs::registry::NativeJobRegistry;
use tauri::State;
use std::sync::atomic::{AtomicBool, Ordering};

static LOCAL_DIAGNOSTICS: AtomicBool = AtomicBool::new(false);
static REPLAY_CAPTURE: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn get_replay_capture_enabled() -> bool {
    REPLAY_CAPTURE.load(Ordering::Acquire)
}

#[tauri::command]
pub fn set_replay_capture_enabled(enabled: bool) {
    REPLAY_CAPTURE.store(enabled, Ordering::Release);
}

pub(crate) fn require_diagnostic_write(file_name: &str) -> Result<(), String> {
    match file_name.to_ascii_lowercase().as_str() {
        "autoflip_input.json" if !get_replay_capture_enabled() => Err("AutoFlip replay capture is disabled".into()),
        "face_action_benchmark.txt" if !local_diagnostics_enabled() => Err("Local diagnostics are disabled".into()),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod privacy_diagnostic_tests {
    use super::*;
    #[test]
    fn capture_and_benchmark_independent() {
        assert!(require_diagnostic_write("autoflip_input.json").is_err());
        assert!(require_diagnostic_write("FACE_ACTION_BENCHMARK.TXT").is_err());
        assert!(require_diagnostic_write("smart_crop_analysis.json").is_ok());
        set_replay_capture_enabled(true);
        assert!(require_diagnostic_write("autoflip_input.json").is_ok());
        assert!(require_diagnostic_write("face_action_benchmark.txt").is_err());
        set_replay_capture_enabled(false);
        assert!(require_diagnostic_write("autoflip_input.json").is_err());
    }
}

pub(crate) fn local_diagnostics_enabled() -> bool {
    LOCAL_DIAGNOSTICS.load(Ordering::Relaxed)
}

#[tauri::command]
pub fn get_local_diagnostics_enabled() -> bool { local_diagnostics_enabled() }

#[tauri::command]
pub fn set_local_diagnostics_enabled(enabled: bool) {
    LOCAL_DIAGNOSTICS.store(enabled, Ordering::Relaxed);
}

#[tauri::command]
pub fn frontend_ready(
    session_id: String,
    jobs: State<'_, NativeJobRegistry>,
    streams: State<'_, crate::commands::clipper::export_frames::ExportFrameStreams>,
) -> Result<(), String> {
    log::info!(target: "frontend", "frontend_ready received; session_id={session_id}");
    let retired = jobs.activate_session(&session_id)?;
    let _ = retired;
    streams.retire_other_sessions(&session_id)?;
    Ok(())
}

#[tauri::command]
pub fn frontend_startup_log(
    level: String,
    message: String,
    details: Option<String>,
) -> Result<(), String> {
    if !local_diagnostics_enabled() { return Ok(()); }
    let target = "frontend";
    match level.as_str() {
        "error" => {
            if let Some(details) = details {
                log::error!(target: target, "{message}: {details}");
            } else {
                log::error!(target: target, "{message}");
            }
        }
        "warn" => {
            if let Some(details) = details {
                log::warn!(target: target, "{message}: {details}");
            } else {
                log::warn!(target: target, "{message}");
            }
        }
        _ => {
            if let Some(details) = details {
                log::info!(target: target, "{message}: {details}");
            } else {
                log::info!(target: target, "{message}");
            }
        }
    }
    Ok(())
}
