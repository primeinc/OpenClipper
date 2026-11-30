//! Software-decoded, owned export pictures. Packet PTS never labels a different picture.
//! FFmpeg receives compressed packets in decode order and emits refcounted AVFrames in
//! presentation order. Copy the actual picture and its best-effort PTS as one receipt.
//! Sources: rust-ffmpeg 686fda20882c930b6092cf970c68e66cc94cdd8b:
//! codec/decoder/opened.rs, util/frame/{mod,video}.rs, codec/packet/packet.rs.
use super::frames::ensure_ffmpeg_init;
use crate::video::smart_crop::{decode::stream_rotation, vision_logic::Rotation};
use ffmpeg_next as ffmpeg;
use ffmpeg::{format::Pixel, frame::Video, media::Type, Packet};
use ffmpeg::software::scaling::{context::Context as Scaler, flag::Flags};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

const HEADER_BYTES: usize = 64;
const MAX_FRAME_BYTES: usize = 128 * 1024 * 1024;

// Shared with native-export-frames.util.ts. Packed planes, no native strides.
// The format codes map directly to Mediabunny VideoSample public pixel formats.
fn planar_format(pixel: Pixel) -> Option<(u32, usize)> {
    Some(match pixel {
        Pixel::YUV420P | Pixel::YUVJ420P => (1, 1),
        Pixel::YUV420P10LE => (2, 2),
        Pixel::YUV420P12LE => (3, 2),
        Pixel::YUV422P | Pixel::YUVJ422P => (4, 1),
        Pixel::YUV422P10LE => (5, 2),
        Pixel::YUV422P12LE => (6, 2),
        Pixel::YUV444P | Pixel::YUVJ444P => (7, 1),
        Pixel::YUV444P10LE => (8, 2),
        Pixel::YUV444P12LE => (9, 2),
        _ => return None,
    })
}

fn copy_plane(frame: &Video, plane: usize, row_bytes: usize, out: &mut Vec<u8>) -> Result<(), String> {
    let rows = frame.plane_height(plane) as usize;
    let stride = frame.stride(plane);
    // AVFrame supports negative strides. The safe rust-ffmpeg data accessor
    // uses usize strides; do not call it on a negative/invalid native layout.
    if stride < row_bytes || stride > MAX_FRAME_BYTES || rows > MAX_FRAME_BYTES / stride {
        return Err("Invalid decoded video plane stride".into());
    }
    let data = frame.data(plane);
    for row in 0..rows {
        out.extend_from_slice(&data[row * stride..row * stride + row_bytes]);
    }
    Ok(())
}

struct PicturePacker {
    rotation: Rotation,
    scaler: Option<Scaler>,
}

impl PicturePacker {
    fn pack(&mut self, frame: &Video, pts: f64, duration: f64, sequence: u32) -> Result<Vec<u8>, String> {
        let (width, height) = (frame.width(), frame.height());
        if width == 0 || height == 0 || (width as u64) * (height as u64) * 4 > MAX_FRAME_BYTES as u64 {
            return Err("Unsupported decoded frame dimensions".into());
        }
        let sar = frame.aspect_ratio();
        let display_width = if sar.numerator() > 0 && sar.denominator() > 0 {
            ((width as f64 * f64::from(sar)).round() as u32).max(1)
        } else { width };
        // The CICP numeric values are defined by FFmpeg n8.1.2, libavutil/pixfmt.h.
        let primaries: ffmpeg::ffi::AVColorPrimaries = frame.color_primaries().into();
        let transfer: ffmpeg::ffi::AVColorTransferCharacteristic = frame.color_transfer_characteristic().into();
        let matrix: ffmpeg::ffi::AVColorSpace = frame.color_space().into();
        let range: ffmpeg::ffi::AVColorRange = frame.color_range().into();
        let full_range = range as u32 == 2 || matches!(frame.format(), Pixel::YUVJ420P | Pixel::YUVJ422P | Pixel::YUVJ444P);
        let mut out = vec![0u8; HEADER_BYTES];
        let (w, h, dw, dh, format, matrix, full_range) = if self.rotation == Rotation::R0 {
            if let Some((code, bytes)) = planar_format(frame.format()) {
                for plane in 0..3 {
                    copy_plane(frame, plane, frame.plane_width(plane) as usize * bytes, &mut out)?;
                }
                (width, height, display_width, height, code, matrix as u32, full_range)
            } else {
                self.pack_rgba(frame, display_width, &mut out)?
            }
        } else {
            self.pack_rgba(frame, display_width, &mut out)?
        };
        if out.len() > MAX_FRAME_BYTES + HEADER_BYTES {
            return Err("Decoded frame exceeds the transport limit".into());
        }
        for (i, value) in [1, sequence, w, h, dw, dh, format, primaries as u32, transfer as u32, matrix, u32::from(full_range), 0].into_iter().enumerate() {
            out[i * 4..i * 4 + 4].copy_from_slice(&value.to_le_bytes());
        }
        out[48..56].copy_from_slice(&pts.to_le_bytes());
        out[56..64].copy_from_slice(&duration.to_le_bytes());
        Ok(out)
    }

