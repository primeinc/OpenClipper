//! The renderer cannot make remote HTTP requests. All supported cloud operations
//! enter here using a short-lived, project/provider/purpose-bound native permit.
use super::{get_permission, ActivePermissions, PrivacyState, ProjectPermission, credentials};
use crate::storage::database::LocalDb;
use serde::{Deserialize,Serialize};
use sea_orm::DatabaseConnection;
use std::time::{Duration, Instant};
use tauri::{AppHandle, State};
use std::{fs::File, io::{BufReader, Cursor}, path::Path, sync::{Arc, Mutex, OnceLock, atomic::{AtomicBool, Ordering}}};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio_util::sync::CancellationToken;
use reqwest::multipart::{Form, Part};

const MAX_AUDIO: usize = 25 * 1024 * 1024;
const MAX_RESPONSE: usize = 16 * 1024 * 1024;
const SAMPLE_RATE: u32 = 16_000;
const CHUNK_SAMPLES: u32 = SAMPLE_RATE * 300;
// Cloud preparation only; local editing and rendering have no artificial size ceiling.
const MAX_CLOUD_SOURCE_BYTES: u64 = 64 * 1024 * 1024 * 1024;
fn cloud_source_size_allowed(bytes:u64)->bool {bytes>0 && bytes<=MAX_CLOUD_SOURCE_BYTES}
fn validate_cloud_source_size(path:&Path)->Result<(),String> {
    let bytes=std::fs::metadata(path).map_err(|e|e.to_string())?.len();
    if !cloud_source_size_allowed(bytes){return Err("Cloud source is empty or exceeds the 64 GiB preparation limit. Trim locally before uploading.".into());}
    Ok(())
}
static ISOLATION_SLOT: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();
static SNAPSHOT_SLOTS: OnceLock<Arc<tokio::sync::Semaphore>> = OnceLock::new();

// Native owns the authorized file handle, sample boundaries and upload bytes.
// The renderer cannot substitute a path or an arbitrary payload after consent.
struct CloudAudio {
    reader: hound::WavReader<BufReader<File>>,
    total: u32,
    next: u32,
    _private_directory: Option<tempfile::TempDir>,
}

