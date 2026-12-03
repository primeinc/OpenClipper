//! Native consent authority for project-scoped external access.
pub mod cloud;
mod media_source;
mod credentials;
pub mod external_links;
pub mod publish;
use std::{collections::{HashMap, HashSet}, sync::{atomic::{AtomicBool, AtomicU64, Ordering}, Arc, Weak, OnceLock}};
use sea_orm::{ConnectionTrait, DatabaseConnection, DatabaseTransaction, SqliteTransactionMode, TransactionOptions, TransactionTrait};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use crate::storage::{database::LocalDb, repository::{ProjectRepository, RecordRepository}};
use crate::storage::migrator::m002_shared_workspace::SHARED_WORKSPACE_OWNER_ID;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

// Odd epoch = allowed. Every state transition invalidates existing download permits.
static MODEL_DOWNLOAD_EPOCH: AtomicU64 = AtomicU64::new(0);
// Shared by every native dialog reachable from a renderer command.
static NATIVE_DIALOG_SLOTS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
pub(crate) fn native_dialog_slots() -> Arc<tokio::sync::Semaphore> {
    NATIVE_DIALOG_SLOTS.get_or_init(||Arc::new(tokio::sync::Semaphore::new(2))).clone()
}
#[derive(Clone, Copy)]
pub struct ModelDownloadPermit(u64);

#[tauri::command]
pub fn get_model_downloads_allowed() -> bool {
    MODEL_DOWNLOAD_EPOCH.load(Ordering::Acquire) % 2 == 1
}

#[tauri::command]
pub async fn set_model_downloads_allowed(app: AppHandle, allowed: bool) -> Result<(), String> {
    let previous = MODEL_DOWNLOAD_EPOCH.load(Ordering::Acquire);
    if allowed {
        let accepted = tauri::async_runtime::spawn_blocking(move || {
            app.dialog().message("Allow explicit public model downloads for this session? The model CDN receives your IP address and requested model filename. No project media is uploaded. You can disable downloads in Settings.")
                .title("Model download privacy").kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancel).blocking_show()
        }).await.map_err(|_| "Privacy confirmation failed".to_string())?;
        if !accepted { return Err("Model download permission cancelled".into()); }
        let next = if previous % 2 == 1 { previous + 2 } else { previous + 1 };
        MODEL_DOWNLOAD_EPOCH.compare_exchange(previous, next, Ordering::AcqRel, Ordering::Acquire)
            .map_err(|_| "Model permission changed during confirmation; review Settings again.".to_string())?;
    } else {
        change_model_download_permission(false);
    }
    Ok(())
}
fn change_model_download_permission(allowed: bool) {
    advance_permission_epoch(&MODEL_DOWNLOAD_EPOCH, allowed);
}

// Keep the declared Rust 1.91 minimum rather than depending on the recently
// renamed atomic update method. Every transition invalidates old permits.
fn advance_permission_epoch(epoch: &AtomicU64, allowed: bool) {
    let mut old = epoch.load(Ordering::Acquire);
    loop {
        let next = old.wrapping_add(if old % 2 == u64::from(allowed) { 2 } else { 1 });
        match epoch.compare_exchange_weak(old, next, Ordering::AcqRel, Ordering::Acquire) {
            Ok(_) => return,
            Err(actual) => old = actual,
        }
    }
}

pub fn begin_model_download() -> Result<ModelDownloadPermit, String> {
    let permit = ModelDownloadPermit(MODEL_DOWNLOAD_EPOCH.load(Ordering::Acquire));
    require_model_downloads(permit)?;
    Ok(permit)
}

pub fn require_model_downloads(permit: ModelDownloadPermit) -> Result<(), String> {
    if permit.0 % 2 == 1 && permit.0 == MODEL_DOWNLOAD_EPOCH.load(Ordering::Acquire) {
        Ok(())
    } else {
        Err("Model downloads are disabled or permission changed. Enable explicit model downloads in Settings and retry.".into())
    }
}

