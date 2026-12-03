use crate::clipper::data::{
    clipper_export_file_path, clipper_project_data_dir, clipper_project_data_file_path, clipper_project_exports_dir,
    clipper_project_root, clipper_projects_root, extract_segment_to_project_data,
    validate_export_file_name, write_export_file_bytes_at,
    write_project_data_file_bytes_at,
};
use std::fs;
use tauri::ipc::{InvokeBody, Request, Response};
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

#[tauri::command]
pub fn open_clipper_projects_dir(app: AppHandle) -> Result<String, String> {
    let path = clipper_projects_root(&app)?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn ensure_clipper_project_data_dir(
    app: AppHandle,
    project_id: String,
) -> Result<String, String> {
    let path = clipper_project_data_dir(&app, &project_id)?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn commit_clipper_prepared_range(
    app: AppHandle,
    project_id: String,
    prepared_file_name: String,
    source_revision: String,
) -> Result<String, String> {
    #[cfg(windows)]
    {
        let directory = clipper_project_data_dir(&app, &project_id)?;
        crate::video::ffmpeg::compatible_media::commit_prepared_range(
            &directory, &prepared_file_name, &source_revision,
        )
    }
    #[cfg(not(windows))]
    {
        let _ = (app, project_id, prepared_file_name, source_revision);
        Err("Media recovery requires Windows.".into())
    }
}

#[tauri::command]
pub fn finalize_clipper_project_data_file(app: AppHandle, project_id: String, temporary_name: String, file_name: String) -> Result<String, String> {
    validate_export_file_name(&temporary_name)?;
    validate_export_file_name(&file_name)?;
    if !temporary_name.contains(".part.") { return Err("Expected a temporary project data file".into()); }
    let destination = clipper_project_data_file_path(&app, &project_id, &file_name)?;
    if destination.exists() { return Err("Project data destination already exists".into()); }
    fs::rename(clipper_project_data_file_path(&app, &project_id, &temporary_name)?, &destination).map_err(|e| e.to_string())?;
    Ok(destination.to_string_lossy().into())
}

#[tauri::command]
pub fn remove_clipper_project_data_partial(app: AppHandle, project_id: String, file_name: String) -> Result<(), String> {
    validate_export_file_name(&file_name)?;
    if !file_name.contains(".part.") { return Err("Only temporary project data files can be discarded".into()); }
    match fs::remove_file(clipper_project_data_file_path(&app, &project_id, &file_name)?) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

/// Best-effort cleanup of transcription WAVs from earlier runs (each run writes a unique name so
/// an externally locked old file never blocks a new extraction). Locked files are left behind.
#[tauri::command]
pub fn remove_stale_clipper_transcription_audio(
    app: AppHandle,
    project_id: String,
    keep_file_name: String,
) -> Result<(), String> {
    validate_export_file_name(&keep_file_name)?;
    let directory = clipper_project_data_dir(&app, &project_id)?;
    let entries = match fs::read_dir(&directory) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.to_string()),
    };
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        let is_transcription_audio = name.starts_with("transcribe-audio")
            && name.ends_with(".wav")
            && name != "transcribe-audio-vocals.wav";
        if is_transcription_audio && name != keep_file_name {
            let _ = fs::remove_file(entry.path());
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn remove_clipper_project_data_dir(
    app: AppHandle,
    db: tauri::State<'_, crate::storage::database::LocalDb>,
    jobs: tauri::State<'_, crate::video::jobs::registry::NativeJobRegistry>,
    project_id: String,
) -> Result<(), String> {
    let _block = jobs.block_project(&project_id, true).await?;
    crate::storage::export_cleanup::delete_project_exports(&db.database, &project_id)
        .await
        .map_err(|error| error.to_string())?;

    let path = clipper_project_root(&app, &project_id)?;
    if path.exists() {
        fs::remove_dir_all(&path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub async fn read_clipper_project_data_file(
    app: AppHandle,
    project_id: String,
    file_name: String,
) -> Result<String, String> {
    let path = clipper_project_data_file_path(&app, &project_id, &file_name)?;
    tokio::task::spawn_blocking(move || fs::read_to_string(&path).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn write_clipper_project_data_file(
    app: AppHandle,
    project_id: String,
    file_name: String,
    contents: String,
) -> Result<(), String> {
    crate::commands::frontend::require_diagnostic_write(&file_name)?;
    let path = clipper_project_data_file_path(&app, &project_id, &file_name)?;
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    fs::write(path, contents).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn write_clipper_project_data_bytes(
    app: AppHandle,
    project_id: String,
    file_name: String,
    contents: Vec<u8>,
) -> Result<(), String> {
    crate::commands::frontend::require_diagnostic_write(&file_name)?;
    let dir = clipper_project_data_dir(&app, &project_id)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    fs::write(clipper_project_data_file_path(&app, &project_id, &file_name)?, contents).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn write_clipper_project_data_bytes_at(
    app: AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let (project_id, file_name, position, contents) = raw_positional_write(&request)?;
    crate::commands::frontend::require_diagnostic_write(&file_name)?;
    write_project_data_file_bytes_at(&app, &project_id, &file_name, position, contents)
}

#[tauri::command]
pub fn get_clipper_project_data_file_path(
    app: AppHandle,
    project_id: String,
    file_name: String,
) -> Result<String, String> {
    let path = clipper_project_data_file_path(&app, &project_id, &file_name)?;
    if !path.exists() {
        return Err(format!("File not found: {file_name}"));
    }
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn open_clipper_project_data_dir(
    app: AppHandle,
    project_id: String,
) -> Result<(), String> {
    let path = ensure_clipper_project_data_dir(app.clone(), project_id)?;
    app.opener()
        .open_path(path, None::<&str>)
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn extract_clipper_segment_to_project_data(
    app: AppHandle,
    project_id: String,
    file_path: String,
    start_time: f64,
    end_time: f64,
) -> Result<String, String> {
    extract_segment_to_project_data(&app, &project_id, file_path, start_time, end_time).await
}

#[tauri::command]
pub fn ensure_clipper_project_exports_dir(
    app: AppHandle,
    project_id: String,
) -> Result<String, String> {
    let path = clipper_project_exports_dir(&app, &project_id)?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

fn raw_write_header(request: &Request<'_>, name: &str) -> Result<String, String> {
    let value = request
        .headers()
        .get(name)
        .ok_or_else(|| format!("Missing {name} header."))?
        .to_str()
        .map_err(|error| format!("Invalid {name} header: {error}"))?;
    percent_encoding::percent_decode_str(value)
        .decode_utf8()
        .map(|decoded| decoded.into_owned())
        .map_err(|error| format!("Invalid {name} header: {error}"))
}

fn raw_positional_write<'a>(
    request: &'a Request<'_>,
) -> Result<(String, String, u64, &'a [u8]), String> {
    let project_id = raw_write_header(request, "x-clipper-project-id")?;
    let file_name = raw_write_header(request, "x-clipper-file-name")?;
    let position = raw_write_header(request, "x-clipper-position")?
        .parse::<u64>()
        .map_err(|error| format!("Invalid x-clipper-position header: {error}"))?;
    let InvokeBody::Raw(contents) = request.body() else {
        return Err("Expected a raw binary request body.".to_string());
    };
    Ok((project_id, file_name, position, contents))
}

#[tauri::command]
pub async fn write_clipper_export_file_bytes_at(
    app: AppHandle,
    request: Request<'_>,
) -> Result<(), String> {
    let (project_id, file_name, position, contents) = raw_positional_write(&request)?;
    write_export_file_bytes_at(&app, &project_id, &file_name, position, contents)
}

#[tauri::command]
pub fn remove_clipper_export_file(
    app: AppHandle,
    project_id: String,
    file_name: String,
) -> Result<(), String> {
    let path = clipper_export_file_path(&app, &project_id, &file_name)?;
    if path.exists() {
        fs::remove_file(&path).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn get_clipper_export_file_path(
    app: AppHandle,
    project_id: String,
    file_name: String,
) -> Result<String, String> {
    let path = clipper_export_file_path(&app, &project_id, &file_name)?;
    if !path.exists() {
        return Err(format!("Export file not found: {file_name}"));
    }
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn read_clipper_export_file_bytes(
    app: AppHandle,
    project_id: String,
    file_name: String,
) -> Result<Response, String> {
    let path = clipper_export_file_path(&app, &project_id, &file_name)?;
    if !path.exists() {
        return Err(format!("Export file not found: {file_name}"));
    }
    let bytes = tokio::task::spawn_blocking(move || fs::read(&path).map_err(|e| e.to_string()))
        .await
        .map_err(|e| e.to_string())??;
    Ok(Response::new(bytes))
}

#[tauri::command]
pub fn stat_clipper_export_file(
    app: AppHandle,
    project_id: String,
    file_name: String,
) -> Result<u64, String> {
    let path = clipper_export_file_path(&app, &project_id, &file_name)?;
    let metadata = fs::metadata(&path).map_err(|e| e.to_string())?;
    Ok(metadata.len())
}

#[tauri::command]
pub async fn copy_clipper_export_file(
    app: AppHandle,
    project_id: String,
    file_name: String,
    destination_path: String,
) -> Result<(), String> {
    let source = clipper_export_file_path(&app, &project_id, &file_name)?;
    let private_root = app.path().app_local_data_dir().map_err(|e|e.to_string())?;
    let roaming_private_root = app.path().app_data_dir().map_err(|e|e.to_string())?;
    let dialog_slot=crate::privacy::native_dialog_slots().acquire_owned().await
        .map_err(|_|"Native dialog unavailable".to_string())?;
    tokio::task::spawn_blocking(move || {
        let source = crate::infra::local_path::checked_local_file(&source)?;
        let mut options = fs::OpenOptions::new();
        options.read(true);
        #[cfg(windows)]
        { use std::os::windows::fs::OpenOptionsExt; options.share_mode(1); }
        let mut input = options.open(&source).map_err(|e|e.to_string())?;
        let path = std::path::Path::new(&destination_path);
        let destination = crate::infra::local_path::checked_local_destination(path, &private_root)?;
        let destination = crate::infra::local_path::checked_local_destination(&destination, &roaming_private_root)?;
        let message = format!("Copy this local export?\n\nProject: {}\nSource: {}\nDestination: {}\n\nAn existing destination will be replaced. Files in synchronized folders may be uploaded by other applications.",
            crate::privacy::dialog_field(&project_id,160),
            crate::privacy::dialog_field(&source.to_string_lossy(),1024),
            crate::privacy::dialog_field(&destination.to_string_lossy(),1024));
        if !app.dialog().message(message).title("Confirm local export copy")
            .kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show() {
            return Err("Export copy cancelled".into());
        }
        drop(dialog_slot);
        // Revalidate after the native prompt, before opening the destination.
        let destination = crate::infra::local_path::checked_local_destination(&destination, &private_root)?;
        let destination = crate::infra::local_path::checked_local_destination(&destination, &roaming_private_root)?;
        let mut output = fs::OpenOptions::new().write(true).create(true).truncate(true)
            .open(destination).map_err(|e|e.to_string())?;
        std::io::copy(&mut input,&mut output).map(|_|()).map_err(|e|e.to_string())
    }).await.map_err(|e|e.to_string())?
}

#[tauri::command]
pub fn open_clipper_project_exports_dir(
    app: AppHandle,
    project_id: String,
) -> Result<String, String> {
    let path = clipper_project_exports_dir(&app, &project_id)?;
    fs::create_dir_all(&path).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(path.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn reveal_clipper_export_in_folder(
    app: AppHandle,
    project_id: String,
    file_name: String,
) -> Result<String, String> {
    let path = clipper_export_file_path(&app, &project_id, &file_name)?;
    if !path.exists() {
        return Err(format!("Export file not found: {file_name}"));
    }

    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| e.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn extract_clipper_studio_clip(app: AppHandle, project_id: String, start_sec: f64, end_sec: f64)
    -> Result<crate::video::ffmpeg::studio_clip::ExtractClipperStudioClipResult, String> {
    let dir = clipper_project_data_dir(&app, &project_id)?;
    tokio::task::spawn_blocking(move || crate::video::ffmpeg::studio_clip::extract_studio_clip_blocking(&dir, start_sec, end_sec))
        .await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn extract_clipper_studio_thumbnails(app: AppHandle, project_id: String, video_file_name: String, force: Option<bool>)
    -> Result<crate::video::ffmpeg::studio_thumbnails::ExtractClipperStudioThumbnailsResult, String> {
    if !crate::video::ffmpeg::studio_clip::is_studio_clip_file_name(&video_file_name) {
        return Err("Expected an extracted local editing clip".into());
    }
    let dir = clipper_project_data_dir(&app, &project_id)?;
    clipper_project_data_file_path(&app, &project_id, &video_file_name)?;
    tokio::task::spawn_blocking(move || crate::video::ffmpeg::studio_thumbnails::extract_studio_thumbnails_blocking(
        dir, video_file_name, force.unwrap_or(false), Some(app), project_id))
        .await.map_err(|e| e.to_string())?
}

fn package_root(app: &AppHandle, project_id: &str) -> Result<std::path::PathBuf, String> {
    crate::clipper::data::secure_child(&clipper_project_data_dir(app, project_id)?, "editing-packages", true)
}

fn package_file(value: &serde_json::Value, field: &str) -> Result<String, String> {
    let name = value.get(field).and_then(|v| v.as_str()).ok_or_else(|| format!("Missing {field}"))?;
    validate_export_file_name(name)?;
    Ok(name.to_owned())
}

#[tauri::command]
pub async fn save_local_edit_package(app: AppHandle, project_id: String, manifest_contents: String) -> Result<String, String> {
    if manifest_contents.len() > 32 * 1024 * 1024 { return Err("Editing manifest too large".into()); }
    let data = clipper_project_data_dir(&app, &project_id)?;
    let root = package_root(&app, &project_id)?;
    tokio::task::spawn_blocking(move || {
        use crate::clipper::data::secure_child;
        let mut manifest: serde_json::Value = serde_json::from_str(&manifest_contents).map_err(|e| e.to_string())?;
        if manifest["version"].as_u64() != Some(2) { return Err("Unsupported editing manifest".into()); }
        let video = package_file(&manifest, "sourceVideoFileName")?;
        if !crate::video::ffmpeg::studio_clip::is_studio_clip_file_name(&video) { return Err("Expected extracted editing clip".into()); }
        let thumbs = &manifest["thumbnails"];
        let index = package_file(thumbs, "indexFileName")?;
        let pack = package_file(thumbs, "packFileName")?;
        let id = index.strip_prefix("clip-thumbnails-").and_then(|n| n.strip_suffix(".json"))
            .filter(|n| n.len() == 32 && n.bytes().all(|b| b.is_ascii_hexdigit())).ok_or("Invalid thumbnail index name")?;
        if pack != format!("clip-thumbnails-{id}.ndjson") { return Err("Mismatched thumbnail pack".into()); }
        let index_doc: serde_json::Value = serde_json::from_str(&fs::read_to_string(secure_child(&data, &index, false)?).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
        if index_doc["videoFile"].as_str() != Some(video.as_str()) || index_doc["packFile"].as_str() != Some(pack.as_str()) {
            return Err("Thumbnail index does not match the clip".into());
        }
        let cover = package_file(&index_doc, "coverFile")?;
        if cover != format!("thumb-{id}-0000.jpg") { return Err("Invalid thumbnail cover".into()); }
        let obj = manifest.as_object_mut().ok_or("Invalid manifest object")?;
        for key in ["projectDataDir", "videoAbsolutePath", "manifestAbsolutePath"] { obj.remove(key); }
        obj.insert("manifestFileName".into(), serde_json::Value::String("clipper-edit-package.json".into()));
        fs::create_dir_all(&root).map_err(|e| e.to_string())?;
        let package_id = uuid::Uuid::new_v4().simple().to_string();
        let folder = secure_child(&root, &package_id, true)?;
        fs::create_dir(&folder).map_err(|e| e.to_string())?;
        let result = (|| -> Result<(), String> {
            for name in [&video, &index, &pack, &cover] {
                fs::copy(secure_child(&data, name, false)?, secure_child(&folder, name, false)?).map_err(|e| e.to_string())?;
            }
            fs::write(folder.join("clipper-edit-package.json"), serde_json::to_vec_pretty(&manifest).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
            Ok(())
        })();
        if let Err(error) = result { let _ = fs::remove_dir_all(&folder); return Err(error); }
        Ok(package_id)
    }).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn reveal_local_edit_package(app: AppHandle, project_id: String, package_id: String) -> Result<(), String> {
    if package_id.len() != 32 || !package_id.bytes().all(|b| b.is_ascii_hexdigit()) { return Err("Invalid package ID".into()); }
    let folder = crate::clipper::data::secure_child(&package_root(&app, &project_id)?, &package_id, true)?;
    if !folder.is_dir() { return Err("Package does not exist".into()); }
    app.opener().open_path(folder.to_string_lossy().to_string(), None::<&str>).map_err(|e| e.to_string())
}