    fn pack_rgba(&mut self, frame: &Video, display_width: u32, out: &mut Vec<u8>) -> Result<(u32, u32, u32, u32, u32, u32, bool), String> {
        let (width, height) = (frame.width(), frame.height());
        if self.scaler.as_ref().is_none_or(|scaler| scaler.input().format != frame.format() || scaler.input().width != width || scaler.input().height != height) {
            self.scaler = Some(Scaler::get(frame.format(), width, height, Pixel::RGBA, width, height, Flags::BILINEAR)
                .map_err(|e| format!("Cannot convert decoded video picture: {e}"))?);
        }
        let scaler = self.scaler.as_mut().ok_or("Missing video picture scaler")?;
        let mut rgba = Video::empty();
        scaler.run(frame, &mut rgba).map_err(|e| format!("Cannot convert decoded video picture: {e}"))?;
        if self.rotation == Rotation::R0 {
            copy_plane(&rgba, 0, width as usize * 4, out)?;
            return Ok((width, height, display_width, height, 10, 0, true));
        }
        let mut pixels = Vec::new();
        copy_plane(&rgba, 0, width as usize * 4, &mut pixels)?;
        let image = image::ImageBuffer::<image::Rgba<u8>, Vec<u8>>::from_raw(width, height, pixels)
            .ok_or("Invalid rotated frame size")?;
        let rotated = match self.rotation {
            Rotation::R90 => image::imageops::rotate90(&image),
            Rotation::R180 => image::imageops::rotate180(&image),
            Rotation::R270 => image::imageops::rotate270(&image),
            Rotation::R0 => image,
        };
        let (w, h) = rotated.dimensions();
        out.extend_from_slice(rotated.as_raw());
        let (dw, dh) = if matches!(self.rotation, Rotation::R90 | Rotation::R270) { (height, display_width) } else { (display_width, height) };
        Ok((w, h, dw, dh, 10, 0, true))
    }
}

fn check_cancel(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Acquire) { Err("Export frame stream cancelled".into()) } else { Ok(()) }
}

// A MOV/MP4 H.264 stream can contain reordered pictures despite having no
// composition timestamps. FFmpeg still emits the actual pictures in display
// order, but best_effort_timestamp then contains decode-clock gaps/inversions.
// Recover only a fully observed one-packet-per-picture constant-rate clock.
// Do not apply this policy to variable cadence or genuine composition offsets.
struct NominalCadence {
    first: i64,
    step: i64,
    packets: usize,
}

fn nominal_cadence(
    input: &mut ffmpeg::format::context::Input,
    stream_index: usize,
    cancel: &AtomicBool,
) -> Result<Option<NominalCadence>, String> {
    let mut cadence: Option<NominalCadence> = None;
    loop {
        check_cancel(cancel)?;
        let mut packet = Packet::empty();
        match packet.read(input) {
            Ok(()) => {}
            Err(ffmpeg::Error::Eof) => break,
            Err(e) => return Err(format!("Cannot inspect source video timing: {e}")),
        }
        if packet.stream() != stream_index { continue; }
        let Some(pts) = packet.pts() else { return Ok(None); };
        if packet.dts() != Some(pts) || packet.duration() <= 0 { return Ok(None); }
        if let Some(clock) = cadence.as_mut() {
            let expected = i64::try_from(clock.packets).ok()
                .and_then(|n| n.checked_mul(clock.step))
                .and_then(|offset| clock.first.checked_add(offset));
            if expected != Some(pts) || packet.duration() != clock.step { return Ok(None); }
            clock.packets = clock.packets.checked_add(1).ok_or("Too many source video packets")?;
        } else {
            if !packet.is_key() { return Ok(None); }
            cadence = Some(NominalCadence { first: pts, step: packet.duration(), packets: 1 });
        }
    }
    Ok(cadence)
}

struct NominalPictureClock {
    cadence: NominalCadence,
    seen: Vec<bool>,
    pictures: usize,
}

impl NominalPictureClock {
    fn new(cadence: NominalCadence) -> Result<Self, String> {
        let mut seen = Vec::new();
        seen.try_reserve_exact(cadence.packets).map_err(|_| "Cannot allocate source picture identity table")?;
        seen.resize(cadence.packets, false);
        Ok(Self { cadence, seen, pictures: 0 })
    }

