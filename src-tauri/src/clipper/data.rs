use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};

use crate::video::ffmpeg::frames::extract_clipper_segment_to_path_blocking;
use tauri::{AppHandle, Manager};

pub(crate) const CLIPPER_TRIMMED_SEGMENT_FILE: &str = "clip-trimmed.mp4";
const CLIPPER_TRIM_METADATA_FILE: &str = "trim_metadata.json";
const CLIPPER_EXPORTS_SUBDIR: &str = "exports";

pub(crate) fn clipper_projects_root(app: &AppHandle) -> Result<PathBuf, String> {
    // Preserve the existing Open Clipper projects under the user's Documents directory.
    // Do not silently move or replace them with a new privacy-edition app-data tree.
    let documents = app
        .path()
        .document_dir()
        .map_err(|error| format!("Cannot resolve Documents directory: {error}"))?;
    Ok(documents.join("OpenClipper").join("projects"))
}

pub(crate) fn clipper_project_root(app: &AppHandle, project_id: &str) -> Result<PathBuf, String> {
    if project_id.is_empty() || project_id.len() > 160
        || !project_id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
        return Err("Invalid project id".into());
    }
    secure_child(&clipper_projects_root(app)?, project_id, true)
}

pub(crate) fn clipper_project_data_dir(
    app: &AppHandle,
    project_id: &str,
) -> Result<PathBuf, String> {
    secure_child(&clipper_project_root(app, project_id)?, "data", true)
}

pub(crate) fn clipper_project_exports_dir(
    app: &AppHandle,
    project_id: &str,
) -> Result<PathBuf, String> {
    secure_child(&clipper_project_data_dir(app, project_id)?, CLIPPER_EXPORTS_SUBDIR, true)
}

/// Restrict IPC file names to one portable, non-device path component.
pub(crate) fn validate_export_file_name(file_name: &str) -> Result<(), String> {
    let stem = file_name.split('.').next().unwrap_or("").to_ascii_uppercase();
    let reserved = matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$")
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(stem.chars().nth(3), Some('1'..='9' | '¹' | '²' | '³')) && stem.chars().count() == 4;
    if file_name.is_empty() || file_name == "." || file_name == ".." || file_name.len() > 240
        || file_name.ends_with([' ', '.']) || reserved
        || file_name.chars().any(|c| c.is_control() || matches!(c, '/' | '\\' | ':' | '<' | '>' | '"' | '|' | '?' | '*'))
        || !matches!(Path::new(file_name).components().collect::<Vec<_>>().as_slice(), [Component::Normal(_)]) {
        return Err("Invalid project file name".into());
    }
    Ok(())
}

