use crate::video::jobs::registry::NativeJobRegistry;
use tauri::State;
use std::sync::atomic::{AtomicBool, Ordering};

static LOCAL_DIAGNOSTICS: AtomicBool = AtomicBool::new(false);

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
) -> Result<(), String> {
    log::info!(target: "frontend", "frontend_ready received; session_id={session_id}");
    let retired = jobs.activate_session(&session_id)?;
    let _ = retired;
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
