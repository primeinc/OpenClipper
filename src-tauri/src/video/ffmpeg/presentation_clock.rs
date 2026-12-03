//! Shared presentation clock for native vision and native export.
//! A decoded picture's original packet PTS may not be its presentation time.
//! Keep the existing validated nominal-cadence recovery in one place.
use ffmpeg_next as ffmpeg;
use ffmpeg::{frame::Video, Packet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

fn check_cancel(cancel: &AtomicBool) -> Result<(), String> {
    if cancel.load(Ordering::Acquire) { Err("Video presentation clock cancelled".into()) } else { Ok(()) }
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

    fn next(&mut self, frame: &Video) -> Result<(usize, i64), String> {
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
        Ok((original, ticks))
    }

    fn finish(&self) -> Result<(), String> {
        if self.pictures != self.cadence.packets {
            return Err(format!("Nominal video clock requires {} pictures, decoded {}", self.cadence.packets, self.pictures));
        }
        Ok(())
    }
}

pub(crate) struct PictureClock {
    nominal: Option<NominalPictureClock>,
}

impl PictureClock {
    pub(crate) fn prepare(
        input: &mut ffmpeg::format::context::Input,
        path: &Path,
        stream_index: usize,
        codec_id: ffmpeg::codec::Id,
        has_b_frames: bool,
        cancel: &AtomicBool,
    ) -> Result<Self, String> {
        let nominal = if has_b_frames && codec_id == ffmpeg::codec::Id::H264
            && input.format().name().split(',').any(|name| name == "mov") {
            let cadence = nominal_cadence(input, stream_index, cancel)?;
            *input = ffmpeg::format::input(path).map_err(|e| format!("Cannot reopen video: {e}"))?;
            cadence.map(NominalPictureClock::new).transpose()?
        } else { None };
        Ok(Self { nominal })
    }

    pub(crate) fn timestamp(&mut self, frame: &Video, time_base: f64) -> Result<f64, String> {
        let pts = if let Some(clock) = self.nominal.as_mut() {
            clock.next(frame)?.1 as f64 * time_base
        } else {
            frame.timestamp().ok_or("Decoded picture has no presentation timestamp")? as f64 * time_base
        };
        if !pts.is_finite() { return Err("Decoded picture has an invalid presentation timestamp".into()); }
        Ok(pts)
    }

    pub(crate) fn nominal_duration(&self, time_base: f64) -> Option<f64> {
        self.nominal.as_ref().map(|clock| clock.cadence.step as f64 * time_base)
    }

    pub(crate) fn requires_full_decode(&self) -> bool { self.nominal.is_some() }

    pub(crate) fn finish(&self) -> Result<(), String> {
        if let Some(clock) = self.nominal.as_ref() { clock.finish()?; }
        Ok(())
    }
}

// A lossless MOV composition table repair. The decoded picture order supplies
// each original packet's presentation timestamp; shifting the decode clock
// by the maximum reordering lead keeps every muxed PTS >= DTS. No image is
// re-encoded, and other streams retain their original timestamps.
pub(crate) struct NominalComposition {
    first: i64,
    step: i64,
    presentation: Vec<i64>,
    decode_lead: i64,
}

impl NominalComposition {
    pub(crate) fn apply(&self, packet: &mut Packet) -> Result<(), String> {
        let original = packet.pts().ok_or("Missing nominal packet PTS")?;
        if packet.dts() != Some(original) {
            return Err("Nominal packet decode identity changed".into());
        }
        let index = original.checked_sub(self.first)
            .filter(|offset| *offset >= 0 && *offset % self.step == 0)
            .and_then(|offset| usize::try_from(offset / self.step).ok())
            .ok_or("Invalid nominal packet identity")?;
        let pts = *self.presentation.get(index).ok_or("Nominal packet identity out of range")?;
        let dts = original.checked_sub(self.decode_lead).ok_or("Nominal DTS overflow")?;
        if pts < dts { return Err("Nominal composition offset is negative".into()); }
        packet.set_pts(Some(pts));
        packet.set_dts(Some(dts));
        Ok(())
    }
}

fn collect_composition(
    decoder: &mut ffmpeg::decoder::Video,
    clock: &mut NominalPictureClock,
    presentation: &mut [i64],
    cancel: &AtomicBool,
) -> Result<(), String> {
    loop {
        check_cancel(cancel)?;
        let mut frame = Video::empty();
        match decoder.receive_frame(&mut frame) {
            Ok(()) => {
                let (index, ticks) = clock.next(&frame)?;
                presentation[index] = ticks;
            }
            Err(ffmpeg::Error::Eof) => return Ok(()),
            Err(ffmpeg::Error::Other { errno }) if errno == ffmpeg::error::EAGAIN => return Ok(()),
            Err(e) => return Err(format!("Cannot recover video composition order: {e}")),
        }
    }
}

/// Only the existing validated nominal-cadence policy can authorize a repair.
/// Normal composition offsets and variable cadence never enter this path.
/// The input is rewound before returning so packet-copy callers can seek or
/// iterate as usual.
pub(crate) fn recover_nominal_composition(
    input: &mut ffmpeg::format::context::Input,
    path: &Path,
    stream_index: usize,
    cancel: &AtomicBool,
) -> Result<Option<NominalComposition>, String> {
    let stream = input.stream(stream_index).ok_or("Missing video stream")?;
    let codec_id = stream.parameters().id();
    if codec_id != ffmpeg::codec::Id::H264
        || !input.format().name().split(',').any(|name| name == "mov") {
        return Ok(None);
    }
    let mut decoder = ffmpeg::codec::context::Context::from_parameters(stream.parameters())
        .and_then(|context| context.decoder().video())
        .map_err(|e| format!("Cannot open composition decoder: {e}"))?;
    let clock = PictureClock::prepare(input, path, stream_index, codec_id, decoder.has_b_frames(), cancel)?;
    let Some(mut nominal) = clock.nominal else { return Ok(None); };
    let mut presentation = Vec::new();
    presentation.try_reserve_exact(nominal.cadence.packets)
        .map_err(|_| "Cannot allocate composition timestamp table")?;
    presentation.resize(nominal.cadence.packets, 0);
    loop {
        check_cancel(cancel)?;
        let mut packet = Packet::empty();
        match packet.read(input) {
            Ok(()) => {}
            Err(ffmpeg::Error::Eof) => break,
            Err(e) => return Err(format!("Cannot read nominal video packet: {e}")),
        }
        if packet.stream() != stream_index { continue; }
        decoder.send_packet(&packet).map_err(|e| format!("Cannot submit nominal video packet: {e}"))?;
        collect_composition(&mut decoder, &mut nominal, &mut presentation, cancel)?;
    }
    decoder.send_eof().map_err(|e| format!("Cannot drain composition decoder: {e}"))?;
    collect_composition(&mut decoder, &mut nominal, &mut presentation, cancel)?;
    nominal.finish()?;
    let mut decode_lead = 0i64;
    for (index, pts) in presentation.iter().enumerate() {
        let original = i64::try_from(index).ok()
            .and_then(|n| n.checked_mul(nominal.cadence.step))
            .and_then(|offset| nominal.cadence.first.checked_add(offset))
            .ok_or("Nominal packet timestamp overflow")?;
        decode_lead = decode_lead.max(original.checked_sub(*pts).ok_or("Nominal composition offset overflow")?);
    }
    *input = ffmpeg::format::input(path).map_err(|e| format!("Cannot reopen composition source: {e}"))?;
    // A genuinely non-reordered stream needs no rewritten timestamps.
    if decode_lead == 0 { return Ok(None); }
    Ok(Some(NominalComposition {
        first: nominal.cadence.first,
        step: nominal.cadence.step,
        presentation,
        decode_lead,
    }))
}