    fn next(&mut self, frame: &Video, time_base: f64) -> Result<f64, String> {
        // Use the unmodified packet identity carried by the decoder, not the
        // best-effort display timestamp. A lost/duplicated picture invalidates
        // the whole repaired timeline rather than shifting later pictures.
        let original = frame.pts().and_then(|pts| pts.checked_sub(self.cadence.first))
            .filter(|offset| *offset >= 0 && *offset % self.cadence.step == 0)
            .and_then(|offset| usize::try_from(offset / self.cadence.step).ok())
            .ok_or("Cannot identify a picture in the nominal source clock")?;
        let seen = self.seen.get_mut(original).ok_or("Decoded picture is outside the nominal source clock")?;
        if *seen || self.pictures >= self.cadence.packets {
            return Err("Native decoder returned a duplicate picture in the nominal source clock".into());
        }
        *seen = true;
        let ticks = i64::try_from(self.pictures).ok()
            .and_then(|n| n.checked_mul(self.cadence.step))
            .and_then(|offset| self.cadence.first.checked_add(offset))
            .ok_or("Nominal video timestamp overflow")?;
        self.pictures += 1;
        Ok(ticks as f64 * time_base)
    }

    fn finish(&self) -> Result<(), String> {
        if self.pictures != self.cadence.packets {
            return Err(format!("Nominal video clock requires {} pictures, decoded {}", self.cadence.packets, self.pictures));
        }
        Ok(())
    }
}

struct PresentationWindow<'a, F> {
    start: f64,
    end: f64,
    time_base: f64,
    nominal: Option<NominalPictureClock>,
    packer: PicturePacker,
    pending: Option<(Video, f64)>,
    sequence: u32,
    emit: &'a mut F,
}

impl<F: FnMut(Vec<u8>) -> Result<(), String>> PresentationWindow<'_, F> {
    fn push(&mut self, frame: Video) -> Result<bool, String> {
        if frame.is_corrupt() || frame.has_decode_errors() {
            return Err("Source decoder reported damaged video picture data; export was not written".into());
        }
        let pts = if let Some(clock) = self.nominal.as_mut() {
            clock.next(&frame, self.time_base)?
        } else {
            frame.timestamp().ok_or("Decoded picture has no presentation timestamp")? as f64 * self.time_base
        };
        if !pts.is_finite() {
            return Err("Decoded picture has an invalid presentation timestamp".into());
        }
        if let Some((previous, previous_pts)) = self.pending.take() {
            if pts <= previous_pts {
                return Err(format!("Native decoder returned non-increasing picture PTS: {previous_pts} then {pts}"));
            }
            self.present(previous, previous_pts, pts - previous_pts)?;
        }
        if pts >= self.end {
            return Ok(true);
        }
        self.pending = Some((frame, pts));
        Ok(false)
    }

    fn present(&mut self, frame: Video, pts: f64, interval: f64) -> Result<(), String> {
        let declared = self.nominal.as_ref().map_or_else(
            || frame.packet().duration as f64 * self.time_base,
            |clock| clock.cadence.step as f64 * self.time_base,
        );
        let duration = if declared > 0.0 { declared.min(interval) } else { interval };
        if duration <= 0.0 || !duration.is_finite() || pts + duration <= self.start || pts >= self.end {
            return Ok(());
        }
        let packed = self.packer.pack(&frame, pts, duration, self.sequence)?;
        (self.emit)(packed)?;
        self.sequence = self.sequence.checked_add(1).ok_or("Too many exported frames")?;
        Ok(())
    }

    fn finish(&mut self) -> Result<(), String> {
        if let Some((last, pts)) = self.pending.take() {
            // The last picture's declared duration is preferred; the selected
            // end bounds an otherwise unspecified final presentation interval.
            self.present(last, pts, self.end - pts)?;
        }
        if let Some(clock) = self.nominal.as_ref() { clock.finish()?; }
        if self.sequence == 0 {
            return Err("No decoded pictures intersect the selected video interval".into());
        }
        Ok(())
    }
}

fn drain<F: FnMut(Vec<u8>) -> Result<(), String>>(
    decoder: &mut ffmpeg::decoder::Video,
    window: &mut PresentationWindow<'_, F>,
    cancel: &AtomicBool,
) -> Result<bool, String> {
    loop {
        check_cancel(cancel)?;
        let mut frame = Video::empty();
        match decoder.receive_frame(&mut frame) {
            Ok(()) => {
                let outside = window.push(frame)?;
                // An inferred clock is valid only after verifying the complete
                // packet/picture bijection, including the unselected tail.
                if outside && window.nominal.is_none() { return Ok(true); }
            }
            Err(ffmpeg::Error::Eof) => return Ok(false),
            Err(ffmpeg::Error::Other { errno }) if errno == ffmpeg::error::EAGAIN => return Ok(false),
            Err(e) => return Err(format!("Native video decode failed: {e}")),
        }
    }
}