/// Existing children must not be links, reparse points, or outside their parent.
/// Local users retain OS-level control over their own directories.
pub(crate) fn secure_child(parent: &Path, name: &str, directory: bool) -> Result<PathBuf, String> {
    validate_export_file_name(name)?;
    let path = parent.join(name);
    match fs::symlink_metadata(&path) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || (directory && !meta.is_dir()) || (!directory && !meta.is_file()) {
                return Err("Project path has an unexpected file type or link".into());
            }
            #[cfg(windows)]
            {
                use std::os::windows::fs::MetadataExt;
                if meta.file_attributes() & 0x400 != 0 { return Err("Project path is a reparse point".into()); }
            }
            let base = parent.canonicalize().map_err(|e| e.to_string())?;
            let actual = path.canonicalize().map_err(|e| e.to_string())?;
            if actual.parent() != Some(base.as_path()) {
                return Err("Project path escaped its parent".into());
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    Ok(path)
}

pub(crate) fn clipper_project_data_file_path(app: &AppHandle, project_id: &str, file_name: &str) -> Result<PathBuf, String> {
    secure_child(&clipper_project_data_dir(app, project_id)?, file_name, false)
}

pub(crate) fn clipper_export_file_path(
    app: &AppHandle,
    project_id: &str,
    file_name: &str,
) -> Result<PathBuf, String> {
    secure_child(&clipper_project_exports_dir(app, project_id)?, file_name, false)
}

pub(crate) fn clipper_export_file_exists(
    app: &AppHandle,
    project_id: &str,
    file_name: &str,
) -> bool {
    clipper_export_file_path(app, project_id, file_name)
        .map(|path| path.is_file())
        .unwrap_or(false)
}

pub(crate) fn validate_clipper_audio_path(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let candidate = Path::new(path);
    if !candidate.is_absolute() {
        return Err("Audio path must be absolute.".to_string());
    }
    let root = clipper_projects_root(app)?
        .canonicalize()
        .map_err(|error| format!("Cannot resolve clipper projects root: {error}"))?;
    let resolved = crate::infra::local_path::checked_local_file(candidate)?
        .canonicalize()
        .map_err(|error| format!("Invalid audio path: {error}"))?;
    if !resolved.starts_with(&root) {
        return Err("Audio path is outside clipper project data.".to_string());
    }
    if !resolved.is_file() {
        return Err("Audio file not found.".to_string());
    }
    Ok(resolved)
}

pub(crate) async fn extract_segment_to_project_data(
    app: &AppHandle,
    project_id: &str,
    file_path: String,
    start_time: f64,
    end_time: f64,
) -> Result<String, String> {
    let dir = clipper_project_data_dir(app, project_id)?;
    tokio::task::spawn_blocking(move || {
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let output_path = secure_child(&dir, CLIPPER_TRIMMED_SEGMENT_FILE, false)?;
        let partial_path = dir.join(format!(
            "{}.{}.part.mp4",
            CLIPPER_TRIMMED_SEGMENT_FILE,
            uuid::Uuid::new_v4()
        ));
        if let Err(error) =
            extract_clipper_segment_to_path_blocking(file_path, start_time, end_time, &partial_path)
        {
            let _ = fs::remove_file(&partial_path);
            return Err(error);
        }
        if let Err(error) = fs::rename(&partial_path, &output_path) {
            let _ = fs::remove_file(&partial_path);
            return Err(format!("Cannot finalize trimmed segment: {error}"));
        }
        // Version the packet-copy contract so old, potentially truncated media is not reused.
        let metadata = serde_json::json!({
            "packetCopyVersion": 3,
            "clipStart": start_time,
            "clipEnd": end_time,
        });
        fs::write(secure_child(&dir, CLIPPER_TRIM_METADATA_FILE, false)?, metadata.to_string())
            .map_err(|e| e.to_string())?;
        Ok(output_path.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| format!("Task join error: {e}"))?
}

/// Windows `ERROR_SHARING_VIOLATION` / `ERROR_LOCK_VIOLATION`: another process (antivirus,
/// indexer, backup) briefly holds the file with a deny-write share mode while we stream chunks.
const TRANSIENT_LOCK_OS_ERRORS: [i32; 2] = [32, 33];
const POSITIONAL_WRITE_RETRY_DELAYS_MS: [u64; 6] = [25, 50, 100, 200, 400, 800];

/// Every positional chunk write reopens the file, so a transient external lock must not fail
/// the whole stream (mediabunny cannot recover from a rejected chunk write).
fn open_for_positional_write(path: &Path) -> Result<fs::File, String> {
    let open = || OpenOptions::new().create(true).read(true).write(true).open(path);
    let mut result = open();
    for delay_ms in POSITIONAL_WRITE_RETRY_DELAYS_MS {
        match &result {
            Err(error)
                if error
                    .raw_os_error()
                    .is_some_and(|code| TRANSIENT_LOCK_OS_ERRORS.contains(&code)) =>
            {
                std::thread::sleep(std::time::Duration::from_millis(delay_ms));
                result = open();
            }
            _ => break,
        }
    }
    result.map_err(|e| e.to_string())
}

pub(crate) fn write_export_file_bytes_at(
    app: &AppHandle,
    project_id: &str,
    file_name: &str,
    position: u64,
    contents: &[u8],
) -> Result<(), String> {
    let dir = clipper_project_exports_dir(app, project_id)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = clipper_export_file_path(app, project_id, file_name)?;
    let mut file = open_for_positional_write(&path)?;
    file.seek(SeekFrom::Start(position))
        .map_err(|e| e.to_string())?;
    file.write_all(contents).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn write_project_data_file_bytes_at(
    app: &AppHandle,
    project_id: &str,
    file_name: &str,
    position: u64,
    contents: &[u8],
) -> Result<(), String> {
    validate_export_file_name(file_name)?;
    let dir = clipper_project_data_dir(app, project_id)?;
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let path = secure_child(&dir, file_name, false)?;
    let mut file = open_for_positional_write(&path)?;
    if position == 0 {
        file.set_len(0).map_err(|e| e.to_string())?;
    }
    file.seek(SeekFrom::Start(position))
        .map_err(|e| e.to_string())?;
    file.write_all(contents).map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod privacy_tests {
    use super::*;
    #[test]
    fn rejects_path_escape_and_windows_devices() {
        for name in ["../secret", "C:secret", "C:\\secret", "/etc/passwd", "a/b", "a\\b", "file.txt:stream", "NUL.txt", "COM1.mp4", "LPT9", "CON", "file. ", ".", "..", ""] {
            assert!(validate_export_file_name(name).is_err(), "{name}");
        }
        for name in ["clip-trimmed.mp4", "transcript.json", "source-a.part.mp4", "my clip.mp4", "file..name.json"] {
            assert!(validate_export_file_name(name).is_ok(), "{name}");
        }
    }
    #[test]
    fn rejects_wrong_type() {
        let parent = std::env::temp_dir().join(format!("clipper-privacy-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(parent.join("directory")).unwrap();
        assert!(secure_child(&parent, "directory", false).is_err());
        assert!(secure_child(&parent, "../escape", false).is_err());
        assert!(secure_child(&parent, "new.json", false).is_ok());
        fs::remove_dir_all(parent).unwrap();
    }
}
