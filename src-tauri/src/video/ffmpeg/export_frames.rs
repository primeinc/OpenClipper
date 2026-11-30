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
        let scaler = self.scaler.get_or_insert(
            Scaler::get(frame.format(), width, height, Pixel::RGBA, width, height, Flags::BILINEAR)
                .map_err(|e| format!("Cannot convert decoded video picture: {e}"))?,
        );
        scaler.cached(frame.format(), width, height, Pixel::RGBA, width, height, Flags::BILINEAR);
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

struct PresentationWindow<'a, F> {
    start: f64,
    end: f64,
    time_base: f64,
    packer: PicturePacker,
    pending: Option<(Video, f64)>,
    sequence: u32,
    emit: &'a mut F,
}

impl<F: FnMut(Vec<u8>) -> Result<(), String>> PresentationWindow<'_, F> {
    fn push(&mut self, frame: Video) -> Result<bool, String> {
        let pts = frame.timestamp().ok_or("Decoded picture has no presentation timestamp")? as f64 * self.time_base;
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
        let declared = frame.packet().duration as f64 * self.time_base;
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
                if window.push(frame)? { return Ok(true); }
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
    path: &Path, video_ordinal: usize, start: f64, end: f64, cancel: &AtomicBool,
    mut emit: impl FnMut(Vec<u8>) -> Result<(), String>,
) -> Result<(), String> {
    if !start.is_finite() || !end.is_finite() || end <= start || start < 0.0 {
        return Err("Invalid native export frame window".into());
    }
    check_cancel(cancel)?;
    ensure_ffmpeg_init()?;
    let mut input = ffmpeg::format::input(path).map_err(|e| format!("Cannot open export video: {e}"))?;
    // The ordinal matches Input.getVideoTracks() in the prepared container,
    // not the container's arbitrary track identifier.
    let stream = input.streams().filter(|s| s.parameters().medium() == Type::Video)
        .nth(video_ordinal).ok_or("Selected export video track is missing")?;
    let stream_index = stream.index();
    let time_base = f64::from(stream.time_base());
    if !time_base.is_finite() || time_base <= 0.0 { return Err("Invalid video time base".into()); }
    let rotation = stream_rotation(&stream);
    let mut decoder = ffmpeg::codec::context::Context::from_parameters(stream.parameters())
        .and_then(|c| c.decoder().video()).map_err(|e| format!("Cannot open native video decoder: {e}"))?;
    // FFmpeg's native software decoder, no hardware device/context. Seeking
    // precedes the selected boundary so a straddling frame remains available.
    if start > 0.0 {
        let target = (start * 1_000_000.0).floor() as i64;
        if input.seek(target, ..target).is_err() {
            // Reopen at file start rather than continue with a failed demux seek.
            input = ffmpeg::format::input(path).map_err(|e| format!("Cannot reopen export video: {e}"))?;
        }
        decoder.flush();
    }
    let mut window = PresentationWindow {
        start, end, time_base, packer: PicturePacker { rotation, scaler: None },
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
