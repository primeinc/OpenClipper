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
            clock.next(frame, time_base)?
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