impl CloudAudio {
    fn open_native(path:&Path,private_directory:Option<tempfile::TempDir>)->Result<Self,String>{
        let file=File::open(path).map_err(|_|"Native prepared audio is unavailable")?;
        let reader = hound::WavReader::new(BufReader::new(file)).map_err(|_| "Invalid project WAV")?;
        let spec = reader.spec();
        if spec.channels != 1 || spec.sample_rate != SAMPLE_RATE || spec.bits_per_sample != 16 || spec.sample_format != hound::SampleFormat::Int {
            return Err("Expected mono 16 kHz PCM16 project audio".into());
        }
        let total = reader.duration();
        if total == 0 { return Err("Project audio is empty".into()); }
        Ok(Self {reader,total,next:0,_private_directory:private_directory})
    }
    fn chunk_count(&self) -> u32 { self.total.div_ceil(CHUNK_SAMPLES) }
    fn read_chunk(&mut self, index:u32, cancel:&CancellationToken) -> Result<(Vec<u8>, f64),String> {
        if index != self.next || index >= self.chunk_count() { return Err("Audio chunk is not authorized or is out of order".into()); }
        let start = index * CHUNK_SAMPLES;
        let count = CHUNK_SAMPLES.min(self.total-start);
        let mut output = Cursor::new(Vec::with_capacity(count as usize * 2 + 64));
        let mut writer = hound::WavWriter::new(&mut output,self.reader.spec()).map_err(|_| "Could not prepare WAV")?;
        let mut samples = self.reader.samples::<i16>();
        for i in 0..count {
            if i % 4096 == 0 && cancel.is_cancelled() { return Err("Cloud operation cancelled".into()); }
            let sample = samples.next().ok_or("Truncated project audio")?.map_err(|_| "Invalid project audio sample")?;
            writer.write_sample(sample).map_err(|_| "Could not prepare WAV")?;
        }
        writer.finalize().map_err(|_| "Could not finalize WAV")?;
        let bytes = output.into_inner();
        if bytes.len() > MAX_AUDIO { return Err("Cloud audio chunk exceeds size limit".into()); }
        self.next += 1;
        Ok((bytes, f64::from(start)/f64::from(SAMPLE_RATE)))
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OperationGrant { token: String, chunk_count: u32 }

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioResponse { response: serde_json::Value, start_sec:f64 }


#[derive(Clone)]
pub(super) struct Operation {
    pub(super) project_id: String,
    pub(super) provider: String,
    pub(super) cancel: CancellationToken,
    purpose: String,
    permission: ProjectPermission,
    expires: Instant,
    used: bool,
    audio: Option<Arc<Mutex<CloudAudio>>>,
}

// Native-generated cancellation handle reserved before blocking preparation.
// Reservation alone does not authorize a provider request.
#[derive(Clone)]
pub(super) struct Preparation {
    pub(super) project_id: String,
    pub(super) provider: String,
    pub(super) cancelled: Arc<AtomicBool>,
    purpose: String,
    permission: ProjectPermission,
    credential_revision: u64,
    expires: Instant,
    claimed: bool,
}
impl Preparation {
    fn check(&self) -> Result<(),String> {
        if self.cancelled.load(Ordering::Acquire)||self.expires<=Instant::now(){Err("Cloud preparation cancelled or expired".into())}else{Ok(())}
    }
}
async fn reserve_preparation(db:&DatabaseConnection,active:&mut ActivePermissions,project_id:String,provider:String,purpose:String)->Result<String,String>{
    endpoints(&provider)?;
    if !matches!(purpose.as_str(),"transcription"|"credential-test"){return Err("Unknown cloud operation".into());}
    let permission=get_permission(db,&project_id,&provider).await?;
    if !permission.enabled{return Err("Cloud provider is disabled for this project. Enable it in Project privacy.".into());}
    let _=available_key(active,&provider)?;
    active.preparations.retain(|_,p| {
        if p.check().is_err(){p.cancelled.store(true,Ordering::Release);false}else{true}
    });
    active.cloud.retain(|_,op| {
        if op.expires<=Instant::now(){op.cancel.cancel();false}else{!op.cancel.is_cancelled()}
    });
    if active.preparations.len()+active.cloud.len()>=128{return Err("Too many cloud operations".into());}
    let token=uuid::Uuid::new_v4().to_string();
    let credential_revision=*active.credential_revisions.get(&provider).unwrap_or(&0);
    active.preparations.insert(token.clone(),Preparation{project_id,provider,purpose,permission,credential_revision,
        cancelled:Arc::new(AtomicBool::new(false)),expires:Instant::now()+Duration::from_secs(7200),claimed:false});
    Ok(token)
}
// One bounded maintenance worker for the desktop process, not one two-hour
// sleeper per permit. Also expires private snapshots during native dialogs.
fn ensure_expiry_sweeper(app: &AppHandle, state: &PrivacyState) {
    if state.1.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire).is_ok() {
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            use tauri::Manager;
            loop {
                tokio::time::sleep(Duration::from_secs(30)).await;
                let state = app.state::<PrivacyState>();
                let mut active = state.0.lock().await;
                let now = Instant::now();
                active.preparations.retain(|_, p| {
                    if p.expires<=now || p.cancelled.load(Ordering::Acquire) {
                        p.cancelled.store(true, Ordering::Release);
                        false
                    } else { true }
                });
                active.cloud.retain(|_, op| {
                    if op.expires<=now || op.cancel.is_cancelled() {
                        op.cancel.cancel();
                        false
                    } else { true }
                });
            }
        });
    }
}

// The semaphore permit is held INSIDE the blocking worker. Timing out the
// async caller does not release capacity until the actual native dialog closes.
// This prevents an attacker from accumulating detached Windows dialogs.
async fn acquire_dialog_worker(preparation: &Preparation) -> Result<tokio::sync::OwnedSemaphorePermit, String> {
    let slots=super::native_dialog_slots();
    let deadline=Instant::now()+Duration::from_secs(300);
    loop {
        preparation.check()?;
        if Instant::now()>=deadline {return Err("Too many unanswered native confirmations".into());}
        match slots.clone().try_acquire_owned() {
            Ok(permit)=>return Ok(permit),
            Err(tokio::sync::TryAcquireError::NoPermits)=>{
                tokio::time::sleep(Duration::from_millis(50)).await;
            },
            Err(_)=>return Err("Native dialog capacity unavailable".into()),
        }
    }
}

