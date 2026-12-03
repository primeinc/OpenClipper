//! UVR-MDX-NET-Voc_FT (ONNX) — isolate vocals before ASR.
//! Host STFT → ORT spectrogram core → iSTFT (UVR / audio-separator convention).

use crate::infra::model_cache::{download_model_file_to_cache, verify_model_file_cancellable};
use crate::privacy::begin_model_download;
use crate::infra::ort_runtime::ensure_ort_loaded;
use crate::transcription::types::TranscriptionError;
use ort::session::Session;
use ort::value::Tensor;
use realfft::num_complex::Complex;
use realfft::RealFftPlanner;
use std::{
    f32::consts::PI,
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex, OnceLock,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager};

const MODEL_DIR_NAME: &str = "uvr-mdx-net-voc-ft";
const MODEL_CDN_PREFIX: &str = "/models/uvr-mdx-net-voc-ft";
const ONNX_FILE: &str = "UVR-MDX-NET-Voc_FT.onnx";
const REQUIRED_FILES: [&str; 2] = ["config.json", ONNX_FILE];

const SAMPLE_RATE: u32 = 44_100;
const ASR_SAMPLE_RATE: u32 = 16_000;
const N_FFT: usize = 7_680;
const HOP: usize = 1_024;
const DIM_F: usize = 3_072;
const DIM_T: usize = 256;
const DIM_C: usize = 4;
const N_BINS: usize = N_FFT / 2 + 1;
const CHUNK_SIZE: usize = HOP * (DIM_T - 1);
const TRIM: usize = N_FFT / 2;
const GEN_SIZE: usize = CHUNK_SIZE - 2 * TRIM;

static DOWNLOAD_LOCK: Mutex<()> = Mutex::new(());
static SESSION_CACHE: Mutex<Option<CachedSession>> = Mutex::new(None);
static HANN_WINDOW: OnceLock<Vec<f32>> = OnceLock::new();

/// Drops the cached ORT session so ASR models can use GPU memory without contention.
pub fn release_cached_session() {
    if let Ok(mut cache) = SESSION_CACHE.lock() {
        *cache = None;
    }
}

struct CachedSession {
    onnx_path: PathBuf,
    session: Session,
    provider: String,
}

pub fn model_dir(app: &AppHandle) -> Result<PathBuf, String> {
    for key in ["OPEN_CLIPPER_VOCALS_MODEL_DIR", "OPEN_CLIPPER_DEMUCS_MODEL_DIR"] {
        if let Ok(override_dir) = std::env::var(key) {
            let path = PathBuf::from(override_dir);
            if installed(&path) {
                return Ok(path);
            }
        }
    }

    let app_data = app
        .path()
        .app_local_data_dir()
        .map(|dir| dir.join("models").join(MODEL_DIR_NAME))
        .map_err(|error| format!("Cannot resolve vocals model directory: {error}"))?;
    if installed(&app_data) {
        return Ok(app_data);
    }

    let dev = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("public")
        .join("models")
        .join(MODEL_DIR_NAME);
    if installed(&dev) {
        return Ok(dev);
    }

    Ok(app_data)
}

fn installed(path: &Path) -> bool {
    REQUIRED_FILES.iter().all(|file| path.join(file).is_file())
}

fn force_cpu() -> bool {
    std::env::var("OPEN_CLIPPER_VOCALS_CPU").ok().as_deref() == Some("1")
        || std::env::var("OPEN_CLIPPER_DEMUCS_CPU").ok().as_deref() == Some("1")
}

