pub mod border;
#[cfg(windows)]
pub mod compatible_media;
pub mod frames;
pub mod export_frames;
pub(crate) mod presentation_clock;
pub mod histogram;
pub(crate) mod transcription_audio;
pub mod resize;
pub mod static_band;
pub mod studio_clip;
pub mod studio_thumbnails;

/// Use the existing seekable custom AVIO implementation, not FFmpeg URL IO.
/// The only readable source is the file opened by Rust. Even nested FFmpeg
/// protocol opens are denied; script, playlist and multifile demuxers are not
/// allowed. Preserve common self-contained camera, archive and audio formats.
pub(crate) fn local_input<P: AsRef<std::path::Path> + ?Sized>(
    path: &P,
) -> Result<ffmpeg_next::format::context::Input, ffmpeg_next::Error> {
    let path=crate::infra::local_path::checked_local_file(path.as_ref()).map_err(|_|ffmpeg_next::Error::InvalidData)?;
    let file=std::fs::File::open(&path).map_err(|_|ffmpeg_next::Error::InvalidData)?;
    local_input_file(file, path.file_name().and_then(|s|s.to_str()))
}
pub(crate) fn local_input_file(file: std::fs::File, name: Option<&str>) -> Result<ffmpeg_next::format::context::Input,ffmpeg_next::Error> {
    let stream=ffmpeg_next::format::context::StreamIo::from_read_seek(file)?;
    let mut options=ffmpeg_next::Dictionary::new();
    options.set("protocol_whitelist","__no_external_protocol__");
    options.set("format_whitelist",concat!(
        "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpegtsraw,mpeg,mpegvideo,flv,asf,mxf,ogg,nut,",
        "dv,rm,wtv,bink,smk,roq,ivf,h264,hevc,av1,m4v,mjpeg,vc1,dirac,",
        "wav,mp3,aac,flac,ac3,eac3,dts,aiff,au,caf,amr,ape,tta,wv,mpc,mpc8,dsf,dff"
    ));
    options.set("enable_drefs","0");
    ffmpeg_next::format::input_from_stream(stream,name,Some(options))
}

#[cfg(test)]
mod privacy_media_tests {
    #[test]
    fn remote_inputs_are_rejected_before_open() {
        assert!(super::local_input("https://example.invalid/video.mp4").is_err());
    }
    #[test]
    fn seekable_custom_io_preserves_local_wav_and_aiff() {
        use std::io::Write;
        ffmpeg_next::init().unwrap();
        let dir=std::env::temp_dir().join(format!("local-media-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let wav=dir.join("fixture.wav");
        let mut writer=hound::WavWriter::create(&wav,hound::WavSpec{channels:1,sample_rate:8000,bits_per_sample:16,sample_format:hound::SampleFormat::Int}).unwrap();
        for n in 0..800 {writer.write_sample((n%64) as i16).unwrap();}
        writer.finalize().unwrap();
        let opened=super::local_input(&wav).unwrap();
        assert_eq!(opened.streams().count(),1);
        assert!(opened.io_size().unwrap_or(0)>44);
        drop(opened);
        // Single-stream AIFF: 8 kHz, mono, 16-bit, 800 samples.
        let aiff=dir.join("fixture.aiff");
        let mut file=std::fs::File::create(&aiff).unwrap();
        file.write_all(b"FORM").unwrap();
        file.write_all(&(46u32+1600).to_be_bytes()).unwrap();
        file.write_all(b"AIFFCOMM").unwrap();
        file.write_all(&18u32.to_be_bytes()).unwrap();
        file.write_all(&1u16.to_be_bytes()).unwrap();
        file.write_all(&800u32.to_be_bytes()).unwrap();
        file.write_all(&16u16.to_be_bytes()).unwrap();
        file.write_all(&[0x40,0x0b,0xfa,0,0,0,0,0,0,0]).unwrap();
        file.write_all(b"SSND").unwrap();
        file.write_all(&1608u32.to_be_bytes()).unwrap();
        file.write_all(&[0;8]).unwrap();
        file.write_all(&[0;1600]).unwrap();drop(file);
        let opened=super::local_input(&aiff).unwrap();
        assert_eq!(opened.streams().count(),1);
        drop(opened);std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn local_network_playlist_is_rejected() {
        ffmpeg_next::init().unwrap();
        let path = std::env::temp_dir().join(format!("privacy-{}.m3u8", uuid::Uuid::new_v4()));
        std::fs::write(&path, "#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nhttps://example.invalid/clip.ts\n#EXT-X-ENDLIST\n").unwrap();
        assert!(super::local_input(&path).is_err());
        let _ = std::fs::remove_file(path);
    }
}
