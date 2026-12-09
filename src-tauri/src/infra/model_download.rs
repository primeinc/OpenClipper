//! Shared blocking HTTP download helpers for model assets.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, Ordering};
use std::path::Path;
use crate::privacy::{ModelDownloadPermit, require_model_downloads};
use tauri::{AppHandle, Emitter};


#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelDownloadEvent {
    pub path: String,
    pub received: u64,
    pub total: Option<u64>,
    pub done: bool,
    pub error: Option<String>,
}

pub fn sha256_file(path: &Path) -> Result<String, String> {
    sha256_file_cancellable(path, None)
}

/// Hash local bytes while permitting native cloud operation cancellation.
/// Ordinary model-cache checks use the same function without an operation flag.
pub fn sha256_file_cancellable(path: &Path, cancelled: Option<&AtomicBool>) -> Result<String, String> {
    let mut file =
        std::fs::File::open(path).map_err(|error| format!("Cannot read file: {error}"))?;
    let mut digest = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) { return Err("Model verification cancelled".into()); }
        let count = file
            .read(&mut buffer)
            .map_err(|error| format!("Cannot hash file: {error}"))?;
        if count == 0 {
            break;
        }
        digest.update(&buffer[..count]);
    }
    if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) { return Err("Model verification cancelled".into()); }
    Ok(format!("{:x}", digest.finalize()))
}

pub fn download_url_to_file(
    app: &AppHandle,
    url: &str,
    dest: &Path,
    event_path: &str,
    expected_size: u64,
    expected_sha256: &str,
    permit: ModelDownloadPermit,
) -> Result<(), String> {
    require_model_downloads(permit)?;
    if let Some(parent) = dest.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("Cannot create download dir: {error}"))?;
    }

    let client = reqwest::blocking::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(20))
        .timeout(std::time::Duration::from_secs(1800))
        .build()
        .map_err(|error| format!("HTTP client error: {error}"))?;
    require_model_downloads(permit)?;
    let mut response = client
        .get(url)
        .send()
        .map_err(|error| format!("Download failed ({url}): {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Download failed ({url}): HTTP {}",
            response.status()
        ));
    }

    require_model_downloads(permit)?;
    let total = Some(expected_size);
    let part_path = dest.with_extension(format!(
        "{}.part",
        dest.extension()
            .and_then(|extension| extension.to_str())
            .unwrap_or("")
    ));
    let mut file = std::fs::File::create(&part_path)
        .map_err(|error| format!("Cannot create download file: {error}"))?;
    let mut received = 0_u64;
    let mut last_emit = 0_u64;
    let mut buffer = [0u8; 64 * 1024];
    let mut digest = Sha256::new();
    let emit = |received: u64, done: bool, error: Option<String>| {
        let _ = app.emit(
            "model-download",
            ModelDownloadEvent {
                path: event_path.to_string(),
                received,
                total,
                done,
                error,
            },
        );
    };
    emit(0, false, None);

    loop {
        if let Err(error) = require_model_downloads(permit) {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            emit(received, true, Some(error.clone()));
            return Err(error);
        }
        let read = match response.read(&mut buffer) {
            Ok(0) => break,
            Ok(count) => count,
            Err(error) => {
                drop(file);
                let _ = std::fs::remove_file(&part_path);
                let message = format!("Download interrupted ({url}): {error}");
                emit(received, true, Some(message.clone()));
                return Err(message);
            }
        };
        if received.saturating_add(read as u64) > expected_size {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            return Err("Model response exceeds pinned size".into());
        }
        if let Err(error) = file.write_all(&buffer[..read]) {
            drop(file);
            let _ = std::fs::remove_file(&part_path);
            let message = format!("Download write failed: {error}");
            emit(received, true, Some(message.clone()));
            return Err(message);
        }
        received += read as u64;
        digest.update(&buffer[..read]);
        if received - last_emit >= 512 * 1024 {
            last_emit = received;
            emit(received, false, None);
        }
    }
    drop(file);

    if let Err(error) = require_model_downloads(permit) {
        let _ = std::fs::remove_file(&part_path);
        return Err(error);
    }
    if received != expected_size || !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(expected_sha256) {
        let _ = std::fs::remove_file(&part_path);
        let message = "Model download does not match the pinned size and SHA-256".to_string();
        emit(received, true, Some(message.clone()));
        return Err(message);
    }

    std::fs::rename(&part_path, dest).map_err(|error| {
        let _ = std::fs::remove_file(&part_path);
        format!("Download rename failed: {error}")
    })?;
    emit(received, true, None);
    Ok(())
}

#[cfg(test)]
mod privacy_hash_tests {
    use super::*;
    #[test]
    fn privacy_cancellable_model_hash_rejects_cancelled_reads() {
        let dir=tempfile::tempdir().unwrap();
        let file=dir.path().join("model.bin");
        std::fs::write(&file,b"known model bytes").unwrap();
        assert_eq!(sha256_file(&file).unwrap(),sha256_file_cancellable(&file,None).unwrap());
        let cancelled=AtomicBool::new(true);
        assert!(sha256_file_cancellable(&file,Some(&cancelled)).unwrap_err().contains("cancelled"));
    }
}