fn prefer_directml() -> bool {
    #[cfg(windows)]
    {
        !force_cpu()
    }
    #[cfg(not(windows))]
    {
        false
    }
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VocalsIsolateModelStatus {
    pub installed: bool,
    pub path: Option<String>,
    pub provider: Option<String>,
}

pub fn model_status(app: &AppHandle) -> Result<VocalsIsolateModelStatus, String> {
    let path = model_dir(app)?;
    let is_installed = installed(&path);
    Ok(VocalsIsolateModelStatus {
        installed: is_installed,
        path: is_installed.then(|| path.display().to_string()),
        provider: is_installed.then(|| {
            if prefer_directml() {
                "GPU (DirectML)".to_owned()
            } else {
                "CPU".to_owned()
            }
        }),
    })
}

pub fn download_and_install_model(app: &AppHandle) -> Result<PathBuf, String> {
    let permit = begin_model_download()?;
    let _guard = DOWNLOAD_LOCK
        .lock()
        .map_err(|_| "Vocals model download lock poisoned".to_string())?;
    let path = model_dir(app)?;
    fs::create_dir_all(&path)
        .map_err(|error| format!("Failed to create vocals model directory: {error}"))?;

    for file in REQUIRED_FILES {
        let local = path.join(file);
        let remote = format!("{MODEL_CDN_PREFIX}/{file}");
        download_model_file_to_cache(app, &local, &remote, permit)
            .map_err(|error| format!("Failed to download {file}: {error}"))?;
    }

    if !installed(&path) {
        return Err("Vocals model is missing required files after download".to_string());
    }
    Ok(path)
}

pub fn delete_model(app: &AppHandle) -> Result<(), String> {
    let path = model_dir(app)?;
    if path.exists() {
        fs::remove_dir_all(&path)
            .map_err(|error| format!("Failed to delete vocals model: {error}"))?;
    }
    let mut cache = SESSION_CACHE
        .lock()
        .map_err(|_| "Session cache lock poisoned".to_string())?;
    *cache = None;
    Ok(())
}

fn hann_periodic(n_fft: usize) -> Vec<f32> {
    (0..n_fft)
        .map(|i| 0.5 * (1.0 - (2.0 * PI * i as f32 / n_fft as f32).cos()))
        .collect()
}

fn hann() -> &'static [f32] {
    HANN_WINDOW.get_or_init(|| hann_periodic(N_FFT)).as_slice()
}

fn reflect_pad(input: &[f32], pad: usize) -> Vec<f32> {
    if pad == 0 {
        return input.to_vec();
    }
    let n = input.len();
    if n == 0 {
        return vec![0.0; pad * 2];
    }
    if n == 1 {
        return vec![input[0]; pad * 2 + 1];
    }
    let mut out = vec![0.0f32; n + pad * 2];
    for i in 0..pad {
        let src = (i + 1).min(n - 1);
        out[pad - 1 - i] = input[src];
    }
    out[pad..pad + n].copy_from_slice(input);
    for i in 0..pad {
        let src = n.saturating_sub(2).saturating_sub(i);
        out[pad + n + i] = input[src];
    }
    out
}

fn stft_channel(
    samples: &[f32],
    planner: &mut RealFftPlanner<f32>,
    spectrum: &mut [f32],
    cancelled: Option<&AtomicBool>,
) -> Result<(), String> {
    // samples length == CHUNK_SIZE; torch center=True → reflect pad TRIM each side.
    let padded = reflect_pad(samples, TRIM);
    let r2c = planner.plan_fft_forward(N_FFT);
    let mut scratch = r2c.make_scratch_vec();
    let window = hann();
    debug_assert_eq!(padded.len(), CHUNK_SIZE + N_FFT);

    for t in 0..DIM_T {
        if t % 8 == 0 { check_cancelled(cancelled)?; }
        let start = t * HOP;
        let mut frame = vec![0.0f32; N_FFT];
        for i in 0..N_FFT {
            frame[i] = padded[start + i] * window[i];
        }
        let mut complex = r2c.make_output_vec();
        r2c.process_with_scratch(&mut frame, &mut complex, &mut scratch)
            .map_err(|error| format!("STFT RFFT: {error}"))?;
        for f in 0..DIM_F {
            let bin = &complex[f];
            // Plane layout later packs re/im; store interleaved per-frame for now as [re,im] at (f,t)
            let base = (f * DIM_T + t) * 2;
            spectrum[base] = bin.re;
            spectrum[base + 1] = bin.im;
        }
    }
    check_cancelled(cancelled)?;
    Ok(())
}