fn validate_cloud_source_range(source: &CloudSource) -> Result<(), String> {
    let requested = source.end_sec-source.start_sec;
    let limit = if source.isolate_vocals { 30.0 } else { 600.0 };
    if !source.start_sec.is_finite() || !source.end_sec.is_finite() ||
        source.start_sec<0.0 || requested<=0.0 || requested>limit {
        return Err(if source.isolate_vocals {
            "Cloud vocals isolation range must be 30 seconds or less"
        } else {
            "Cloud transcription range must be 10 minutes or less"
        }.into());
    }
    Ok(())
}

fn claim_preparation(active:&mut ActivePermissions,token:&str)->Result<Preparation,String>{
    let preparation=active.preparations.get_mut(token).ok_or("Cloud preparation is not authorized or was cancelled")?;
    preparation.check()?;
    if preparation.claimed{return Err("Cloud preparation already started".into());}
    preparation.claimed=true;
    Ok(preparation.clone())
}
#[tauri::command]
pub async fn reserve_cloud_operation(app:AppHandle, db:State<'_,LocalDb>,state:State<'_,PrivacyState>,project_id:String,provider:String,purpose:String)->Result<String,String>{
    ensure_expiry_sweeper(&app,&state);
    let mut active=state.0.lock().await;
    reserve_preparation(&db.database,&mut active,project_id,provider,purpose).await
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
        let accepted=super::native_confirm(app,"Remember provider credential",message).await?;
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
#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub struct CloudSource{path:String,start_sec:f64,end_sec:f64,isolate_vocals:bool}
#[tauri::command]
pub async fn begin_cloud_operation(
    app: AppHandle, db: State<'_, LocalDb>, state: State<'_, PrivacyState>,
    token: String, source: Option<CloudSource>,
) -> Result<OperationGrant, String> {
    let preparation={let mut active=state.0.lock().await;claim_preparation(&mut active,&token)?};
    let result=prepare_cloud_operation(app,&db.database,&state,&token,&preparation,source).await;
    if result.is_err(){state.0.lock().await.cancel_cloud(&token);}
    result
}
async fn prepare_cloud_operation(app:AppHandle,db:&DatabaseConnection,state:&PrivacyState,token:&str,preparation:&Preparation,source:Option<CloudSource>)->Result<OperationGrant,String>{
    preparation.check()?;
    let project_id=preparation.project_id.clone();
    let provider=preparation.provider.clone();
    let purpose=preparation.purpose.clone();
    let permission=preparation.permission.clone();
    let (audio_url, key_url) = endpoints(&provider)?;
    let (destination, payload) = match purpose.as_str() {
        "transcription" => (audio_url, "Selected project audio, model choice, API key and request metadata"),
        "credential-test" => (key_url, "API key and request metadata (no project media)"),
        _ => return Err("Unknown cloud operation".into()),
    };
    if get_permission(db,&project_id,&provider).await?!=permission{return Err("Cloud permission changed. Start again.".into());}
    let source_key=(project_id.clone(),provider.clone());
    let credential_revision=preparation.credential_revision;
    {
        let active=state.0.lock().await;
        if *active.credential_revisions.get(&provider).unwrap_or(&0)!=credential_revision{return Err("Credential changed during preparation. Start again.".into());}
        let _=available_key(&active,&provider)?;
    }
    let (audio,identity)=match purpose.as_str(){
        "transcription"=>{
            let source=source.ok_or("Select an original source for native preparation")?;
            // Isolated audio creates several full-length 44.1 kHz buffers,
            // so its native limit is intentionally much smaller.
            validate_cloud_source_range(&source)?;
            let slots=SNAPSHOT_SLOTS.get_or_init(||Arc::new(tokio::sync::Semaphore::new(2))).clone();
            let snapshot_slot=loop {
                preparation.check()?;
                match slots.clone().try_acquire_owned() {
                    Ok(slot)=>break slot,
                    Err(tokio::sync::TryAcquireError::NoPermits)=>tokio::time::sleep(Duration::from_millis(25)).await,
                    Err(_)=>return Err("Cloud source preparation unavailable".into()),
                }
            };
            let source_app=app.clone();let source_project=project_id.clone();let path=source.path.clone();
            let cancelled=preparation.cancelled.clone();
            let media_result=tauri::async_runtime::spawn_blocking(move||{
                // Worker owns this slot until hashing actually returns, even
                // if an interrupted async caller stops awaiting its result.
                let _snapshot_slot=snapshot_slot;
                let path=super::media_source::scoped_source(&source_app,&source_project,&path)?;
                validate_cloud_source_size(&path)?;
                super::media_source::snapshot_cancellable(path,Some(&cancelled))
            }).await.map_err(|e|e.to_string());
            let media=media_result??;
            preparation.check()?;
            let identity=media.identity.clone();
            let approved=state.0.lock().await.cloud_sources.get(&source_key)==Some(&identity);
            if !approved{
                let message=format!("Authorize this exact original source for cloud transcription?\n\nProject: {}\nProvider: {}\nLocal file: {}\nSHA-256: {}\n\nSelected audio ranges from this file may be uploaded under this project's provider grant. A different path or changed bytes requires new source approval even if reminders are off. Verify the original file before accepting.",project_id,provider,super::dialog_field(&identity.path.to_string_lossy(),1024),identity.digest);
                let dialog=app.clone();
                let worker_permit=acquire_dialog_worker(preparation).await?;
                // Stop retaining source bytes on timeout. The background dialog
                // may outlive its caller, but keeps worker capacity until closed.
                let accepted=tokio::time::timeout(Duration::from_secs(300),
                    tauri::async_runtime::spawn_blocking(move||{
                        let _worker_permit=worker_permit;
                        dialog.dialog().message(message).title("Approve cloud source").kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show()
                    })
                ).await.map_err(|_|"Source confirmation timed out")?.map_err(|_|"Source confirmation failed")?;
                if !accepted{return Err("Cloud source approval cancelled".into());}
            }
            preparation.check()?;
            if get_permission(db,&project_id,&provider).await?!=permission{return Err("Cloud permission changed. Start again.".into());}
            // One isolation worker may own heavyweight STFT/ORT buffers.
            // A revoked preparation leaves the bounded wait promptly.
            let isolation_slot=if source.isolate_vocals {
                let slots=ISOLATION_SLOT.get_or_init(||Arc::new(tokio::sync::Semaphore::new(1))).clone();
                let permit=loop {
                    preparation.check()?;
                    match slots.clone().try_acquire_owned() {
                        Ok(permit)=>break permit,
                        Err(tokio::sync::TryAcquireError::NoPermits)=>{
                            tokio::time::sleep(Duration::from_millis(25)).await;
                        },
                        Err(_)=>return Err("Vocals isolation queue unavailable".into()),
                    }
                };
                Some(permit)
            }else{None};
            let prep_app=app.clone();
            let cancelled=preparation.cancelled.clone();
            let audio_result=tauri::async_runtime::spawn_blocking(move||{
                // Keep heavyweight model capacity while the blocking worker
                // runs, not merely while an async future awaits it.
                let _isolation_slot=isolation_slot;
                super::media_source::check_cancelled(Some(&cancelled))?;
                // An anonymous copy is not a lock on the original path. Check
                // the selected path immediately after source consent.
                #[cfg(not(windows))]
                super::media_source::verify_current_identity(&media.identity,Some(&cancelled))?;
                let dir=tempfile::tempdir().map_err(|e|e.to_string())?;
                let wav=dir.path().join("native.wav");
                let name=media.identity.path.file_name().and_then(|s|s.to_str());
                crate::video::ffmpeg::transcription_audio::extract(media.file,name,source.start_sec,source.end_sec,&wav,Some(&cancelled))?;
                let selected=if source.isolate_vocals{
                    let vocals=dir.path().join("vocals.wav");
                    crate::transcription::vocals_isolate::isolate_vocals_to_wav(&prep_app,&wav,&vocals,None,Some(&cancelled))?;
                    super::media_source::check_cancelled(Some(&cancelled))?;
                    // The full mix is more sensitive than the isolated input.
                    // Keep only the vocals file for an authorized upload permit.
                    std::fs::remove_file(&wav)
                        .map_err(|error| format!("Cannot discard raw temporary audio: {error}"))?;
                    vocals
                }else{wav};
                super::media_source::check_cancelled(Some(&cancelled))?;
                CloudAudio::open_native(&selected,Some(dir))
            }).await.map_err(|e|e.to_string());
            let audio=audio_result??;
            (Some(audio),Some(identity))
        }
        "credential-test" if source.is_none()=>(None,None),
        _=>return Err("Invalid cloud audio selection".into()),
    };
    preparation.check()?;
    let chunk_count = audio.as_ref().map(CloudAudio::chunk_count).unwrap_or(0);
    let audio_detail = audio.as_ref().map(|a|format!(" Duration: {:.1} seconds; {} WAV request(s).", f64::from(a.total)/f64::from(SAMPLE_RATE),chunk_count)).unwrap_or_default();
    let routing = if provider=="openrouter" {" OpenRouter may route requests to downstream model providers."} else {""};
    // No request, including a credential test, may run without a native permit.
    if permission.remind {
        let message = format!("{payload} from project {project_id} will be sent to {destination}.{audio_detail}{routing} The provider may retain data and charge for usage under its own terms. Continue?");
        let worker_permit=acquire_dialog_worker(preparation).await?;
        let accepted = tokio::time::timeout(Duration::from_secs(300),
            tauri::async_runtime::spawn_blocking(move || {
                let _worker_permit=worker_permit;
                app.dialog().message(message).title("Confirm cloud access")
                    .kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show()
            })
        ).await.map_err(|_|"Privacy confirmation timed out")?.map_err(|_| "Privacy confirmation failed".to_string())?;
        if !accepted { return Err("Cloud access cancelled".into()); }
    }
    let mut active = state.0.lock().await;
    preparation.check()?;
    if !active.preparations.contains_key(token){return Err("Cloud preparation cancelled".into());}
    if *active.credential_revisions.get(&provider).unwrap_or(&0)!=credential_revision{return Err("Credential changed during preparation. Start again.".into());}
    let token = register_operation(db, &mut active, project_id, provider, purpose, permission, audio, token.to_owned()).await?;
    active.preparations.remove(&token);
    if let Some(identity)=identity{active.cloud_sources.insert(source_key,identity);}
    // A single native sweeper, started before preparation, owns expiry cleanup.
    Ok(OperationGrant {token,chunk_count})
}

async fn register_operation(
    db: &DatabaseConnection, active: &mut ActivePermissions,
    project_id: String, provider: String, purpose: String, permission: ProjectPermission, audio: Option<CloudAudio>, token:String,
) -> Result<String, String> {
    if !permission.enabled || get_permission(db, &project_id, &provider).await? != permission {
        return Err("Cloud permission changed. Start again.".into());
    }
    if (purpose == "transcription") != audio.is_some() { return Err("Cloud source does not match operation purpose".into()); }
    let _ = available_key(active,&provider)?;
    active.cloud.retain(|_, op| {
        if op.expires <= Instant::now() { op.cancel.cancel(); false } else { !op.cancel.is_cancelled() }
    });
    if active.cloud.len() >= 128 || active.cloud.contains_key(&token) { return Err("Too many cloud operations or duplicate token".into()); }
    active.cloud.insert(token.clone(), Operation {
        project_id, provider, purpose, permission, cancel: CancellationToken::new(),
        expires: Instant::now() + Duration::from_secs(7200), used: false,
        audio: audio.map(|a|Arc::new(Mutex::new(a))),
    });
    Ok(token)
}

#[tauri::command]
pub async fn finish_cloud_operation(state: State<'_, PrivacyState>, token: String) -> Result<(), String> {
    state.0.lock().await.cancel_cloud(&token);
    Ok(())
}

async fn acquire(
    db: &DatabaseConnection, active: &mut ActivePermissions, token: &str, purpose: &str,
) -> Result<(Operation, String), String> {
    if active.cloud.get(token).is_some_and(|op|op.expires<=Instant::now()) {
        active.cancel_cloud(token);
        return Err("Cloud operation expired".into());
    }
    let op = active.cloud.get(token).cloned().ok_or("Cloud operation is not authorized")?;
    if op.purpose != purpose || op.cancel.is_cancelled() ||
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

fn allowed_model(provider: &str, model: &str) -> bool {
    matches!((provider, model),
        ("groq", "whisper-large-v3-turbo" | "whisper-large-v3") |
        ("openrouter", "openai/whisper-large-v3-turbo"))
}

#[tauri::command]
pub async fn cloud_transcribe_chunk(
    db: State<'_, LocalDb>, state: State<'_, PrivacyState>, token: String, model: String, chunk_index:u32,
) -> Result<AudioResponse, String> {
    let (op, api_key) = {
        let mut active = state.0.lock().await;
        acquire(&db.database, &mut active, &token, "transcription").await?
    };
    if !allowed_model(&op.provider, &model) { return Err("Model is not allowed for this provider".into()); }
    let source = op.audio.clone().ok_or("Cloud audio is not authorized")?;
    let cancel = op.cancel.clone();
    let read_result = tauri::async_runtime::spawn_blocking(move || {
        source.lock().map_err(|_| "Audio source unavailable".to_string())?.read_chunk(chunk_index,&cancel)
    }).await.map_err(|_| "Audio preparation failed".to_string()).and_then(|value|value);
    let (audio,start_sec) = match read_result {Ok(value)=>value,Err(error)=>{op.cancel.cancel();return Err(error);}};
    if op.expires <= Instant::now() || op.cancel.is_cancelled() { return Err("Cloud operation cancelled or expired".into()); }
    let (url, _) = endpoints(&op.provider)?;
    let part = Part::bytes(audio).file_name("transcribe-audio.wav").mime_str("audio/wav")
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
            let response=serde_json::from_slice(&body).map_err(|_| "Invalid cloud response".to_string())?;
            Ok(AudioResponse {response,start_sec})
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
        assert!(register_operation(&db.database, &mut active, "p2".into(), "groq".into(), "credential-test".into(), permission.clone(),None,uuid::Uuid::new_v4().to_string()).await.is_err());
        assert!(register_operation(&db.database, &mut active, "p1".into(), "openrouter".into(), "credential-test".into(), permission.clone(),None,uuid::Uuid::new_v4().to_string()).await.is_err());
        assert!(register_operation(&db.database, &mut active, "p1".into(), "groq".into(), "transcription".into(), permission.clone(),None,uuid::Uuid::new_v4().to_string()).await.is_err());
        let token = register_operation(&db.database, &mut active, "p1".into(), "groq".into(), "credential-test".into(), permission,None,uuid::Uuid::new_v4().to_string()).await.unwrap();
        let reserved=reserve_preparation(&db.database,&mut active,"p1".into(),"groq".into(),"transcription".into()).await.unwrap();
        assert!(acquire(&db.database,&mut active,&reserved,"transcription").await.is_err(),"Reservation is not an upload permit");
        let preparation=claim_preparation(&mut active,&reserved).unwrap();
        assert!(claim_preparation(&mut active,&reserved).is_err());
        active.cancel_cloud(&reserved);
        assert!(preparation.check().is_err());
        assert!(claim_preparation(&mut active,&reserved).is_err());
        let before_begin=reserve_preparation(&db.database,&mut active,"p1".into(),"groq".into(),"transcription".into()).await.unwrap();
        active.cancel_cloud(&before_begin);
        assert!(claim_preparation(&mut active,&before_begin).is_err());
        let revoke_token=reserve_preparation(&db.database,&mut active,"p1".into(),"groq".into(),"transcription".into()).await.unwrap();
        let revoked=claim_preparation(&mut active,&revoke_token).unwrap();
        assert!(acquire(&db.database, &mut active, "forged", "credential-test").await.is_err());
        assert!(acquire(&db.database, &mut active, &token, "transcription").await.is_err());
        let (op, _) = acquire(&db.database, &mut active, &token, "credential-test").await.unwrap();
        assert!(acquire(&db.database, &mut active, &token, "credential-test").await.is_err());
        active.revoke("p1", "groq");
        assert!(revoked.check().is_err());
        assert!(claim_preparation(&mut active,&revoke_token).is_err());
        assert!(op.cancel.is_cancelled());
        assert!(acquire(&db.database, &mut active, &token, "credential-test").await.is_err());
        // Expiration is not merely a denial. It releases the stored permit.
        // The background task does the same without requiring another command.
        let enabled=ProjectPermission {enabled:true,remind:true,revision:"r2".into()};
        RecordRepository::put(&db.database,super::super::NAMESPACE.into(),"p1:groq".into(),Some("p1".into()),serde_json::to_value(&enabled).unwrap()).await.unwrap();
        let expired_token=register_operation(&db.database,&mut active,"p1".into(),"groq".into(),"credential-test".into(),enabled,None,uuid::Uuid::new_v4().to_string()).await.unwrap();
        active.cloud.get_mut(&expired_token).unwrap().expires=Instant::now()-Duration::from_secs(1);
        assert!(acquire(&db.database,&mut active,&expired_token,"credential-test").await.is_err());
        assert!(!active.cloud.contains_key(&expired_token),"Expired private audio permit remains retained");

        db.database.close().await.unwrap();
        let _ = std::fs::remove_file(path);
    }
    #[test]
    fn native_audio_scope_and_exact_samples() {
        let root=std::env::temp_dir().join(format!("cloud-source-{}",uuid::Uuid::new_v4()));
        let p1=root.join("p1"); let p2=root.join("p2");
        std::fs::create_dir_all(&p1).unwrap(); std::fs::create_dir_all(&p2).unwrap();
        let name=format!("transcribe-audio-{}.wav",uuid::Uuid::new_v4());
        let spec=hound::WavSpec{channels:1,sample_rate:SAMPLE_RATE,bits_per_sample:16,sample_format:hound::SampleFormat::Int};
        let mut writer=hound::WavWriter::create(p2.join(&name),spec).unwrap();
        for sample in [1i16,-7,32500] {writer.write_sample(sample).unwrap();}
        writer.finalize().unwrap();
        let mut source=CloudAudio::open_native(&p2.join(&name),None).unwrap();
        assert_eq!(source.chunk_count(),1);
        let cancel=CancellationToken::new();
        assert!(source.read_chunk(1,&cancel).is_err());
        let (data,offset)=source.read_chunk(0,&cancel).unwrap();
        assert_eq!(offset,0.0);
        let mut decoded=hound::WavReader::new(Cursor::new(data)).unwrap();
        assert_eq!(decoded.samples::<i16>().collect::<Result<Vec<_>,_>>().unwrap(),vec![1,-7,32500]);
        assert!(source.read_chunk(0,&cancel).is_err());
        drop(source); std::fs::remove_dir_all(root).unwrap();
    }
    #[tokio::test]
    async fn privacy_abandoned_native_dialog_slots_remain_bounded() {
        let prep=Preparation {
            project_id:"p".into(),provider:"groq".into(),purpose:"transcription".into(),
            cancelled:Arc::new(AtomicBool::new(false)),permission:ProjectPermission {
                enabled:true,remind:true,revision:"r1".into()
            },credential_revision:0,expires:Instant::now()+Duration::from_secs(300),claimed:false
        };
        let first=acquire_dialog_worker(&prep).await.unwrap();
        let second=acquire_dialog_worker(&prep).await.unwrap();
        let slots=super::super::native_dialog_slots();
        assert_eq!(slots.available_permits(),0,"Worker permits leaked before native dialog closed");
        drop(first);
        drop(second);
        assert_eq!(slots.available_permits(),2);
    }

    #[test]
    fn cloud_snapshot_limit_only_applies_to_external_preparation() {
        assert!(!cloud_source_size_allowed(0));
        assert!(cloud_source_size_allowed(MAX_CLOUD_SOURCE_BYTES));
        assert!(!cloud_source_size_allowed(MAX_CLOUD_SOURCE_BYTES+1));
    }
    #[test]
    fn privacy_source_ranges_bound_memory_by_isolation_mode() {
        let mut source=CloudSource{path:"fixture.wav".into(),start_sec:0.0,end_sec:600.0,isolate_vocals:false};
        validate_cloud_source_range(&source).unwrap();
        source.end_sec=601.0;
        assert!(validate_cloud_source_range(&source).is_err());
        source.isolate_vocals=true;
        source.end_sec=30.0;
        validate_cloud_source_range(&source).unwrap();
        source.end_sec=30.01;
        assert!(validate_cloud_source_range(&source).is_err());
        source.end_sec=f64::INFINITY;
        assert!(validate_cloud_source_range(&source).is_err());
    }

    #[test]
    fn endpoint_and_model_allowlist() {
        assert!(endpoints("https://elsewhere.invalid").is_err());
        assert!(allowed_model("groq", "whisper-large-v3-turbo"));
        assert!(!allowed_model("groq", "openai/whisper-large-v3-turbo"));
        assert!(!allowed_model("openrouter", "other"));
    }
}
