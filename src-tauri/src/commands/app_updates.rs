//! Manual, session-scoped, signature-verified application updates.
use serde::{Serialize, Deserialize};
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio_util::sync::CancellationToken;
use url::Url;
use std::time::Duration;
use base64::Engine;
use sha2::{Digest, Sha256};

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all="camelCase")]
pub struct UpdateSource {
    endpoint: String,
    artifact_origin: String,
    public_key: String,
}
#[derive(Default)]
struct Inner {
    source: Option<UpdateSource>,
    pending: Option<Update>,
    cancel: CancellationToken,
    revision: u64,
    busy: bool,
}
#[derive(Default)]
pub struct PrivateUpdater(tokio::sync::Mutex<Inner>);
#[derive(Serialize)]
#[serde(rename_all="camelCase")]
pub struct UpdateMetadata {
    version: String,
    current_version: String,
    body: Option<String>,
    download_url: String,
}

fn https_url(value: &str) -> Result<Url,String> {
    let u = Url::parse(value).map_err(|_| "Invalid HTTPS URL".to_string())?;
    if u.scheme() != "https" || u.host_str().is_none() || !u.username().is_empty() || u.password().is_some() || u.fragment().is_some() {
        return Err("Use an HTTPS URL without credentials or fragments".into());
    }
    Ok(u)
}
fn approved_url(u: &Url, origins: &[String]) -> bool {
    https_url(u.as_str()).is_ok() && origins.contains(&u.origin().ascii_serialization())
}
fn validate(source: &UpdateSource) -> Result<Vec<String>,String> {
    let endpoint = https_url(&source.endpoint)?;
    let artifact = https_url(&source.artifact_origin)?;
    if artifact.path() != "/" || artifact.query().is_some() {
        return Err("Artifact origin must contain only scheme, host and optional port".into());
    }
    signing_key_fingerprint(&source.public_key)?;
    Ok(vec![endpoint.origin().ascii_serialization(), artifact.origin().ascii_serialization()])
}