fn pack_stereo_spectrogram(left_spec: &[f32], right_spec: &[f32], cancelled: Option<&AtomicBool>) -> Result<Vec<f32>, String> {
    // ONNX [1, 4, DIM_F, DIM_T] — L_re, L_im, R_re, R_im
    let mut out = vec![0.0f32; DIM_C * DIM_F * DIM_T];
    for f in 0..DIM_F {
        if f % 16 == 0 { check_cancelled(cancelled)?; }
        for t in 0..DIM_T {
            let src = (f * DIM_T + t) * 2;
            let dst_t = f * DIM_T + t;
            out[0 * DIM_F * DIM_T + dst_t] = left_spec[src];
            out[1 * DIM_F * DIM_T + dst_t] = left_spec[src + 1];
            out[2 * DIM_F * DIM_T + dst_t] = right_spec[src];
            out[3 * DIM_F * DIM_T + dst_t] = right_spec[src + 1];
        }
    }
    for c in 0..DIM_C {
        check_cancelled(cancelled)?;
        for f in 0..3.min(DIM_F) {
            for t in 0..DIM_T {
                out[c * DIM_F * DIM_T + f * DIM_T + t] = 0.0;
            }
        }
    }
    check_cancelled(cancelled)?;
    Ok(out)
}

fn istft_channel(
    // planes: re and im as [DIM_F * DIM_T] each (freq-major, then time)
    re: &[f32],
    im: &[f32],
    planner: &mut RealFftPlanner<f32>,
    cancelled: Option<&AtomicBool>,
) -> Result<Vec<f32>, String> {
    let c2r = planner.plan_fft_inverse(N_FFT);
    let mut scratch = c2r.make_scratch_vec();
    let window = hann();
    let padded_len = CHUNK_SIZE + N_FFT;
    let mut acc = vec![0.0f32; padded_len];
    let mut w_acc = vec![0.0f32; padded_len];

    for t in 0..DIM_T {
        if t % 8 == 0 { check_cancelled(cancelled)?; }
        let mut spectrum = c2r.make_input_vec();
        for f in 0..N_BINS {
            if f < DIM_F {
                let idx = f * DIM_T + t;
                spectrum[f] = Complex {
                    re: re[idx],
                    im: im[idx],
                };
            } else {
                spectrum[f] = Complex { re: 0.0, im: 0.0 };
            }
        }
        // realfft requires purely-real DC / Nyquist bins.
        spectrum[0].im = 0.0;
        if let Some(nyquist) = spectrum.last_mut() {
            nyquist.im = 0.0;
        }
        let mut frame = c2r.make_output_vec();
        c2r.process_with_scratch(&mut spectrum, &mut frame, &mut scratch)
            .map_err(|error| format!("iSTFT IRFFT: {error}"))?;
        // Match torch.istft (normalized=False): scale by 1/n_fft.
        let scale = 1.0 / N_FFT as f32;
        let start = t * HOP;
        for i in 0..N_FFT {
            let w = window[i];
            acc[start + i] += frame[i] * scale * w;
            w_acc[start + i] += w * w;
        }
    }

    let mut out = vec![0.0f32; CHUNK_SIZE];
    for i in 0..CHUNK_SIZE {
        if i % 4_096 == 0 { check_cancelled(cancelled)?; }
        let idx = i + TRIM;
        let denom = w_acc[idx].max(1e-8);
        out[i] = acc[idx] / denom;
    }
    check_cancelled(cancelled)?;
    Ok(out)
}

fn unpack_and_istft(
    pred: &[f32],
    planner: &mut RealFftPlanner<f32>,
    cancelled: Option<&AtomicBool>,
) -> Result<(Vec<f32>, Vec<f32>), String> {
    let plane = DIM_F * DIM_T;
    if pred.len() < DIM_C * plane {
        return Err(format!(
            "Unexpected MDX output size: {} (need {})",
            pred.len(),
            DIM_C * plane
        ));
    }
    let l_re = &pred[0 * plane..1 * plane];
    let l_im = &pred[1 * plane..2 * plane];
    let r_re = &pred[2 * plane..3 * plane];
    let r_im = &pred[3 * plane..4 * plane];
    let left = istft_channel(l_re, l_im, planner, cancelled)?;
    check_cancelled(cancelled)?;
    let right = istft_channel(r_re, r_im, planner, cancelled)?;
    check_cancelled(cancelled)?;
    Ok((left, right))
}

