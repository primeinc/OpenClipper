#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
pub fn get_app_name() -> String {
    "Open Clipper Privacy".to_string()
}

#[tauri::command]
pub fn is_app_updater_enabled() -> bool {
    false
}
