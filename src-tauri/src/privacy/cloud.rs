//! The renderer cannot make remote HTTP requests. All supported cloud operations
//! enter here using a short-lived, project/provider/purpose-bound native permit.
use super::{get_permission, ActivePermissions, PrivacyState, ProjectPermission, credentials};
use crate::storage::database::LocalDb;
use serde::Serialize;
use sea_orm::DatabaseConnection;
use std::time::{Duration, Instant};
use tauri::{AppHandle, State, ipc::{InvokeBody, Request}};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio_util::sync::CancellationToken;
use reqwest::multipart::{Form, Part};

const MAX_AUDIO: usize = 25 * 1024 * 1024;
const MAX_RESPONSE: usize = 16 * 1024 * 1024;

#[derive(Clone)]
pub(super) struct Operation {
    pub(super) project_id: String,
    pub(super) provider: String,
    pub(super) cancel: CancellationToken,
    purpose: String,
    permission: ProjectPermission,
    expires: Instant,
    used: bool,
}

fn endpoints(provider: &str) -> Result<(&'static str, &'static str), String> {
    match provider {
        "groq" => Ok(("https://api.groq.com/openai/v1/audio/transcriptions", "https://api.groq.com/openai/v1/models")),
        "openrouter" => Ok(("https://openrouter.ai/api/v1/audio/transcriptions", "https://openrouter.ai/api/v1/models")),
        _ => Err("Unknown cloud provider".into()),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    provider: String,
    is_key_configured: bool,
    key_preview: Option<String>,
    remembered: bool,
    persistence_available: bool,
}

fn key_status(active: &ActivePermissions, provider: String) -> Result<KeyStatus,String> {
    let remembered=!active.blocked_credentials.contains(&provider) && credentials::read(&provider)?.is_some();
    let configured=active.keys.contains_key(&provider)||remembered;
    Ok(KeyStatus {
        is_key_configured: configured,
        key_preview: configured.then(||if remembered{"Windows Credential Manager".into()}else{"Session memory".into()}),
        remembered,
        persistence_available:cfg!(windows),
        provider,
    })
}
pub(super) fn available_key(active:&ActivePermissions,provider:&str)->Result<String,String>{
    if active.blocked_credentials.contains(provider) { return Err("Credential removal failed; re-enter or remove the saved credential in Windows Credential Manager".into()); }
    if let Some(key)=active.keys.get(provider){return Ok(key.clone());}
    credentials::read(provider)?.ok_or("Enter a provider credential in Settings first".into())
}
#[tauri::command]
pub async fn get_cloud_key(state: State<'_, PrivacyState>, provider: String) -> Result<KeyStatus, String> {
    credentials::target(&provider)?;
    let active = state.0.lock().await;
    key_status(&active, provider)
}
#[tauri::command]
pub async fn set_cloud_key(app:AppHandle,state: State<'_, PrivacyState>, provider: String, api_key: String,remember:Option<bool>) -> Result<KeyStatus, String> {
    credentials::target(&provider)?;
    let value = api_key.trim();
    if value.is_empty() || value.len() > 8192 || !value.bytes().all(|b| b.is_ascii_graphic()) {
        return Err("Invalid API key".into());
    }
    let remember=remember.unwrap_or(false);
    let previous_revision = *state.0.lock().await.credential_revisions.get(&provider).unwrap_or(&0);
    if remember {
        let message=format!("Remember the {provider} credential in Windows Credential Manager for your current Windows user on this device? Other programs running as this user may be able to access the vault. This does not enable any project's cloud access.");
        let accepted=tauri::async_runtime::spawn_blocking(move||app.dialog().message(message)
            .title("Remember provider credential").kind(MessageDialogKind::Warning)
            .buttons(MessageDialogButtons::OkCancel).blocking_show()).await.map_err(|_|"Confirmation failed".to_string())?;
        if !accepted{return Err("Credential persistence cancelled".into());}
    }
    let mut active = state.0.lock().await;
    if *active.credential_revisions.get(&provider).unwrap_or(&0) != previous_revision {
        return Err("Credential changed during confirmation; retry".into());
    }
    active.revoke_provider(&provider);
    active.credential_revisions.insert(provider.clone(), previous_revision.wrapping_add(1));
    // A new session-only credential replaces (and deletes) any saved copy.
    if remember{credentials::write(&provider,value)?;}else{credentials::remove(&provider)?;}
    active.blocked_credentials.remove(&provider);
    active.keys.insert(provider.clone(), value.to_string());
    key_status(&active, provider)
}
#[tauri::command]
pub async fn clear_cloud_key(state: State<'_, PrivacyState>, provider: String) -> Result<(), String> {
    credentials::target(&provider)?;
    let mut active = state.0.lock().await;
    active.revoke_provider(&provider);
    active.keys.remove(&provider);
    let revision = active.credential_revisions.entry(provider.clone()).or_default();
    *revision = revision.wrapping_add(1);
    active.blocked_credentials.insert(provider.clone());
    credentials::remove(&provider)?;
    active.blocked_credentials.remove(&provider);
    Ok(())
}
#[tauri::command]
pub async fn begin_cloud_operation(
    app: AppHandle, db: State<'_, LocalDb>, state: State<'_, PrivacyState>,
    project_id: String, provider: String, purpose: String,
) -> Result<String, String> {
    let (audio_url, key_url) = endpoints(&provider)?;
    let (destination, payload) = match purpose.as_str() {
        "transcription" => (audio_url, "Selected project audio, model choice, API key and request metadata"),
        "credential-test" => (key_url, "API key and request metadata (no project media)"),
        _ => return Err("Unknown cloud operation".into()),
    };
    let permission = get_permission(&db.database, &project_id, &provider).await?;
    if !permission.enabled { return Err("Cloud provider is disabled for this project. Enable it in Project privacy.".into()); }
    // No request, including a credential test, may run without a native permit.
    if permission.remind {
        let message = format!("{payload} will be sent to {destination}. The provider may retain data and charge for usage under its own terms. Continue?");
        let accepted = tauri::async_runtime::spawn_blocking(move || {
            app.dialog().message(message).title("Confirm cloud access")
                .kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show()
        }).await.map_err(|_| "Privacy confirmation failed".to_string())?;
        if !accepted { return Err("Cloud access cancelled".into()); }
    }
    let mut active = state.0.lock().await;
    register_operation(&db.database, &mut active, project_id, provider, purpose, permission).await
}

async fn register_operation(
    db: &DatabaseConnection, active: &mut ActivePermissions,
    project_id: String, provider: String, purpose: String, permission: ProjectPermission,
) -> Result<String, String> {
    if !permission.enabled || get_permission(db, &project_id, &provider).await? != permission {
        return Err("Cloud permission changed. Start again.".into());
    }
    let _ = available_key(active,&provider)?;
    active.cloud.retain(|_, op| {
        if op.expires <= Instant::now() { op.cancel.cancel(); false } else { !op.cancel.is_cancelled() }
    });
    if active.cloud.len() >= 128 { return Err("Too many cloud operations".into()); }
    let token = uuid::Uuid::new_v4().to_string();
    active.cloud.insert(token.clone(), Operation {
        project_id, provider, purpose, permission, cancel: CancellationToken::new(),
        expires: Instant::now() + Duration::from_secs(7200), used: false,
    });
    Ok(token)
}

#[tauri::command]
pub async fn finish_cloud_operation(state: State<'_, PrivacyState>, token: String) -> Result<(), String> {
    if let Some(op) = state.0.lock().await.cloud.remove(&token) { op.cancel.cancel(); }
    Ok(())
}

async fn acquire(
    db: &DatabaseConnection, active: &mut ActivePermissions, token: &str, purpose: &str,
) -> Result<(Operation, String), String> {
    let op = active.cloud.get(token).cloned().ok_or("Cloud operation is not authorized")?;
    if op.purpose != purpose || op.cancel.is_cancelled() || op.expires <= Instant::now() ||
        get_permission(db, &op.project_id, &op.provider).await? != op.permission {
        return Err("Cloud operation is not authorized or permission changed".into());
    }
    let key = available_key(active,&op.provider)?;
    if purpose == "credential-test" {
        if op.used { return Err("Credential-test permit has already been used".into()); }
        active.cloud.get_mut(token).ok_or("Cloud operation unavailable")?.used = true;
    }
    Ok((op, key))
}

fn client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .https_only(true).redirect(reqwest::redirect::Policy::none())
        .referer(false).timeout(Duration::from_secs(300))
        .build().map_err(|_| "Could not initialize cloud HTTP client".into())
}