fn read_wav_f32(path: &Path, cancelled: Option<&AtomicBool>) -> Result<(Vec<f32>, u32, u16), String> {
    check_cancelled(cancelled)?;
    let mut reader = hound::WavReader::open(path)
        .map_err(|error| format!("Failed to open WAV: {error}"))?;
    let spec = reader.spec();
    let mut interleaved = Vec::new();
    match spec.sample_format {
        hound::SampleFormat::Float => {
            for (i, sample) in reader.samples::<f32>().enumerate() {
                if i % 4_096 == 0 { check_cancelled(cancelled)?; }
                interleaved.push(sample.map_err(|error| format!("Failed to read WAV samples: {error}"))?);
            }
        }
        hound::SampleFormat::Int => {
            let max = super::wav_pcm::int_sample_scale(spec.bits_per_sample);
            for (i, sample) in reader.samples::<i32>().enumerate() {
                if i % 4_096 == 0 { check_cancelled(cancelled)?; }
                let value = sample.map_err(|error| format!("Failed to read WAV samples: {error}"))?;
                interleaved.push(value as f32 / max);
            }
        }
    }
    check_cancelled(cancelled)?;
    Ok((interleaved, spec.sample_rate, spec.channels))
}

fn write_wav_f32_mono(path: &Path, samples: &[f32], sample_rate: u32, cancelled: Option<&AtomicBool>) -> Result<(), String> {
    check_cancelled(cancelled)?;
    let spec = hound::WavSpec {
        channels: 1, sample_rate, bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    // Each operation owns a distinct staging file. Dropping it on cancellation
    // cannot delete or truncate another job's successful destination.
    let parent = path.parent().filter(|p| !p.as_os_str().is_empty()).unwrap_or_else(|| Path::new("."));
    let mut stage = tempfile::NamedTempFile::new_in(parent)
        .map_err(|error| format!("Failed to stage vocals WAV: {error}"))?;
    {
        let mut writer = hound::WavWriter::new(stage.as_file_mut(), spec)
            .map_err(|error| format!("Failed to create staged WAV: {error}"))?;
        for (i, &sample) in samples.iter().enumerate() {
            if i % 4_096 == 0 { check_cancelled(cancelled)?; }
            let clipped = sample.clamp(-1.0, 1.0);
            writer.write_sample((clipped * i16::MAX as f32).round() as i16)
                .map_err(|error| format!("Failed to write WAV sample: {error}"))?;
        }
        check_cancelled(cancelled)?;
        writer.finalize().map_err(|error| format!("Failed to finalize WAV: {error}"))?;
    }
    check_cancelled(cancelled)?;
    // tempfile 3.27.0 persist atomically replaces an existing destination;
    // no failing/cancelling job ever unlinks a shared published path.
    stage.persist(path).map_err(|error| format!("Failed to publish staged WAV: {error}"))?;
    Ok(())
}

fn interleaved_to_planar_stereo(interleaved: &[f32], channels: u16, cancelled: Option<&AtomicBool>) -> Result<(Vec<f32>, Vec<f32>), String> {
    check_cancelled(cancelled)?;
    if channels == 0 { return Err("WAV has no channels".into()); }
    let channels = channels as usize;
    let frames = interleaved.len() / channels;
    let mut left = Vec::with_capacity(frames);
    let mut right = Vec::with_capacity(frames);
    for frame in 0..frames {
        if frame % 4_096 == 0 { check_cancelled(cancelled)?; }
        let base = frame * channels;
        left.push(interleaved[base]);
        right.push(interleaved[base + if channels > 1 { 1 } else { 0 }]);
    }
    check_cancelled(cancelled)?;
    Ok((left, right))
}

fn resample_linear(input: &[f32], from_rate: u32, to_rate: u32, cancelled: Option<&AtomicBool>) -> Result<Vec<f32>, String> {
    check_cancelled(cancelled)?;
    if from_rate == 0 || to_rate == 0 { return Err("Invalid sample rate".into()); }
    if from_rate == to_rate || input.is_empty() {
        let mut out = Vec::with_capacity(input.len());
        for chunk in input.chunks(4_096) {
            check_cancelled(cancelled)?;
            out.extend_from_slice(chunk);
        }
        check_cancelled(cancelled)?;
        return Ok(out);
    }
    let out_len = ((input.len() as u64 * to_rate as u64) / from_rate as u64).max(1) as usize;
    let mut out = Vec::with_capacity(out_len);
    let scale = (input.len() - 1) as f64 / (out_len - 1).max(1) as f64;
    for i in 0..out_len {
        if i % 4_096 == 0 { check_cancelled(cancelled)?; }
        let source = i as f64 * scale;
        let index = source.floor() as usize;
        let frac = (source - index as f64) as f32;
        let a = input[index];
        let b = input.get(index + 1).copied().unwrap_or(a);
        out.push(a + (b - a) * frac);
    }
    check_cancelled(cancelled)?;
    Ok(out)
}

fn stereo_to_mono(left: &[f32], right: &[f32], cancelled: Option<&AtomicBool>) -> Result<Vec<f32>, String> {
    let mut mono = Vec::with_capacity(left.len().min(right.len()));
    for (i, (&l, &r)) in left.iter().zip(right.iter()).enumerate() {
        if i % 4_096 == 0 { check_cancelled(cancelled)?; }
        mono.push((l + r) * 0.5);
    }
    check_cancelled(cancelled)?;
    Ok(mono)
}

fn normalize_samples(samples: &[f32], peak: f32, cancelled: Option<&AtomicBool>) -> Result<Vec<f32>, String> {
    let mut output = Vec::with_capacity(samples.len());
    for (i, &sample) in samples.iter().enumerate() {
        if i % 4_096 == 0 { check_cancelled(cancelled)?; }
        output.push(sample / peak);
    }
    check_cancelled(cancelled)?;
    Ok(output)
}

fn build_session(onnx_path: &Path) -> Result<(Session, String), String> {
    let want_dml = prefer_directml();

    let builder = Session::builder()
        .map_err(|error| format!("ORT session builder: {error}"))?
        .with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level3)
        .map_err(|error| format!("ORT optimization: {error}"))?;

    let mut provider_label = "cpu".to_owned();
    #[cfg(windows)]
    let mut builder = if want_dml {
        let providers = [ort::ep::DirectML::default().build()];
        match builder.with_execution_providers(providers) {
            Ok(configured) => {
                provider_label = "directml".to_owned();
                configured
            }
            Err(error) => {
                log::warn!("Vocals DirectML unavailable, falling back to CPU: {error}");
                Session::builder()
                    .map_err(|error| format!("ORT session builder: {error}"))?
                    .with_optimization_level(ort::session::builder::GraphOptimizationLevel::Level3)
                    .map_err(|error| format!("ORT optimization: {error}"))?
            }
        }
    } else {
        builder
    };
    #[cfg(not(windows))]
    let mut builder = {
        let _ = want_dml;
        builder
    };

    let session = builder
        .commit_from_file(onnx_path)
        .map_err(|error| format!("Failed to load MDX ONNX: {error}"))?;
    Ok((session, provider_label))
}