const NAMESPACE: &str = "privacy-project-provider-v1";
pub fn is_reserved_namespace(namespace: &str) -> bool { namespace == NAMESPACE }
pub async fn delete_project_and_permissions(db: &DatabaseConnection, state: &PrivacyState, project_id: &str, owner_id: &str) -> Result<(), String> {
    let mut active = state.0.lock().await;
    for provider in ["mcp", "youtube", "groq", "openrouter", "youtube-publish", "x-publish"] {
        active.revoke(project_id, provider);
        RecordRepository::delete(db, NAMESPACE.into(), key(project_id, provider)?)
            .await.map_err(|e| e.to_string())?;
    }
    ProjectRepository::delete(db, project_id, owner_id).await.map_err(|e| e.to_string())
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProjectPermission {
    pub enabled: bool,
    pub remind: bool,
    revision: String,
}

impl Default for ProjectPermission {
    fn default() -> Self {
        Self { enabled: false, remind: true, revision: String::new() }
    }
}

fn key(project_id: &str, provider: &str) -> Result<String, String> {
    if project_id.is_empty() || project_id.len() > 160 ||
        !project_id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')) ||
        !matches!(provider, "mcp" | "youtube" | "groq" | "openrouter" | "youtube-publish" | "x-publish") {
        return Err("Invalid project or provider".into());
    }
    Ok(format!("{project_id}:{provider}"))
}

pub async fn get_permission(db: &impl ConnectionTrait, project_id: &str, provider: &str) -> Result<ProjectPermission, String> {
    let raw = RecordRepository::get(db, NAMESPACE.into(), key(project_id, provider)?)
        .await.map_err(|e| e.to_string())?;
    Ok(raw.and_then(|v| serde_json::from_value::<ProjectPermission>(v).ok())
        .filter(|p| !p.revision.is_empty())
        .map(|mut p| { if !p.enabled { p.remind = true; } p })
        .unwrap_or_default())
}

pub async fn require_mcp(db: &impl ConnectionTrait, project_id: &str) -> Result<ProjectPermission, String> {
    let permission = get_permission(db, project_id, "mcp").await?;
    if permission.enabled { Ok(permission) }
    else { Err("MCP access is disabled for this project. Enable it in Project privacy.".into()) }
}

// The separate stdio process shares SQLite, not the desktop's in-memory state.
// Recheck the exact revision, not just the boolean (revoke/re-enable invalidates it).
pub async fn check_mcp_revision(db: &impl ConnectionTrait, project_id: &str, expected: &ProjectPermission) -> Result<(), String> {
    if require_mcp(db, project_id).await? != *expected {
        return Err("MCP permission changed during operation".into());
    }
    Ok(())
}

pub async fn begin_mcp_write(db: &DatabaseConnection) -> Result<DatabaseTransaction, String> {
    // Acquire SQLite's writer lock before reading the grant or export ownership.
    // Revocation either commits first (operation denied), or this write commits
    // first (operation was still authorized). Never use a stale read snapshot.
    db.begin_with_options(TransactionOptions {
        sqlite_transaction_mode: Some(SqliteTransactionMode::Immediate),
        ..Default::default()
    }).await.map_err(|e| e.to_string())
}

// Untrusted renderer metadata must not create extra lines, direction overrides,
// or arbitrarily large text in a trusted native consent prompt.
pub(super) fn dialog_field(value: &str, max_chars: usize) -> String {
    let mut result = String::new();
    for (i, c) in value.chars().enumerate() {
        if i == max_chars {
            result.push_str(" [truncated]");
            break;
        }
        if c.is_control() || matches!(c, '\u{00ad}' | '\u{061c}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}') {
            result.push_str(&format!("\\u{{{:04x}}}", c as u32));
        } else if c == '"' || c == '\\' {
            result.push('\\');
            result.push(c);
        } else {
            result.push(c);
        }
    }
    result
}

async fn persist_permission(db: &impl ConnectionTrait, project_id: &str, provider: &str, previous: &ProjectPermission, permission: &ProjectPermission) -> Result<(), String> {
    let exists = ProjectRepository::get(db, project_id, SHARED_WORKSPACE_OWNER_ID).await
        .map_err(|e| e.to_string())?.is_some();
    if permission.enabled && !exists { return Err("Project unavailable".into()); }
    // A disabled record has no FK to a row that may have moved or disappeared.
    // Existing grants must always be revoked; unknown IDs cannot create tombstones.
    // Explicit project deletion still removes all the project's grant keys.
    if exists || !previous.revision.is_empty() {
        let owner = if permission.enabled { Some(project_id.to_owned()) } else { None };
        RecordRepository::put(db, NAMESPACE.into(), key(project_id, provider)?, owner,
            serde_json::to_value(permission).map_err(|e| e.to_string())?)
            .await.map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Default)]
pub struct PrivacyState(tokio::sync::Mutex<ActivePermissions>, AtomicBool);

#[derive(Default)]
struct ActivePermissions {
    youtube: HashMap<String, Vec<Weak<AtomicBool>>>,
    cloud: HashMap<String, cloud::Operation>,
    preparations: HashMap<String, cloud::Preparation>,
    cloud_sources: HashMap<(String,String),media_source::Identity>,
    keys: HashMap<String, String>,
    credential_revisions: HashMap<String, u64>,
    blocked_credentials: HashSet<String>,
    publishes: HashMap<(String,String), publish::PublishJob>,
}

impl ActivePermissions {
    fn cancel_cloud(&mut self,token:&str){
        if let Some(preparation)=self.preparations.remove(token){preparation.cancelled.store(true,Ordering::Release);}
        if let Some(op)=self.cloud.remove(token){op.cancel.cancel();}
    }
    fn revoke(&mut self, project_id: &str, provider: &str) {
        if let Ok(key) = key(project_id, provider) {
            if let Some(jobs) = self.youtube.remove(&key) {
                for job in jobs.into_iter().filter_map(|w| w.upgrade()) {
                    job.store(true, Ordering::Release);
                }
            }
        }
        self.cloud_sources.remove(&(project_id.to_owned(),provider.to_owned()));
        self.preparations.retain(|_,p|{let remove=p.project_id==project_id&&p.provider==provider;if remove{p.cancelled.store(true,Ordering::Release);} !remove});
        for job in self.publishes.values() { if job.project_id == project_id && job.provider == provider { job.cancel.cancel(); } }
        self.cloud.retain(|_, op| {
            let remove = op.project_id == project_id && op.provider == provider;
            if remove { op.cancel.cancel(); }
            !remove
        });
    }
    fn revoke_provider(&mut self, provider: &str) {
        self.cloud_sources.retain(|(_,p),_|p!=provider);
        self.preparations.retain(|_,p|{if p.provider==provider{p.cancelled.store(true,Ordering::Release);false}else{true}});
        for job in self.publishes.values() { if job.provider == provider { job.cancel.cancel(); } }
        self.cloud.retain(|_, op| {
            if op.provider == provider { op.cancel.cancel(); false } else { true }
        });
    }
}

#[tauri::command]
pub async fn get_project_privacy(
    db: State<'_, LocalDb>, project_id: String, provider: String,
) -> Result<ProjectPermission, String> {
    get_permission(&db.database, &project_id, &provider).await
}

#[tauri::command]
pub async fn set_project_privacy(
    app: AppHandle, db: State<'_, LocalDb>, state: State<'_, PrivacyState>,
    project_id: String, provider: String, enabled: bool, remind: bool,
) -> Result<ProjectPermission, String> {
    key(&project_id, &provider)?;
    let previous = get_permission(&db.database, &project_id, &provider).await?;
    // Native confirmation guards the policy transition itself, not just the
    // eventual operation. An IPC caller cannot silently opt a project in.
    if enabled && (!previous.enabled || (previous.remind && !remind && provider != "mcp")) {
        let project = ProjectRepository::get(&db.database, &project_id, SHARED_WORKSPACE_OWNER_ID)
            .await.map_err(|e| e.to_string())?
            .ok_or("Project unavailable")?;
        let name = dialog_field(project["name"].as_str().unwrap_or("Unnamed project"), 120);
        let description = match provider.as_str() {
            "groq" => "Groq (api.groq.com): sends selected audio and credentials.",
            "openrouter" => "OpenRouter (openrouter.ai): sends selected audio and credentials; audio may be routed to downstream model providers.",
            "youtube" => "YouTube and Google video servers: sends a requested video ID and network metadata.",
            "youtube-publish" => "Google YouTube Data API: sends the selected rendered export, approved metadata and user access token directly to Google.",
            "x-publish" => "X API: sends the selected rendered export, approved post text and user access token directly to X.",
            "mcp" => "Local MCP clients: can read transcripts and exports, modify clip metadata, and independently share data.",
            _ => return Err("Unknown provider".into()),
        };
        let action = if previous.enabled { "Stop reminding before each operation with this provider" } else { "Enable optional access" };
        let message = format!("{action}?\n\nProject: \"{name}\" ({project_id})\n\n{description}\n\nYou can revoke access in Project privacy.");
        let accepted = tauri::async_runtime::spawn_blocking(move || {
            app.dialog().message(message).title("Project privacy")
                .kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show()
        }).await.map_err(|_| "Privacy confirmation failed".to_string())?;
        if !accepted { return Err("Privacy change cancelled".into()); }
    }
    let mut active = state.0.lock().await;
    if get_permission(&db.database, &project_id, &provider).await? != previous {
        return Err("Project privacy changed. Try again.".into());
    }
    if enabled {
        let project = ProjectRepository::get(&db.database, &project_id, SHARED_WORKSPACE_OWNER_ID)
            .await.map_err(|e| e.to_string())?;
        if project.as_ref().and_then(|p| p["projectType"].as_str()) != Some("clipper") {
            return Err("Project unavailable".into());
        }
    }
    let permission = ProjectPermission {
        enabled,
        remind: !enabled || !previous.enabled || provider == "mcp" || remind,
        revision: uuid::Uuid::new_v4().to_string(),
    };
    persist_permission(&db.database, &project_id, &provider, &previous, &permission).await?;
    active.revoke(&project_id, &provider);
    Ok(permission)
}

pub async fn authorize_youtube(app: &AppHandle, project_id: &str, cancelled: &Arc<AtomicBool>) -> Result<(), String> {
    let db = app.state::<LocalDb>();
    let state = app.state::<PrivacyState>();
    let permission = get_permission(&db.database, project_id, "youtube").await?;
    if !permission.enabled {
        return Err("YouTube access is disabled for this project. Enable it in Project privacy.".into());
    }
    if permission.remind {
        let app = app.clone();
        let accepted = tauri::async_runtime::spawn_blocking(move || {
            app.dialog().message("This import connects to YouTube / Google video servers and sends the requested video ID, your IP address and normal request metadata. Video data is downloaded to your device. Continue?")
                .title("YouTube privacy confirmation").kind(MessageDialogKind::Warning)
                .buttons(MessageDialogButtons::OkCancel).blocking_show()
        }).await.map_err(|e| e.to_string())?;
        if !accepted { return Err("YouTube import cancelled.".into()); }
    }
    let mut active = state.0.lock().await;
    if cancelled.load(Ordering::Acquire) || get_permission(&db.database, project_id, "youtube").await? != permission {
        return Err("YouTube permission changed or import was cancelled.".into());
    }
    let jobs = active.youtube.entry(key(project_id, "youtube")?).or_default();
    jobs.retain(|w| w.strong_count() > 0);
    jobs.push(Arc::downgrade(cancelled));
    Ok(())
}

#[cfg(test)]
async fn seed_test_project(db: &DatabaseConnection, id: &str) {
    ProjectRepository::put(db, SHARED_WORKSPACE_OWNER_ID, serde_json::json!({
        "id": id, "name": id, "projectType": "clipper"
    })).await.unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn model_download_opt_in_and_revocation() {
        change_model_download_permission(false);
        assert!(begin_model_download().is_err());
        change_model_download_permission(true);
        let permit = begin_model_download().unwrap();
        assert!(require_model_downloads(permit).is_ok());
        change_model_download_permission(false);
        change_model_download_permission(true);
        assert!(require_model_downloads(permit).is_err());
        change_model_download_permission(false);
    }
    #[test]
    fn defaults_and_provider_scope() {
        assert!(!ProjectPermission::default().enabled);
        assert!(ProjectPermission::default().remind);
        assert_ne!(key("project-a", "mcp").unwrap(), key("project-a", "youtube").unwrap());
        assert_ne!(key("project-a", "mcp").unwrap(), key("project-b", "mcp").unwrap());
        for invalid in ["", "../outside", "a:b", "a/b", "a\\b"] { assert!(key(invalid, "mcp").is_err()); }
        assert!(key("project-a", "other").is_err());
    }

    #[tokio::test]
    async fn privacy_disabled_revision_invalidates_stale_enable() {
        let path = std::env::temp_dir().join(format!("privacy-revision-{}.sqlite3", uuid::Uuid::new_v4()));
        let db = crate::storage::database::connect_database_at_path(path.clone()).await.unwrap();
        seed_test_project(&db.database, "project-a").await;
        let previous = get_permission(&db.database, "project-a", "groq").await.unwrap();
        let revoked = ProjectPermission { enabled: false, remind: false, revision: "revoked".into() };
        RecordRepository::put(&db.database, NAMESPACE.into(), key("project-a", "groq").unwrap(), Some("project-a".into()), serde_json::to_value(revoked).unwrap()).await.unwrap();
        let current = get_permission(&db.database, "project-a", "groq").await.unwrap();
        assert!(!current.enabled && current.remind);
        assert_ne!(previous, current);
        assert_eq!(current.revision, "revoked");
        db.database.close().await.unwrap();
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn privacy_dialog_metadata_is_single_line_and_bounded() {
        let malicious = "A\n\r\u{202e}Confirm elsewhere\u{2066}\"";
        let shown = dialog_field(malicious, 120);
        assert!(!shown.contains('\n') && !shown.contains('\r') && !shown.contains('\u{202e}') && !shown.contains('\u{2066}'));
        assert!(shown.contains("\\u{000a}") && shown.contains("\\u{202e}") && shown.contains("\\\""));
        assert_eq!(dialog_field("normal name", 120), "normal name");
        assert_eq!(dialog_field("123456", 4), "1234 [truncated]");
    }

    #[tokio::test]
    async fn privacy_revoke_survives_unavailable_project() {
        let path = std::env::temp_dir().join(format!("privacy-revoke-{}.sqlite3", uuid::Uuid::new_v4()));
        let db = crate::storage::database::connect_database_at_path(path.clone()).await.unwrap();
        seed_test_project(&db.database, "project-a").await;
        let enabled = ProjectPermission { enabled: true, remind: true, revision: "r1".into() };
        let revoked = ProjectPermission { enabled: false, remind: true, revision: "r2".into() };
        persist_permission(&db.database, "project-a", "mcp", &ProjectPermission::default(), &enabled).await.unwrap();
        let previous = require_mcp(&db.database, "project-a").await.unwrap();
        // Move the row out of the shared workspace without removing the grant.
        use sea_orm::{DbBackend, Statement};
        db.database.execute_raw(Statement::from_string(DbBackend::Sqlite,
            "UPDATE local_projects SET owner_id = 'other-owner' WHERE id = 'project-a'")).await.unwrap();
        assert!(ProjectRepository::get(&db.database, "project-a", SHARED_WORKSPACE_OWNER_ID).await.unwrap().is_none());
        persist_permission(&db.database, "project-a", "mcp", &previous, &revoked).await.unwrap();
        seed_test_project(&db.database, "project-a").await;
        assert!(!get_permission(&db.database, "project-a", "mcp").await.unwrap().enabled);
        assert!(check_mcp_revision(&db.database, "project-a", &previous).await.is_err());
        // Old grant remains invalid even when access is later re-enabled.
        let enabled2 = ProjectPermission { enabled: true, remind: true, revision: "r3".into() };
        persist_permission(&db.database, "project-a", "mcp", &revoked, &enabled2).await.unwrap();
        assert!(check_mcp_revision(&db.database, "project-a", &previous).await.is_err());
        let tx = begin_mcp_write(&db.database).await.unwrap();
        assert_eq!(require_mcp(&tx, "project-a").await.unwrap(), enabled2);
        tx.commit().await.unwrap();
        db.database.close().await.unwrap();
        let _ = std::fs::remove_file(path);
    }

    #[tokio::test]
    async fn permission_does_not_inherit_between_projects_or_providers() {
        let path = std::env::temp_dir().join(format!("privacy-{}.sqlite3", uuid::Uuid::new_v4()));
        let db = crate::storage::database::connect_database_at_path(path.clone()).await.unwrap();
        seed_test_project(&db.database, "project-a").await;
        seed_test_project(&db.database, "project-b").await;
        let permission = ProjectPermission { enabled: true, remind: true, revision: "test".into() };
        RecordRepository::put(&db.database, NAMESPACE.into(), key("project-a", "mcp").unwrap(), Some("project-a".into()), serde_json::to_value(permission).unwrap()).await.unwrap();
        assert!(require_mcp(&db.database, "project-a").await.is_ok());
        assert!(require_mcp(&db.database, "project-b").await.is_err());
        assert!(!get_permission(&db.database, "project-a", "youtube").await.unwrap().enabled);
        RecordRepository::delete(&db.database, NAMESPACE.into(), key("project-a", "mcp").unwrap()).await.unwrap();
        assert!(require_mcp(&db.database, "project-a").await.is_err());
        db.database.close().await.unwrap();
        let _ = std::fs::remove_file(path);
    }
}