fn header(request: &Request<'_>, name: &str) -> Result<String, String> {
    request.headers().get(name).and_then(|v| v.to_str().ok()).map(str::to_owned)
        .ok_or_else(|| format!("Missing or invalid {name}"))
}

fn allowed_model(provider: &str, model: &str) -> bool {
    matches!((provider, model),
        ("groq", "whisper-large-v3-turbo" | "whisper-large-v3") |
        ("openrouter", "openai/whisper-large-v3-turbo"))
}

#[tauri::command]
pub async fn cloud_transcribe_chunk(
    db: State<'_, LocalDb>, state: State<'_, PrivacyState>, request: Request<'_>,
) -> Result<serde_json::Value, String> {
    let token = header(&request, "x-clipper-cloud-token")?;
    let model = header(&request, "x-clipper-cloud-model")?;
    let InvokeBody::Raw(audio) = request.body() else { return Err("Expected raw audio".into()); };
    if audio.is_empty() || audio.len() > MAX_AUDIO { return Err("Invalid cloud audio size".into()); }
    let (op, api_key) = {
        let mut active = state.0.lock().await;
        acquire(&db.database, &mut active, &token, "transcription").await?
    };
    if !allowed_model(&op.provider, &model) { return Err("Model is not allowed for this provider".into()); }
    let (url, _) = endpoints(&op.provider)?;
    let part = Part::bytes(audio.clone()).file_name("transcribe-audio.mp3").mime_str("audio/mpeg")
        .map_err(|_| "Invalid audio MIME type")?;
    let form = Form::new().part("file", part).text("model", model)
        .text("response_format", "verbose_json").text("timestamp_granularities[]", "word");
    let request = client()?.post(url).bearer_auth(api_key).multipart(form);
    tokio::select! {
        biased;
        _ = op.cancel.cancelled() => Err("Cloud operation cancelled".into()),
        result = async {
            let mut response = request.send().await.map_err(|_| "Cloud request failed".to_string())?;
            if !response.status().is_success() {
                return Err(format!("Cloud request failed (HTTP {})", response.status().as_u16()));
            }
            let mut body = Vec::new();
            while let Some(chunk) = response.chunk().await.map_err(|_| "Cloud response failed".to_string())? {
                if body.len() + chunk.len() > MAX_RESPONSE { return Err("Cloud response too large".into()); }
                body.extend_from_slice(&chunk);
            }
            serde_json::from_slice(&body).map_err(|_| "Invalid cloud response".into())
        } => result,
    }
}