fn check_cancelled(cancelled: Option<&AtomicBool>) -> Result<(), String> {
    if cancelled.is_some_and(|flag| flag.load(Ordering::Acquire)) {
        return Err(TranscriptionError::Cancelled.to_string());
    }
    Ok(())
}

fn get_or_create_session(
    onnx_path: &Path,
    cancelled: Option<&AtomicBool>,
) -> Result<(std::sync::MutexGuard<'static, Option<CachedSession>>, String, bool), String> {
    get_or_create_session_observed(onnx_path, cancelled, None)
}

// The observer is used by the regression to establish actual lock contention,
// not just that a worker thread was spawned before setting cancellation.
fn get_or_create_session_observed(
    onnx_path: &Path,
    cancelled: Option<&AtomicBool>,
    on_contended: Option<&dyn Fn()>,
) -> Result<(std::sync::MutexGuard<'static, Option<CachedSession>>, String, bool), String> {
    let mut cache = loop {
        check_cancelled(cancelled)?;
        match SESSION_CACHE.try_lock() {
            Ok(guard) => break guard,
            Err(std::sync::TryLockError::WouldBlock) => {
                if let Some(observer) = on_contended { observer(); }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err("Session cache lock poisoned".to_string());
            }
        }
    };
    check_cancelled(cancelled)?;
    let needs_rebuild = match cache.as_ref() {
        Some(cached) => cached.onnx_path != onnx_path,
        None => true,
    };
    if needs_rebuild {
        verify_model_file_cancellable(onnx_path, &format!("{MODEL_CDN_PREFIX}/{ONNX_FILE}"), cancelled)?;
        check_cancelled(cancelled)?;
        // ORT session creation is one opaque native call. We cannot interrupt
        // that call, but cancellation prevents installation and inference after it.
        let (session, provider) = build_session(onnx_path)?;
        check_cancelled(cancelled)?;
        *cache = Some(CachedSession {
            onnx_path: onnx_path.to_path_buf(),
            session,
            provider: provider.clone(),
        });
        return Ok((cache, provider, true));
    }
    let provider = cache
        .as_ref()
        .map(|c| c.provider.clone())
        .unwrap_or_else(|| "cpu".into());
    Ok((cache, provider, false))
}

