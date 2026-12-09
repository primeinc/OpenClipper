//! The main window is Tauri's own, built from tauri.conf.json with the default WebView2 environment.
//! Navigation is limited to the packaged app's own origin.
use url::Url;

pub(super) fn is_app_navigation(url: &Url, development: bool) -> bool {
    if !url.username().is_empty() || url.password().is_some() { return false; }
    match (url.scheme(), url.host_str(), url.port()) {
        ("tauri", Some("localhost"), None) => true,
        ("http" | "https", Some("tauri.localhost"), None) => true,
        ("http", Some("localhost"), Some(1420)) => development,
        _ => false,
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebviewPrivacyStatus {
    custom_crash_reporting_requested: bool,
    app_controls_platform_telemetry: bool,
}

/// The default WebView2 environment requests no custom crash reporting, and the app controls no platform telemetry.
#[tauri::command]
pub fn get_webview_privacy_status() -> WebviewPrivacyStatus {
    WebviewPrivacyStatus {
        custom_crash_reporting_requested: false,
        app_controls_platform_telemetry: false,
    }
}

#[cfg(test)]
mod privacy_tests {
    use super::*;
    #[test]
    fn navigation_is_local_and_development_is_explicit() {
        for value in ["https://tauri.localhost/clipper/abc", "http://tauri.localhost/", "tauri://localhost/"] {
            assert!(is_app_navigation(&Url::parse(value).unwrap(), false), "{value}");
        }
        for value in ["https://example.invalid/", "tauri://elsewhere/", "https://tauri.localhost.evil.invalid/", "https://tauri.localhost:1234/", "https://user@tauri.localhost/", "file:///private.mp4", "http://localhost:1420/"] {
            assert!(!is_app_navigation(&Url::parse(value).unwrap(), false), "{value}");
        }
        assert!(is_app_navigation(&Url::parse("http://localhost:1420/").unwrap(), true));
        assert!(!is_app_navigation(&Url::parse("http://localhost:1421/").unwrap(), true));
    }
}