#[tauri::command]
pub async fn cloud_validate_key(
    db: State<'_, LocalDb>, state: State<'_, PrivacyState>, token: String,
) -> Result<bool, String> {
    let (op, api_key) = {
        let mut active = state.0.lock().await;
        acquire(&db.database, &mut active, &token, "credential-test").await?
    };
    let (_, url) = endpoints(&op.provider)?;
    let request = client()?.get(url).bearer_auth(api_key);
    tokio::select! {
        biased;
        _ = op.cancel.cancelled() => Err("Cloud operation cancelled".into()),
        result = request.send() => result.map(|r| r.status().is_success()).map_err(|_| "Credential test failed".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::repository::RecordRepository;
    #[tokio::test]
    async fn native_permits_are_project_provider_purpose_and_revision_bound() {
        let path = std::env::temp_dir().join(format!("cloud-privacy-{}.sqlite3", uuid::Uuid::new_v4()));
        let db = crate::storage::database::connect_database_at_path(path.clone()).await.unwrap();
        super::super::seed_test_project(&db.database, "p1").await;
        super::super::seed_test_project(&db.database, "p2").await;
        let mut active = ActivePermissions::default();
        active.keys.insert("groq".into(), "test-key".into());
        let permission = ProjectPermission { enabled: true, remind: true, revision: "r1".into() };
        RecordRepository::put(&db.database, super::super::NAMESPACE.into(), "p1:groq".into(), Some("p1".into()), serde_json::to_value(&permission).unwrap()).await.unwrap();
        assert!(register_operation(&db.database, &mut active, "p2".into(), "groq".into(), "transcription".into(), permission.clone()).await.is_err());
        assert!(register_operation(&db.database, &mut active, "p1".into(), "openrouter".into(), "transcription".into(), permission.clone()).await.is_err());
        let token = register_operation(&db.database, &mut active, "p1".into(), "groq".into(), "transcription".into(), permission).await.unwrap();
        assert!(acquire(&db.database, &mut active, "forged", "transcription").await.is_err());
        assert!(acquire(&db.database, &mut active, &token, "credential-test").await.is_err());
        let (op, _) = acquire(&db.database, &mut active, &token, "transcription").await.unwrap();
        active.revoke("p1", "groq");
        assert!(op.cancel.is_cancelled());
        assert!(acquire(&db.database, &mut active, &token, "transcription").await.is_err());
        db.database.close().await.unwrap();
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn endpoint_and_model_allowlist() {
        assert!(endpoints("https://elsewhere.invalid").is_err());
        assert!(allowed_model("groq", "whisper-large-v3-turbo"));
        assert!(!allowed_model("groq", "openai/whisper-large-v3-turbo"));
        assert!(!allowed_model("openrouter", "other"));
    }
}