/// Isolate vocals using an explicit model directory (smoke / tests).
pub fn isolate_vocals_with_model(
    model_path: &Path,
    input_wav: &Path,
    output_wav: &Path,
    on_progress: Option<&mut dyn FnMut(f64) -> Result<(), String>>,
    cancelled: Option<&AtomicBool>,
) -> Result<String, String> {
    if !installed(model_path) {
        return Err(format!(
            "Vocals isolation model is not installed at {}",
            model_path.display()
        ));
    }
    isolate_vocals_at_model(
        model_path,
        input_wav,
        output_wav,
        on_progress,
        cancelled,
    )
}

/// Isolate vocals from `input_wav` into `output_wav` (16 kHz mono PCM for ASR).
pub fn isolate_vocals_to_wav(
    app: &AppHandle,
    input_wav: &Path,
    output_wav: &Path,
    on_progress: Option<&mut dyn FnMut(f64) -> Result<(), String>>,
    cancelled: Option<&AtomicBool>,
) -> Result<String, String> {
    let model_path = model_dir(app)?;
    if !installed(&model_path) {
        return Err(
            "Vocals isolation model is not installed. Download it in transcription settings."
                .into(),
        );
    }
    isolate_vocals_at_model(
        &model_path,
        input_wav,
        output_wav,
        on_progress,
        cancelled,
    )
}