// Fingerprint the exact decoded bytes supplied to Tauri's signature verifier,
// including the Minisign public-key text. This is not a hash of the URL.
fn signing_key_fingerprint(public_key: &str) -> Result<String, String> {
    let decoded = base64::engine::general_purpose::STANDARD.decode(public_key.trim())
        .map_err(|_| "Enter a Tauri updater public key (base64)".to_string())?;
    if decoded.len() < 40 || decoded.len() > 4096 || std::str::from_utf8(&decoded).is_err() {
        return Err("Invalid updater public key encoding or length".into());
    }
    Ok(format!("{:x}", Sha256::digest(&decoded)))
}
#[tauri::command]
pub fn get_app_version() -> String { env!("CARGO_PKG_VERSION").into() }
#[tauri::command]
pub fn get_app_name() -> String { "Open Clipper Privacy".into() }
#[tauri::command]
pub async fn is_app_updater_enabled(state: State<'_, PrivateUpdater>) -> Result<bool,String> {
    Ok(state.0.lock().await.source.is_some())
}
#[tauri::command]
pub async fn get_private_update_source(state: State<'_,PrivateUpdater>) -> Result<Option<UpdateSource>,String> {
    Ok(state.0.lock().await.source.clone())
}
#[tauri::command]
pub async fn set_private_update_source(app: AppHandle, state: State<'_,PrivateUpdater>, source: Option<UpdateSource>) -> Result<(),String> {
    let revision=state.0.lock().await.revision;
    if let Some(ref config)=source {
        validate(config)?;
        if crate::app::distribution::is_packaged() { return Err("Use Microsoft Store for this installation".into()); }
        let fingerprint = signing_key_fingerprint(&config.public_key)?;
        let message=format!("Allow manual update checks for this session? The configured server receives normal connection metadata, including your IP address and app version/target if encoded in the endpoint. No project data is sent.\n\nManifest: {}\nArtifact origin: {}\nSigning key SHA-256 (decoded public-key file):\n{}\n\nCompare this fingerprint independently with the publisher. Only packages verified with this key can be installed.",
            crate::privacy::dialog_field(&config.endpoint, 512), crate::privacy::dialog_field(&config.artifact_origin, 256), fingerprint);
        let accepted=tauri::async_runtime::spawn_blocking(move || app.dialog().message(message)
            .title("Enable signed updates").kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel).blocking_show()).await.map_err(|_| "Confirmation failed".to_string())?;
        if !accepted {return Err("Update access cancelled".into());}
    }
    let mut inner=state.0.lock().await;
    if source.is_some() && inner.revision != revision {return Err("Update settings changed during confirmation".into());}
    inner.cancel.cancel();
    inner.cancel=CancellationToken::new();
    inner.revision=inner.revision.wrapping_add(1);
    inner.source=source;
    inner.pending=None;
    inner.busy=false;
    Ok(())
}
#[tauri::command]
pub async fn check_for_app_update(app:AppHandle,state:State<'_,PrivateUpdater>)->Result<Option<UpdateMetadata>,String>{
    let (source,cancel,revision)={
        let mut inner=state.0.lock().await;
        let source=inner.source.clone().ok_or("Signed updates disabled in Settings")?;
        if inner.busy {return Err("An update operation is already running".into());}
        inner.pending=None;
        inner.busy=true;
        (source,inner.cancel.clone(),inner.revision)
    };
    let result=async {
        let origins=validate(&source)?;
        let allowed=origins.clone();
        let updater=app.updater_builder().endpoints(vec![https_url(&source.endpoint)?])
            .map_err(|e| e.to_string())?.pubkey(source.public_key.trim().to_string())
            .timeout(Duration::from_secs(60))
            .configure_client(move |builder| {
                let allowed=allowed.clone();
                builder.https_only(true).referer(false).redirect(reqwest::redirect::Policy::custom(move |attempt| {
                    if attempt.previous().len() < 5 && approved_url(attempt.url(),&allowed) {attempt.follow()} else {attempt.stop()}
                }))
            }).build().map_err(|e|e.to_string())?;
        let update=tokio::select! {
            biased;
            _=cancel.cancelled()=>return Err("Update access revoked".to_string()),
            result=updater.check()=>result.map_err(|_|"Update check failed".to_string())?,
        };
        if let Some(ref u)=update {
            if !approved_url(&u.download_url,&origins) {return Err("Update artifact origin has not been approved".into());}
        }
        Ok::<Option<Update>,String>(update)
    }.await;
    let mut inner=state.0.lock().await;
    if inner.revision != revision || cancel.is_cancelled(){return Err("Update access revoked".into());}
    inner.busy=false;
    let update=result?;
    let meta=update.as_ref().map(|u|UpdateMetadata{version:u.version.clone(),current_version:u.current_version.clone(),body:u.body.clone(),download_url:u.download_url.to_string()});
    inner.pending=update;
    Ok(meta)
}
#[tauri::command]
pub async fn install_app_update(app:AppHandle,state:State<'_,PrivateUpdater>)->Result<(),String>{
    let (update,cancel,revision,fingerprint)={
        let mut inner=state.0.lock().await;
        if inner.busy || inner.source.is_none(){return Err("Updates disabled or busy".into());}
        let fingerprint=signing_key_fingerprint(&inner.source.as_ref().ok_or("Updates disabled")?.public_key)?;
        let update=inner.pending.take().ok_or("Check for an update first")?;
        inner.busy=true;
        (update,inner.cancel.clone(),inner.revision,fingerprint)
    };
    let message=format!("Download and install version {} from {}?\n\nSigning key SHA-256 (decoded public-key file):\n{}\n\nCompare this fingerprint independently with the publisher. Only a package verified with this key will be installed. The application may close.", crate::privacy::dialog_field(&update.version, 120),crate::privacy::dialog_field(update.download_url.as_str(), 512),fingerprint);
    let result: Result<Vec<u8>, String>=async{
        let accepted=tauri::async_runtime::spawn_blocking(move || app.dialog().message(message)
            .title("Install signed update").kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel).blocking_show()).await.map_err(|_|"Confirmation failed".to_string())?;
        if !accepted{return Err("Installation cancelled".into());}
        tokio::select!{
            biased;
            _=cancel.cancelled()=>Err("Update access revoked".into()),
            bytes=update.download(|_,_|{},||{})=>bytes.map_err(|_|"Download or signature verification failed".into()),
        }
    }.await;
    let mut inner=state.0.lock().await;
    if inner.revision!=revision || cancel.is_cancelled(){return Err("Update access revoked".into());}
    inner.busy=false;
    // Tauri download() verifies the signature before returning bytes. Hold the
    // state lock across the final install handoff so revocation cannot race it.
    let bytes=result?;
    update.install(bytes).map_err(|_|"Verified package installation failed".into())
}
#[cfg(test)]
mod privacy_tests{
    use super::*;
    #[test]
    fn privacy_signing_key_fingerprint_binds_exact_decoded_bytes() {
        let first=base64::engine::general_purpose::STANDARD.encode([b'a';48]);
        let second=base64::engine::general_purpose::STANDARD.encode([b'b';48]);
        assert_eq!(signing_key_fingerprint(&first).unwrap(),format!("{:x}",Sha256::digest([b'a';48])));
        assert_eq!(signing_key_fingerprint(&format!("  {first}\n")).unwrap(), signing_key_fingerprint(&first).unwrap());
        assert_ne!(signing_key_fingerprint(&first).unwrap(),signing_key_fingerprint(&second).unwrap());
        assert!(signing_key_fingerprint("bad").is_err());
    }
    #[test]
    fn update_source_is_https_and_origin_bound(){
        let origins=vec!["https://example.com".to_string()];
        assert!(approved_url(&Url::parse("https://example.com/a").unwrap(),&origins));
        for u in ["http://example.com","https://example.com.evil.net","https://user@example.com/a","https://example.com:444/a","https://example.com/a#fragment"]{
            assert!(!approved_url(&Url::parse(u).unwrap(),&origins));
        }
        let inner=Inner::default();
        assert!(inner.source.is_none() && inner.pending.is_none());
    }
}
