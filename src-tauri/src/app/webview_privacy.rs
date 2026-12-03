//! Establish Windows host privacy before the first WebView is created.
//! Tauri 2.11.5 / Wry 0.55.1 / webview2-com 0.38.2 source references: docs/PRIVACY.md.
use std::error::Error;
use tauri::Manager;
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

#[cfg(windows)]
static CUSTOM_CRASH_REPORTING_REQUESTED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

#[tauri::command]
pub fn get_webview_privacy_status() -> WebviewPrivacyStatus {
    #[cfg(windows)]
    let requested = CUSTOM_CRASH_REPORTING_REQUESTED.load(std::sync::atomic::Ordering::Acquire);
    #[cfg(not(windows))]
    let requested = false;
    WebviewPrivacyStatus {
        custom_crash_reporting_requested: requested,
        app_controls_platform_telemetry: false,
    }
}

pub(super) fn create_main_window(app: &tauri::App) -> Result<(), Box<dyn Error>> {
    let config = app.config().app.windows.iter().find(|w| w.label == "main")
        .ok_or("Missing main window configuration")?;
    let builder = tauri::WebviewWindowBuilder::from_config(app.handle(), config)?
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny);
    #[cfg(windows)]
    {
        // As in Wry's native window creation, use the UI thread's STA.
        // Balance our COM initialization; Wry retains its own initialization.
        use windows::Win32::System::Com::{CoInitializeEx, CoUninitialize, COINIT_APARTMENTTHREADED};
        struct Apartment;
        impl Drop for Apartment {
            fn drop(&mut self) { unsafe { CoUninitialize(); } }
        }
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?; }
        let _apartment = Apartment;
        let directory = app.path().app_local_data_dir()?;
        std::fs::create_dir_all(&directory)?;
        let environment = create_private_environment(&directory)?;
        // Never fall back to the default environment on error.
        CUSTOM_CRASH_REPORTING_REQUESTED.store(true, std::sync::atomic::Ordering::Release);
        builder.data_directory(directory).with_environment(environment).build()?;
    }
    #[cfg(not(windows))]
    builder.build()?;
    Ok(())
}

#[cfg(windows)]
fn private_options() -> Result<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2EnvironmentOptions, Box<dyn Error>> {
    use webview2_com::{CoreWebView2EnvironmentOptions, Microsoft::Web::WebView2::Win32::*};
    use windows::core::{BOOL, Interface};
    use windows::Win32::Globalization::{GetUserDefaultUILanguage, LCIDToLocaleName, LOCALE_ALLOW_NEUTRAL_NAMES, MAX_LOCALE_NAME};
    let options = CoreWebView2EnvironmentOptions::default();
    unsafe {
        // Keep Wry's editing-related defaults but do NOT disable SmartScreen.
        options.set_additional_browser_arguments(
            "--disable-features=msWebOOUI,msPdfOOUI --autoplay-policy=no-user-gesture-required".into());
        options.set_are_browser_extensions_enabled(false);
        options.set_allow_single_sign_on_using_os_primary_account(false);
        options.set_enable_tracking_prevention(true);
        options.set_is_custom_crash_reporting_enabled(true);
        let mut language = [0u16; MAX_LOCALE_NAME as usize];
        let count = LCIDToLocaleName(GetUserDefaultUILanguage() as u32, Some(&mut language), LOCALE_ALLOW_NEUTRAL_NAMES);
        if count > 0 { options.set_language(String::from_utf16_lossy(&language[..count as usize - 1])); }
        let com: ICoreWebView2EnvironmentOptions = options.into();
        let crash = com.cast::<ICoreWebView2EnvironmentOptions3>()?;
        let mut enabled = BOOL(0);
        crash.IsCustomCrashReportingEnabled(&mut enabled)?;
        if enabled.0 == 0 { return Err("WebView2 custom crash reporting was not configured".into()); }
        Ok(com)
    }
}

#[cfg(windows)]
fn create_private_environment(directory: &std::path::Path)
    -> Result<webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Environment, Box<dyn Error>> {
    use webview2_com::{CreateCoreWebView2EnvironmentCompletedHandler, Microsoft::Web::WebView2::Win32::*};
    use windows::{core::{HSTRING, PCWSTR}, Win32::Foundation::{E_POINTER, E_UNEXPECTED}};
    let (tx, rx) = std::sync::mpsc::channel();
    let options = private_options()?;
    unsafe {
        CreateCoreWebView2EnvironmentWithOptions(
            PCWSTR::null(),
            &HSTRING::from(directory),
            &options,
            &CreateCoreWebView2EnvironmentCompletedHandler::create(Box::new(move |code, environment| {
                let result = code.and_then(|_| environment.ok_or_else(|| windows::core::Error::from(E_POINTER)));
                tx.send(result).map_err(|_| windows::core::Error::from(E_UNEXPECTED))
            })),
        )?;
    }
    // Reuse the same message-pump pattern as Wry's locked implementation.
    Ok(webview2_com::wait_with_pump(rx)??)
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
    #[cfg(windows)]
    #[test]
    fn custom_crash_reporting_options_readback() {
        // private_options itself reads through the real COM interface.
        assert!(private_options().is_ok());
    }
}