fn isolate_vocals_at_model(
    model_path: &Path,
    input_wav: &Path,
    output_wav: &Path,
    mut on_progress: Option<&mut dyn FnMut(f64) -> Result<(), String>>,
    cancelled: Option<&AtomicBool>,
) -> Result<String, String> {
    let onnx_path = model_path.join(ONNX_FILE);

    check_cancelled(cancelled)?;
    ensure_ort_loaded()?;
    check_cancelled(cancelled)?;

    let (interleaved, sample_rate, channels) = read_wav_f32(input_wav, cancelled)?;
    if channels == 0 {
        return Err("WAV has no channels".to_string());
    }
    let (left, right) = interleaved_to_planar_stereo(&interleaved, channels, cancelled)?;
    let left = resample_linear(&left, sample_rate, SAMPLE_RATE, cancelled)?;
    let right = resample_linear(&right, sample_rate, SAMPLE_RATE, cancelled)?;
    let total_len = left.len().min(right.len());
    let left = &left[..total_len];
    let right = &right[..total_len];

    let mut peak = 0.0f32;
    for (i, sample) in left.iter().chain(right.iter()).enumerate() {
        if i % 4_096 == 0 { check_cancelled(cancelled)?; }
        peak = peak.max(sample.abs());
    }
    let peak = peak.max(1e-8);
    let left_n = normalize_samples(left, peak, cancelled)?;
    let right_n = normalize_samples(right, peak, cancelled)?;

    let (mut cache, active_provider, _session_rebuilt) = get_or_create_session(&onnx_path, cancelled)?;
    let session = &mut cache
        .as_mut()
        .ok_or_else(|| "ORT session is missing".to_string())?
        .session;

    let n_sample = total_len;
    let pad = GEN_SIZE - (n_sample % GEN_SIZE);
    let mut mix_l = vec![0.0f32; TRIM + n_sample + pad + TRIM];
    let mut mix_r = vec![0.0f32; TRIM + n_sample + pad + TRIM];
    mix_l[TRIM..TRIM + n_sample].copy_from_slice(&left_n);
    mix_r[TRIM..TRIM + n_sample].copy_from_slice(&right_n);

    let mut out_l = vec![0.0f32; n_sample + pad];
    let mut out_r = vec![0.0f32; n_sample + pad];

    let chunk_count = ((n_sample + pad) / GEN_SIZE).max(1);
    let mut planner = RealFftPlanner::<f32>::new();
    let mut chunk_index = 0usize;
    let mut i = 0usize;
    while i < n_sample + pad {
        check_cancelled(cancelled)?;

        let end = i + CHUNK_SIZE;
        if end > mix_l.len() {
            break;
        }
        let chunk_l = &mix_l[i..end];
        let chunk_r = &mix_r[i..end];

        let mut left_spec = vec![0.0f32; DIM_F * DIM_T * 2];
        let mut right_spec = vec![0.0f32; DIM_F * DIM_T * 2];
        stft_channel(chunk_l, &mut planner, &mut left_spec, cancelled)?;
        stft_channel(chunk_r, &mut planner, &mut right_spec, cancelled)?;
        let spek = pack_stereo_spectrogram(&left_spec, &right_spec, cancelled)?;

        let input_tensor = Tensor::from_array(([1usize, DIM_C, DIM_F, DIM_T], spek))
            .map_err(|error| format!("ORT input tensor: {error}"))?;
        check_cancelled(cancelled)?;
        let outputs = session
            .run(ort::inputs!["input" => input_tensor])
            .map_err(|error| format!("MDX inference: {error}"))?;
        // A revoked request must not perform host iSTFT after opaque inference.
        check_cancelled(cancelled)?;
        let (_shape, data) = outputs[0]
            .try_extract_tensor::<f32>()
            .map_err(|error| format!("MDX output extract: {error}"))?;

        let (wav_l, wav_r) = unpack_and_istft(data, &mut planner, cancelled)?;
        check_cancelled(cancelled)?;
        // Drop STFT edge trim; keep GEN_SIZE samples.
        let keep = &wav_l[TRIM..TRIM + GEN_SIZE];
        let keep_r = &wav_r[TRIM..TRIM + GEN_SIZE];
        let dst = i;
        if dst + GEN_SIZE <= out_l.len() {
            out_l[dst..dst + GEN_SIZE].copy_from_slice(keep);
            out_r[dst..dst + GEN_SIZE].copy_from_slice(keep_r);
        }

        chunk_index += 1;
        if let Some(callback) = on_progress.as_deref_mut() {
            let chunk_ratio = chunk_index as f64 / chunk_count as f64;
            // Reserve the final percent for post-processing (resample + WAV write).
            let display_ratio = (chunk_ratio * 0.99).min(0.99);
            callback(display_ratio)?;
        }
        i += GEN_SIZE;
    }

    // Release the session cache lock before post-processing so other jobs
    // cannot deadlock waiting for the same mutex.
    drop(cache);

    out_l.truncate(n_sample);
    out_r.truncate(n_sample);
    for (i, sample) in out_l.iter_mut().chain(out_r.iter_mut()).enumerate() {
        if i % 4_096 == 0 { check_cancelled(cancelled)?; }
        *sample *= peak;
    }

    check_cancelled(cancelled)?;

    let mono = stereo_to_mono(&out_l, &out_r, cancelled)?;
    let mono_16k = resample_linear(&mono, SAMPLE_RATE, ASR_SAMPLE_RATE, cancelled)?;

    check_cancelled(cancelled)?;

    if let Some(parent) = output_wav.parent() {
        fs::create_dir_all(parent)
            .map_err(|error| format!("Failed to create output directory: {error}"))?;
    }

    if let Some(callback) = on_progress.as_deref_mut() {
        callback(0.995)?;
    }

    write_wav_f32_mono(output_wav, &mono_16k, ASR_SAMPLE_RATE, cancelled)?;

    if let Some(callback) = on_progress.as_deref_mut() {
        callback(1.0)?;
    }

    Ok(active_provider)
}

