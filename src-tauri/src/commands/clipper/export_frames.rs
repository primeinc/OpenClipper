//! Bounded pull transport for native-decoded export frames.
use crate::video::ffmpeg::export_frames::decode_export_frames;
use crate::video::jobs::registry::NativeJobRegistry;
use std::{collections::HashMap, path::Path, sync::{Arc, Mutex, atomic::{AtomicBool, Ordering}}};
use tauri::State;
use tokio::sync::{mpsc, Mutex as AsyncMutex};

type FrameMessage = Result<Option<Vec<u8>>, String>;

struct FrameStream {
    session: String,
    cancel: Arc<AtomicBool>,
    receiver: AsyncMutex<mpsc::Receiver<FrameMessage>>,
}

#[derive(Default)]
pub struct ExportFrameStreams(Mutex<HashMap<String, Arc<FrameStream>>>);

impl ExportFrameStreams {
    pub(crate) fn retire_other_sessions(&self, session: &str) -> Result<(), String> {
        self.0.lock().map_err(|_| "Export frame registry unavailable")?.retain(|_, stream| {
            let keep = stream.session == session;
            if !keep { stream.cancel.store(true, Ordering::Release); }
            keep
        });
        Ok(())
    }
}

#[tauri::command]
pub fn open_clipper_export_frames(
    streams: State<'_, ExportFrameStreams>, jobs: State<'_, NativeJobRegistry>,
    session_id: String, job_id: String, file_path: String, video_ordinal: usize, video_track_count: usize,
    start_sec: f64, end_sec: f64,
) -> Result<(), String> {
    let mut active = streams.0.lock().map_err(|_| "Export frame registry unavailable")?;
    if active.len() >= 8 { return Err("Too many simultaneous export frame streams".into()); }
    if active.contains_key(&job_id) { return Err("Export frame stream already exists".into()); }
    let cancel = jobs.register(&session_id, &job_id)?;
    let (tx, rx) = mpsc::channel::<FrameMessage>(1);
    active.insert(job_id.clone(), Arc::new(FrameStream {
        session: session_id.clone(), cancel: cancel.clone(), receiver: AsyncMutex::new(rx),
    }));
    drop(active);
    let registry = jobs.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = decode_export_frames(Path::new(&file_path), video_ordinal, video_track_count, start_sec, end_sec, &cancel, |bytes| {
            if cancel.load(Ordering::Acquire) { return Err("Export frame stream cancelled".into()); }
            tx.blocking_send(Ok(Some(bytes))).map_err(|_| "Export frame consumer closed".into())
        });
        if !cancel.load(Ordering::Acquire) {
            let _ = tx.blocking_send(result.map(|_| None));
        }
        registry.finish(&session_id, &job_id);
    });
    Ok(())
}

#[tauri::command]
pub async fn next_clipper_export_frame(
    streams: State<'_, ExportFrameStreams>, session_id: String, job_id: String,
) -> Result<tauri::ipc::Response, String> {
    let stream = streams.0.lock().map_err(|_| "Export frame registry unavailable")?
        .get(&job_id).filter(|s| s.session == session_id).cloned()
        .ok_or("Export frame stream is closed")?;
    let result = stream.receiver.lock().await.recv().await
        .ok_or("Native export frame stream ended without EOF")??;
    Ok(tauri::ipc::Response::new(result.unwrap_or_default()))
}

#[tauri::command]
pub fn close_clipper_export_frames(
    streams: State<'_, ExportFrameStreams>, session_id: String, job_id: String,
) -> Result<(), String> {
    let mut active = streams.0.lock().map_err(|_| "Export frame registry unavailable")?;
    if active.get(&job_id).is_some_and(|s| s.session == session_id) {
        if let Some(stream) = active.remove(&job_id) {
            stream.cancel.store(true, Ordering::Release);
        }
    }
    Ok(())
}