/// Decode a selected window from the native source. Read errors are not EOF.
/// The receiver supplies bounded backpressure; no whole-clip frame cache.
pub(crate) fn decode_export_frames(
    path: &Path, video_ordinal: usize, video_track_count: usize, start: f64, end: f64, cancel: &AtomicBool,
    mut emit: impl FnMut(Vec<u8>) -> Result<(), String>,
) -> Result<(), String> {
    if !start.is_finite() || !end.is_finite() || end <= start || start < 0.0 {
        return Err("Invalid native export frame window".into());
    }
    check_cancel(cancel)?;
    if !path.is_absolute() || !path.is_file() { return Err("Export source must be an existing local file".into()); }
    ensure_ffmpeg_init()?;
    let mut input = ffmpeg::format::input(path).map_err(|e| format!("Cannot open export video: {e}"))?;
    // The ordinal matches Input.getVideoTracks() in the prepared container,
    // not the container's arbitrary track identifier.
    let video_streams = input.streams().filter(|s| s.parameters().medium() == Type::Video
        && !s.disposition().contains(ffmpeg::format::stream::Disposition::ATTACHED_PIC))
        .collect::<Vec<_>>();
    if video_streams.len() != video_track_count {
        return Err(format!("Video track inventory differs between container readers: expected {video_track_count}, found {}", video_streams.len()));
    }
    let stream = video_streams.into_iter().nth(video_ordinal).ok_or("Selected export video track is missing")?;
    let stream_index = stream.index();
    let codec_id = stream.parameters().id();
    let time_base = f64::from(stream.time_base());
    if !time_base.is_finite() || time_base <= 0.0 { return Err("Invalid video time base".into()); }
    let rotation = stream_rotation(&stream);
    let mut decoder = ffmpeg::codec::context::Context::from_parameters(stream.parameters())
        .and_then(|c| c.decoder().video()).map_err(|e| format!("Cannot open native video decoder: {e}"))?;
    let nominal = if decoder.has_b_frames() && codec_id == ffmpeg::codec::Id::H264
        && input.format().name().split(',').any(|name| name == "mov") {
        let cadence = nominal_cadence(&mut input, stream_index, cancel)?;
        // Scanning stops immediately on genuine composition offsets; reopen
        // without consuming input from the actual decoder.
        input = ffmpeg::format::input(path).map_err(|e| format!("Cannot reopen export video: {e}"))?;
        cadence.map(NominalPictureClock::new).transpose()?
    } else { None };
    // A container keyframe is not necessarily an independently decodable
    // picture (open GOP recovery points can refer to earlier pictures).
    // Decode sequentially from the prepared range's beginning, then select
    // by presentation interval. This retains the picture crossing start.
    // The decoder remains bounded in memory; there is no full-frame cache.
    let mut window = PresentationWindow {
        start, end, time_base, nominal, packer: PicturePacker { rotation, scaler: None },
        pending: None, sequence: 0, emit: &mut emit,
    };
    let mut reached_end = false;
    loop {
        check_cancel(cancel)?;
        let mut packet = Packet::empty();
        match packet.read(&mut input) {
            Ok(()) => {}
            Err(ffmpeg::Error::Eof) => break,
            Err(e) => return Err(format!("Cannot read export video packet: {e}")),
        }
        if packet.stream() != stream_index { continue; }
        decoder.send_packet(&packet).map_err(|e| format!("Cannot submit export video packet: {e}"))?;
        if drain(&mut decoder, &mut window, cancel)? { reached_end = true; break; }
    }
    if !reached_end {
        decoder.send_eof().map_err(|e| format!("Cannot drain native video decoder: {e}"))?;
        drain(&mut decoder, &mut window, cancel)?;
    }
    check_cancel(cancel)?;
    window.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, process::Command, time::{SystemTime, UNIX_EPOCH}};
    struct FixtureDir(std::path::PathBuf);
    impl Drop for FixtureDir {
        fn drop(&mut self) { let _ = fs::remove_dir_all(&self.0); }
    }

    fn word(bytes: &[u8], index: usize) -> u32 {
        u32::from_le_bytes(bytes[index * 4..index * 4 + 4].try_into().unwrap())
    }

    fn timestamp(bytes: &[u8]) -> f64 {
        f64::from_le_bytes(bytes[48..56].try_into().unwrap())
    }

    fn identity(bytes: &[u8]) -> u32 {
        assert_eq!(word(bytes, 6), 1, "expected packed I420");
        let w = word(bytes, 2) as usize;
        let h = word(bytes, 3) as usize;
        assert_eq!(bytes.len(), HEADER_BYTES + w * h * 3 / 2);
        (0..8).map(|bit| {
            let x = (2 * bit + 1) * w / 16;
            if bytes[HEADER_BYTES + h / 2 * w + x] > 128 { 1 << bit } else { 0 }
        }).sum()
    }

    #[test]
    #[ignore = "requires FFmpeg and libx264 on PATH"]
    fn native_export_preserves_every_picture_across_gop_seeks() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = FixtureDir(std::env::temp_dir().join(format!("clipper-native-frames-{nonce}")));
        fs::create_dir_all(&dir.0).unwrap();
        let raw = dir.0.join("source.gray");
        let mut pixels = Vec::with_capacity(320 * 180 * 180);
        for id in 0..180u32 {
            for _ in 0..180 {
                for x in 0..320 { pixels.push(if id & (1 << (x / 40)) != 0 { 235u8 } else { 16u8 }); }
            }
        }
        fs::write(&raw, pixels).unwrap();
        for b_frames in ["0", "3"] {
            let source = dir.0.join(format!("source-{b_frames}.mp4"));
            let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "gray", "-s", "320x180", "-r", "30", "-i"])
                .arg(&raw).args(["-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", b_frames, "-b_strategy", "0", "-g", "60", "-sc_threshold", "0"])
                .arg(&source).status().unwrap();
            assert!(status.success());
            for (start, end, first, stop) in [(0.0, 6.0, 0, 180), (0.705, 5.295, 21, 159), (2.105, 4.495, 63, 135), (5.705, 6.0, 171, 180)] {
                let mut seen = Vec::new();
                decode_export_frames(&source, 0, 1, start, end, &AtomicBool::new(false), |bytes| {
                    assert_eq!(word(&bytes, 1) as usize, seen.len(), "transport sequence");
                    let id = identity(&bytes);
                    assert!((timestamp(&bytes) - id as f64 / 30.0).abs() < 0.000001, "picture/PTS mismatch");
                    seen.push(id);
                    Ok(())
                }).unwrap();
                assert_eq!(seen, (first..stop).collect::<Vec<u32>>(), "B={b_frames}: {start}..{end}");
            }
            let cancelled = AtomicBool::new(false);
            let mut seen = 0;
            assert!(decode_export_frames(&source, 0, 1, 0.0, 6.0, &cancelled, |_| {
                seen += 1;
                if seen == 3 { cancelled.store(true, Ordering::Release); }
                Ok(())
            }).unwrap_err().contains("cancelled"));
            assert_eq!(seen, 3);
        }
    }

    #[test]
    #[ignore = "requires pinned upstream media fixtures and FFmpeg"]
    fn native_export_matches_upstream_decoded_pictures() {
        use std::io::Read;
        use std::process::Stdio;
        for (var, count) in [("CLIPPER_UPSTREAM_REORDER_FIXTURE", 48usize), ("CLIPPER_UPSTREAM_VP9_FIXTURE", 60usize)] {
            let path = std::path::PathBuf::from(std::env::var(var).expect("Missing pinned fixture"));
            let mut oracle = Command::new("ffmpeg")
                .args(["-v", "error", "-noautorotate", "-i"]).arg(&path)
                .args(["-map", "0:v:0", "-an", "-fps_mode", "passthrough", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"])
                .stdout(Stdio::piped()).spawn().unwrap();
            let mut reference = oracle.stdout.take().unwrap();
            let probe = Command::new("ffprobe").args(["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp_time", "-of", "csv=p=0"])
                .arg(&path).output().unwrap();
            assert!(probe.status.success());
            let pts: Vec<f64> = String::from_utf8(probe.stdout).unwrap().lines()
                .filter_map(|line| line.split(',').next()?.trim().parse().ok()).collect();
            assert_eq!(pts.len(), count, "{var}: oracle frame count");
            let mut seen = 0;
            decode_export_frames(&path, 0, 1, 0.0, 2.0, &AtomicBool::new(false), |bytes| {
                assert_eq!(word(&bytes, 1) as usize, seen);
                assert_eq!(word(&bytes, 6), 1, "expected I420 upstream fixture");
                assert!((timestamp(&bytes) - pts[seen]).abs() < 0.000001, "{var}: wrong PTS at frame {seen}");
                let mut expected = vec![0; bytes.len() - HEADER_BYTES];
                reference.read_exact(&mut expected).unwrap();
                assert_eq!(&bytes[HEADER_BYTES..], expected.as_slice(), "{var}: wrong decoded pixels at frame {seen}");
                seen += 1;
                Ok(())
            }).unwrap();
            assert_eq!(seen, count, "{var}: missing/extra picture");
            let mut extra = [0u8; 1];
            assert_eq!(reference.read(&mut extra).unwrap(), 0);
            assert!(oracle.wait().unwrap().success());
            eprintln!("{var}: {seen} byte-exact decoded pictures and source PTS");
        }
    }

    #[test]
    #[ignore = "requires generated missing-composition-timing media"]
    fn native_export_recovers_missing_ctts_without_picture_reordering() {
        let path = std::path::PathBuf::from(std::env::var("CLIPPER_NATIVE_NO_CTTS_FIXTURE").expect("Missing no-CTTS fixture"));
        for (start, end, first, stop) in [(0.0, 6.0, 0u32, 180u32), (0.705, 5.295, 21, 159), (2.105, 4.495, 63, 135), (5.705, 6.0, 171, 180)] {
            let mut seen = Vec::new();
            decode_export_frames(&path, 0, 1, start, end, &AtomicBool::new(false), |bytes| {
                assert_eq!(word(&bytes, 1) as usize, seen.len());
                let id = identity(&bytes);
                assert!((timestamp(&bytes) - id as f64 / 30.0).abs() < 0.000001, "missing CTTS: picture {id} given PTS {}", timestamp(&bytes));
                seen.push(id);
                Ok(())
            }).unwrap();
            assert_eq!(seen, (first..stop).collect::<Vec<_>>(), "missing CTTS: {start}..{end}");
        }
    }
    #[test]
    #[ignore = "requires FFmpeg and libx264 on PATH"]
    fn native_export_preserves_vfr_and_selects_video_not_artwork() {
        let source = std::path::PathBuf::from(std::env::var("CLIPPER_NATIVE_NO_CTTS_FIXTURE").expect("Missing numbered source fixture"));
        let original = std::path::PathBuf::from(format!("{}.original.mp4", source.display()));
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = FixtureDir(std::env::temp_dir().join(format!("clipper-native-vfr-{nonce}")));
        fs::create_dir_all(&dir.0).unwrap();
        let vfr = dir.0.join("vfr.mp4");
        let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-i"])
            .arg(&original)
            .args(["-an", "-vf", "setpts=N/(30*TB)+floor(N/3)/(30*TB)", "-fps_mode", "vfr", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "3", "-b_strategy", "0", "-g", "60"])
            .arg(&vfr).status().unwrap();
        assert!(status.success());
        let probe = Command::new("ffprobe").args(["-v", "error", "-select_streams", "v:0", "-show_entries", "frame=best_effort_timestamp_time", "-of", "csv=p=0"])
            .arg(&vfr).output().unwrap();
        assert!(probe.status.success());
        let pts: Vec<f64> = String::from_utf8(probe.stdout).unwrap().lines()
            .filter_map(|line| line.split(',').next()?.trim().parse().ok()).collect();
        assert_eq!(pts.len(), 180);
        assert!(pts.windows(2).any(|p| p[1] - p[0] > 0.05), "VFR fixture must have unequal intervals");
        let mut seen = 0;
        decode_export_frames(&vfr, 0, 1, 0.0, 8.0, &AtomicBool::new(false), |bytes| {
            assert_eq!(identity(&bytes), seen as u32);
            assert!((timestamp(&bytes) - pts[seen]).abs() <= 0.000001);
            seen += 1;
            Ok(())
        }).unwrap();
        assert_eq!(seen, 180);
        let cover = dir.0.join("cover.jpg");
        let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", "-threads", "1"])
            .arg(&cover).status().unwrap();
        assert!(status.success());
        let multi = dir.0.join("two-tracks-and-cover.mp4");
        let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-i"])
            .arg(&original).arg("-i").arg(&vfr).arg("-i").arg(&cover)
            .args(["-map", "0:v", "-map", "1:v", "-map", "2:v", "-c", "copy", "-disposition:v:2", "attached_pic"])
            .arg(&multi).status().unwrap();
        assert!(status.success());
        let mut count = 0;
        decode_export_frames(&multi, 1, 2, 0.0, 8.0, &AtomicBool::new(false), |bytes| {
            assert_eq!(identity(&bytes), count as u32);
            assert!((timestamp(&bytes) - pts[count]).abs() <= 0.000001);
            count += 1;
            Ok(())
        }).unwrap();
        assert_eq!(count, 180);
        let err = decode_export_frames(&multi, 0, 1, 0.0, 1.0, &AtomicBool::new(false), |_| panic!("Wrong track inventory must not emit pictures")).unwrap_err();
        assert!(err.contains("inventory differs"), "{err}");
        eprintln!("180 VFR pictures, 180 second-track VFR pictures, attached artwork excluded, mismatched inventory rejected");
    }

    // Actual compressed stream from the upstream browser decoder reproduction:
    // lewisl9029/webcodecs-hw-decode-repro @ f308fca939566adc66c7288316b23eda46e2a351.
    // The reporter observed bad luma on 35/240 frames in Windows Edge 150 with
    // hardware decoding despite all 240 callbacks succeeding. Do not reencode
    // the source before this test, since the bitstream structure triggers it.
    #[test]
    #[ignore = "requires pinned upstream hardware-decode regression and FFmpeg"]
    fn native_export_matches_real_h264_hardware_bug_fixture() {
        use std::io::Read;
        use std::process::Stdio;
        let source = std::path::PathBuf::from(std::env::var("CLIPPER_UPSTREAM_H264_HW_FIXTURE").expect("Missing hardware bug fixture"));
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = FixtureDir(std::env::temp_dir().join(format!("clipper-native-h264-hw-{nonce}")));
        fs::create_dir_all(&dir.0).unwrap();
        let remuxed = dir.0.join("source.mp4");
        let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-fflags", "+genpts", "-r", "30", "-f", "h264", "-i"])
            .arg(&source).args(["-map", "0:v:0", "-c:v", "copy"])
            .arg(&remuxed).status().unwrap();
        assert!(status.success());
        let probe = Command::new("ffprobe").args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=pix_fmt,width,height", "-of", "default=nw=1"])
            .arg(&source).output().unwrap();
        assert!(probe.status.success());
        let info = String::from_utf8(probe.stdout).unwrap();
        assert!(info.contains("width=2780") && info.contains("height=1668"), "{info}");
        let pixel_format = info.lines().find_map(|line| line.strip_prefix("pix_fmt=")).unwrap();
        assert!(matches!(pixel_format, "yuv420p" | "yuvj420p"), "{info}");
        let mut oracle = Command::new("ffmpeg").args(["-v", "error", "-f", "h264", "-i"])
            .arg(&source)
            .args(["-map", "0:v:0", "-an", "-fps_mode", "passthrough", "-pix_fmt", pixel_format, "-f", "rawvideo", "pipe:1"])
            .stdout(Stdio::piped()).spawn().unwrap();
        let mut reference = oracle.stdout.take().unwrap();
        let mut seen = 0;
        let mut compared_bytes = 0u64;
        decode_export_frames(&remuxed, 0, 1, 0.0, 8.0, &AtomicBool::new(false), |bytes| {
            assert_eq!(word(&bytes, 1), seen);
            assert_eq!(word(&bytes, 2), 2780);
            assert_eq!(word(&bytes, 3), 1668);
            assert_eq!(word(&bytes, 6), 1);
            assert!((timestamp(&bytes) - seen as f64 / 30.0).abs() <= 0.000001);
            let mut expected = vec![0; bytes.len() - HEADER_BYTES];
            reference.read_exact(&mut expected).unwrap();
            assert_eq!(&bytes[HEADER_BYTES..], expected.as_slice(), "Actual H264 hardware-bug fixture differs at picture {seen}");
            compared_bytes += expected.len() as u64;
            seen += 1;
            Ok(())
        }).unwrap();
        assert_eq!(seen, 240);
        let mut extra = [0u8; 1];
        assert_eq!(reference.read(&mut extra).unwrap(), 0);
        assert!(oracle.wait().unwrap().success());
        eprintln!("Pinned real H264 hardware-decoder bug: {seen} pictures and {compared_bytes} pixel bytes match native software oracle; no re-encoding");
    }

    #[test]
    #[ignore = "requires FFmpeg and libx264 on PATH"]
    fn native_export_combines_packet_trim_and_picture_selection_across_gops() {
        let path = std::path::PathBuf::from(std::env::var("CLIPPER_NATIVE_NO_CTTS_FIXTURE").expect("Missing numbered source fixture"));
        let original = std::path::PathBuf::from(format!("{}.original.mp4", path.display()));
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = FixtureDir(std::env::temp_dir().join(format!("clipper-native-trim-render-{nonce}")));
        fs::create_dir_all(&dir.0).unwrap();
        let trimmed = dir.0.join("prepared.mp4");
        // This is the same Rust packet-copy stage invoked from the app.
        super::super::frames::extract_clipper_segment_to_path_blocking(
            original.to_string_lossy().into_owned(), 2.0, 5.295, &trimmed,
        ).unwrap();
        let mut seen = Vec::new();
        decode_export_frames(&trimmed, 0, 1, 0.705, 3.295, &AtomicBool::new(false), |bytes| {
            let id = identity(&bytes);
            assert!((timestamp(&bytes) - (id as f64 / 30.0 - 2.0)).abs() <= 0.000001);
            seen.push(id);
            Ok(())
        }).unwrap();
        assert_eq!(seen, (81..159).collect::<Vec<u32>>());
        eprintln!("Native range packet-copy followed by picture selection: 78 original source pictures and rebased PTS");

        // Open GOP recovery points are not necessarily independent IDRs.
        // An exact arbitrary sub-window must include the same decoded pictures
        // as a full decode from the beginning.
        let open = dir.0.join("open-gop.mp4");
        let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-i"])
            .arg(&original)
            .args(["-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-bf", "3", "-b_strategy", "0", "-g", "60", "-sc_threshold", "0", "-x264-params", "open-gop=1"])
            .arg(&open).status().unwrap();
        assert!(status.success());
        for (start, end, first, stop) in [(1.995, 2.195, 59u32, 66u32), (2.005, 2.295, 60, 69), (3.995, 4.195, 119, 126), (4.005, 4.295, 120, 129)] {
            let mut actual = Vec::new();
            decode_export_frames(&open, 0, 1, start, end, &AtomicBool::new(false), |bytes| {
                let id = identity(&bytes);
                assert!((timestamp(&bytes) - id as f64 / 30.0).abs() <= 0.000001);
                actual.push(id);
                Ok(())
            }).unwrap();
            assert_eq!(actual, (first..stop).collect::<Vec<_>>(), "open GOP {start}..{end}");
        }

        // Range selection also packet-copies from a snapped keyframe. Verify
        // that reopening that prepared file retains the selected picture set.
        let open_trimmed = dir.0.join("prepared-open.mp4");
        let snapped = super::super::frames::snap_to_keyframe_blocking(
            open.to_string_lossy().into_owned(), 2.005,
        ).unwrap();
        assert!((snapped - 2.0).abs() <= 0.000001);
        super::super::frames::extract_clipper_segment_to_path_blocking(
            open.to_string_lossy().into_owned(), snapped, 5.295, &open_trimmed,
        ).unwrap();
        let mut actual = Vec::new();
        decode_export_frames(&open_trimmed, 0, 1, 0.005, 3.295, &AtomicBool::new(false), |bytes| {
            let id = identity(&bytes);
            assert!((timestamp(&bytes) - (id as f64 / 30.0 - 2.0)).abs() <= 0.000001);
            actual.push(id);
            Ok(())
        }).unwrap();
        assert_eq!(actual, (60..159).collect::<Vec<u32>>(), "prepared open GOP");
        eprintln!("Open GOP snap + packet copy + owned decode: 99 exact source pictures");
    }

    #[test]
    #[ignore = "requires FFmpeg and libx264 on PATH"]
    fn native_export_preserves_pixel_formats_aspect_and_rotation() {
        let nonce = SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos();
        let dir = FixtureDir(std::env::temp_dir().join(format!("clipper-native-pixel-formats-{nonce}")));
        fs::create_dir_all(&dir.0).unwrap();
        for (format, code) in [("yuv420p10le", 2u32), ("yuv422p", 4u32), ("yuv444p", 7u32)] {
            let source = dir.0.join(format!("{format}.mp4"));
            let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "testsrc2=s=64x48:r=5:d=1", "-vf", "setsar=4/3",
                "-an", "-c:v", "libx264", "-pix_fmt", format, "-threads", "1"])
                .arg(&source).status().unwrap();
            assert!(status.success(), "generate {format}");
            let oracle = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error",
                "-noautorotate", "-i"]).arg(&source).args(["-map", "0:v:0", "-an",
                "-pix_fmt", format, "-fps_mode", "passthrough", "-f", "rawvideo", "-"])
                .output().unwrap();
            assert!(oracle.status.success());
            let mut offset = 0usize;
            let mut frames = 0usize;
            decode_export_frames(&source, 0, 1, 0.0, 1.0, &AtomicBool::new(false), |bytes| {
                assert_eq!((word(&bytes, 2), word(&bytes, 3)), (64, 48));
                assert_eq!((word(&bytes, 4), word(&bytes, 5)), (85, 48));
                assert_eq!(word(&bytes, 6), code);
                assert!((timestamp(&bytes) - frames as f64 / 5.0).abs() <= 0.000001);
                let pixels = &bytes[HEADER_BYTES..];
                assert_eq!(pixels, &oracle.stdout[offset..offset + pixels.len()], "{format} frame {frames}");
                offset += pixels.len();
                frames += 1;
                Ok(())
            }).unwrap();
            assert_eq!(offset, oracle.stdout.len());
            assert_eq!(frames, 5);
            eprintln!("{format}: five byte-exact pictures with non-square SAR");
        }
        let source = dir.0.join("yuv444p.mp4");
        let rotated = dir.0.join("rotate90.mp4");
        let status = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-display_rotation:v:0", "90", "-i"])
            .arg(&source).args(["-map", "0:v:0", "-c", "copy"])
            .arg(&rotated).status().unwrap();
        assert!(status.success());
        let probe = Command::new("ffprobe").args(["-v", "error", "-select_streams", "v:0", "-show_entries", "stream_side_data=rotation", "-of", "default=nw=1:nk=1"]).arg(&rotated).output().unwrap();
        assert!(probe.status.success());
        assert_eq!(String::from_utf8(probe.stdout).unwrap().trim(), "90", "Fixture must actually contain a display matrix");
        let oracle = Command::new("ffmpeg").args(["-hide_banner", "-loglevel", "error", "-noautorotate", "-i"])
            .arg(&source).args(["-map", "0:v:0", "-an", "-vf", "format=rgba,transpose=cclock", "-pix_fmt", "rgba",
                "-fps_mode", "passthrough", "-f", "rawvideo", "-"]).output().unwrap();
        assert!(oracle.status.success());
        let mut offset = 0usize;
        let mut frames = 0usize;
        decode_export_frames(&rotated, 0, 1, 0.0, 1.0, &AtomicBool::new(false), |bytes| {
            assert_eq!((word(&bytes, 2), word(&bytes, 3)), (48, 64));
            assert_eq!((word(&bytes, 4), word(&bytes, 5)), (48, 85));
            assert_eq!(word(&bytes, 6), 10);
            assert!((timestamp(&bytes) - frames as f64 / 5.0).abs() <= 0.000001);
            let pixels = &bytes[HEADER_BYTES..];
            let expected = &oracle.stdout[offset..offset + pixels.len()];
            assert_eq!(pixels, expected, "rotation picture {frames}");
            offset += pixels.len();
            frames += 1;
            Ok(())
        }).unwrap();
        assert_eq!(offset, oracle.stdout.len());
        assert_eq!(frames, 5);
        eprintln!("90-degree display rotation: five byte-exact oriented RGBA pictures");
    }

}