/// Path for vocals WAV next to the clip mix WAV.
pub fn vocals_output_path(input_wav: &Path) -> PathBuf {
    input_wav
        .parent()
        .unwrap_or_else(|| Path::new("."))
        .join(format!("{}-vocals.wav",input_wav.file_stem().and_then(|s|s.to_str()).unwrap_or("transcribe-audio")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunk_geometry_matches_uvr() {
        assert_eq!(CHUNK_SIZE, 261_120);
        assert_eq!(TRIM, 3_840);
        assert_eq!(GEN_SIZE, 253_440);
        assert_eq!(N_BINS, 3_841);
    }

    #[test]
    fn resample_preserves_silence_length_ratio() {
        let input = vec![0.0f32; 44_100];
        let out = resample_linear(&input, 44_100, 16_000, None).unwrap();
        assert!((out.len() as i32 - 16_000).abs() <= 1);
    }

    #[test]
    fn reflect_pad_symmetric() {
        let input = vec![1.0f32, 2.0, 3.0, 4.0];
        let padded = reflect_pad(&input, 2);
        assert_eq!(padded, vec![3.0, 2.0, 1.0, 2.0, 3.0, 4.0, 3.0, 2.0]);
    }

    #[test]
    fn gen_size_covers_full_track() {
        let total_len = 500_000usize;
        let pad = GEN_SIZE - (total_len % GEN_SIZE);
        let mut covered = 0usize;
        let mut i = 0usize;
        while i < total_len + pad {
            covered += GEN_SIZE;
            i += GEN_SIZE;
        }
        assert!(covered >= total_len);
    }
    #[test]
    fn privacy_vocals_preprocessing_checks_cancel_before_and_during_work() {
        let source = vec![0.125f32; 48_000];
        let cancelled = AtomicBool::new(true);
        assert!(resample_linear(&source, 16_000, 44_100, Some(&cancelled)).is_err());
        assert!(interleaved_to_planar_stereo(&source, 1, Some(&cancelled)).is_err());
        assert!(normalize_samples(&source, 0.5, Some(&cancelled)).is_err());
        assert!(stereo_to_mono(&source, &source, Some(&cancelled)).is_err());
        let dir = tempfile::tempdir().unwrap();
        let wav = dir.path().join("source.wav");
        let mut writer = hound::WavWriter::create(&wav, hound::WavSpec {
            channels: 1, sample_rate: 16_000, bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        }).unwrap();
        writer.write_sample(123i16).unwrap();
        writer.finalize().unwrap();
        assert!(read_wav_f32(&wav, Some(&cancelled)).is_err());
        cancelled.store(false, Ordering::Release);
        assert_eq!(read_wav_f32(&wav, Some(&cancelled)).unwrap().0.len(), 1);
        assert_eq!(resample_linear(&source, 16_000, 44_100, Some(&cancelled)).unwrap().len(), 132_300);
        let output = dir.path().join("output.wav");
        cancelled.store(true, Ordering::Release);
        std::fs::write(&output, b"existing successful job bytes").unwrap();
        assert!(write_wav_f32_mono(&output, &source, 16_000, Some(&cancelled)).is_err());
        assert_eq!(std::fs::read(&output).unwrap(), b"existing successful job bytes");
        cancelled.store(false, Ordering::Release);
        write_wav_f32_mono(&output, &source, 16_000, Some(&cancelled)).unwrap();
        assert_eq!(read_wav_f32(&output, None).unwrap().0.len(), source.len());
    }

    #[test]
    fn privacy_session_cache_wait_releases_on_cancellation() {
        use std::sync::{Arc, mpsc};
        let guard = SESSION_CACHE.lock().unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let worker_flag = cancelled.clone();
        let (tx, rx) = mpsc::channel();
        let (contended_tx, contended_rx) = mpsc::channel();
        let worker = std::thread::spawn(move || {
            let on_contended = || { let _ = contended_tx.send(()); };
            let result = get_or_create_session_observed(
                Path::new("not-a-model.onnx"), Some(&worker_flag), Some(&on_contended))
                .map(|_| ()).map_err(|error| error);
            let _ = tx.send(result);
        });
        // The worker must actually encounter WouldBlock while this test owns
        // SESSION_CACHE. A fixed sleep would not prove that on a busy runner.
        contended_rx.recv_timeout(Duration::from_secs(1))
            .expect("Worker did not enter the session-cache wait loop");
        cancelled.store(true, Ordering::Release);
        let result = rx.recv_timeout(Duration::from_millis(500));
        drop(guard);
        worker.join().unwrap();
        let message = result.expect("Cancellation did not interrupt the session-cache waiter")
            .expect_err("Cancelled waiter unexpectedly acquired an ORT session");
        assert!(message.to_lowercase().contains("cancel"), "{message}");
    }

}
