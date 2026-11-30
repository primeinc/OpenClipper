pub mod border;
#[cfg(windows)]
pub mod compatible_media;
pub mod frames;
pub mod histogram;
pub mod resize;
pub mod static_band;
pub mod studio_clip;
pub mod studio_thumbnails;

/// Media import is local-only. Reject URL inputs and nested network protocols;
/// do not let a playlist or external data reference turn a local edit into HTTP.
pub(crate) fn local_input<P: AsRef<std::path::Path> + ?Sized>(
    path: &P,
) -> Result<ffmpeg_next::format::context::Input, ffmpeg_next::Error> {
    if !path.as_ref().is_file() {
        return Err(ffmpeg_next::Error::InvalidData);
    }
    let mut options = ffmpeg_next::Dictionary::new();
    options.set("protocol_whitelist", "file");
    options.set("format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,mpeg,flv,asf,mxf,ogg,wav,mp3,aac,flac,ac3");
    options.set("enable_drefs", "0");
    ffmpeg_next::format::input_with_dictionary(path, options)
}

#[cfg(test)]
mod privacy_media_tests {
    #[test]
    fn remote_inputs_are_rejected_before_open() {
        assert!(super::local_input("https://example.invalid/video.mp4").is_err());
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
