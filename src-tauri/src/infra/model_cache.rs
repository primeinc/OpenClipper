//! Explicit model installation from a release-pinned manifest. No protocol-triggered
//! fetch, remote manifest refresh, or unchecked fallback.
use serde::Deserialize;
use std::path::Path;
use std::sync::atomic::AtomicBool;
use tauri::AppHandle;
use crate::infra::model_download::{download_url_to_file, sha256_file_cancellable};
use crate::privacy::{ModelDownloadPermit, require_model_downloads};

const CDN_BASE: &str = "https://models.openclipper.grepcut.com/v1";
const MANIFEST: &str = include_str!("../../../models_automation/model-manifest.json");

#[derive(Deserialize)]
struct ModelManifest { version: u32, files: Vec<ModelManifestFile> }
#[derive(Deserialize)]
struct ModelManifestFile { path: String, size: u64, sha256: String }

fn expected_model(remote_path: &str) -> Result<ModelManifestFile, String> {
    let manifest: ModelManifest = serde_json::from_str(MANIFEST)
        .map_err(|e| format!("Invalid bundled model manifest: {e}"))?;
    if manifest.version != 1 { return Err("Unsupported bundled model manifest".into()); }
    manifest.files.into_iter().find(|f| f.path == remote_path.trim_start_matches('/'))
        .ok_or_else(|| "Model is not listed in this release's manifest".into())
}

pub fn verify_model_file(local: &Path, remote_path: &str) -> Result<(), String> {
    verify_model_file_cancellable(local, remote_path, None)
}

pub fn verify_model_file_cancellable(local: &Path, remote_path: &str, cancelled: Option<&AtomicBool>) -> Result<(), String> {
    let expected = expected_model(remote_path)?;
    if !local.is_file() || local.metadata().map_err(|e| e.to_string())?.len() != expected.size
        || !sha256_file_cancellable(local, cancelled)?.eq_ignore_ascii_case(&expected.sha256) {
        return Err(format!("Model file {} does not match the release manifest; reinstall in Settings.", expected.path));
    }
    Ok(())
}

pub fn download_model_file_to_cache(
    app: &AppHandle, local: &Path, remote_path: &str, permit: ModelDownloadPermit,
) -> Result<(), String> {
    require_model_downloads(permit)?;
    let expected = expected_model(remote_path)?;
    if verify_model_file(local, remote_path).is_ok() { return Ok(()); }
    let url = format!("{CDN_BASE}/{}", expected.path);
    download_url_to_file(app, &url, local, remote_path, expected.size, &expected.sha256, permit)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_unlisted_models_or_remote_manifest() {
        assert!(expected_model("/models/nemo-parakeet-tdt-0.6b-v3-int8/encoder.int8.onnx").is_ok());
        assert!(expected_model("https://elsewhere.invalid/model").is_err());
        assert!(expected_model("../model-manifest.json").is_err());
    }
    #[test]
    fn rejects_wrong_model_bytes() {
        let path = std::env::temp_dir().join(format!("model-privacy-{}", uuid::Uuid::new_v4()));
        std::fs::write(&path, b"not a model").unwrap();
        assert!(verify_model_file(&path, "/models/nemo-parakeet-tdt-0.6b-v3-int8/encoder.int8.onnx").is_err());
        std::fs::remove_file(path).unwrap();
    }
}
