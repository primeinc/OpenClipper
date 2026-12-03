//! Native extraction from the exact approved, open source handle.
use ffmpeg_next as ffmpeg;
use ffmpeg::{codec, filter, format, frame, media::Type, Packet};
use std::{fs::File, path::Path, sync::atomic::{AtomicBool,Ordering}};
use hound::{WavSpec,WavWriter,SampleFormat};
const RATE:u32=16_000;
type Writer=WavWriter<std::io::BufWriter<File>>;
fn drained(e:&ffmpeg::Error)->bool {
    matches!(e,ffmpeg::Error::Eof)||matches!(e,ffmpeg::Error::Other{errno} if *errno==ffmpeg::error::EAGAIN)
}
fn check_cancelled(cancelled:Option<&AtomicBool>)->Result<(),String>{
    if cancelled.is_some_and(|flag|flag.load(Ordering::Acquire)){Err("Cloud preparation cancelled".into())}else{Ok(())}
}
struct Range<'a> {
    decoder:ffmpeg::decoder::Audio,
    graph:Option<filter::Graph>,
    tb:ffmpeg::Rational,
    origin:f64,start:f64,end:f64,
    writer:Writer,written:u32,limit:u32,has_audio:bool,cancelled:Option<&'a AtomicBool>,
}
impl Range<'_> {
    fn drain(&mut self)->Result<(),String>{
        let Some(graph)=self.graph.as_mut() else{return Ok(());};
        let mut out=graph.get("out").ok_or("Missing audio sink")?;
        let tb:f64=out.sink().time_base().into();
        let mut pcm=frame::Audio::empty();
        loop {
            check_cancelled(self.cancelled)?;
            match out.sink().frame(&mut pcm) {
                Ok(())=>{},Err(e) if drained(&e)=>break,Err(e)=>return Err(e.to_string()),
            }
            if pcm.channels()!=1||pcm.rate()!=RATE||pcm.format()!=format::Sample::I16(format::sample::Type::Packed){return Err("Unexpected native PCM format".into());}
            if pcm.samples()==0{continue;}
            let at=(pcm.pts().ok_or("Missing audio timestamp")? as f64*tb*f64::from(RATE)).round() as i64;
            let gap=at.max(0).min(i64::from(self.limit)) as u32;
            while self.written<gap{if self.written%4096==0{check_cancelled(self.cancelled)?;}self.writer.write_sample(0i16).map_err(|e|e.to_string())?;self.written+=1;}
            let skip=(i64::from(self.written)-at).max(0) as usize;
            for &v in pcm.plane::<i16>(0).iter().skip(skip){
                if self.written>=self.limit{break;}
                if self.written%4096==0{check_cancelled(self.cancelled)?;}
                self.writer.write_sample(v).map_err(|e|e.to_string())?;
                self.written+=1;self.has_audio=true;
            }
        }
        Ok(())
    }
    fn receive(&mut self)->Result<(),String>{
        let mut decoded=frame::Audio::empty();
        loop {
            check_cancelled(self.cancelled)?;
            match self.decoder.receive_frame(&mut decoded){
                Ok(())=>{},Err(e) if drained(&e)=>break,Err(e)=>return Err(e.to_string()),
            }
            let ts=decoded.timestamp().ok_or("Missing source audio timestamp")?;
            decoded.set_pts(Some(ts));
            if self.graph.is_none(){
                let layout=decoded.channel_layout();
                let layout=if layout.is_empty(){ffmpeg::ChannelLayout::default(decoded.channels() as i32)}else{layout};
                decoded.set_channel_layout(layout);
                let args=format!("time_base={}:sample_rate={}:sample_fmt={}:channel_layout=0x{:x}",self.tb,decoded.rate(),decoded.format().name(),layout.bits());
                let spec=format!("asetpts=PTS-({:.9})/TB,atrim=start={:.9}:end={:.9},asetpts=PTS-({:.9})/TB,aresample=16000,aformat=sample_fmts=s16:channel_layouts=mono",self.origin,self.start,self.end,self.start);
                let mut graph=filter::Graph::new();
                graph.add(&filter::find("abuffer").ok_or("Missing abuffer")?,"in",&args).map_err(|e|e.to_string())?;
                graph.add(&filter::find("abuffersink").ok_or("Missing abuffersink")?,"out","").map_err(|e|e.to_string())?;
                graph.output("in",0).and_then(|p|p.input("out",0)).and_then(|p|p.parse(&spec)).map_err(|e|e.to_string())?;
                graph.validate().map_err(|e|e.to_string())?;
                self.graph=Some(graph);
            }
            self.graph.as_mut().unwrap().get("in").unwrap().source().add(&decoded).map_err(|e|e.to_string())?;
            self.drain()?;
        }
        Ok(())
    }
}
pub(crate) fn extract(file:File,name:Option<&str>,start:f64,end:f64,output:&Path,cancelled:Option<&AtomicBool>)->Result<(),String>{
    check_cancelled(cancelled)?;
    let count=((end-start)*f64::from(RATE)).round();
    if !start.is_finite()||!end.is_finite()||start<0.0||count<1.0||count>f64::from(RATE*3600){return Err("Invalid transcription range".into());}
    super::frames::ensure_ffmpeg_init()?;
    let mut input=super::local_input_file(file,name).map_err(|e|e.to_string())?;
    let stream=input.streams().best(Type::Audio).ok_or("No audio track")?;
    let index=stream.index();let tb=stream.time_base();
    let duration=input.duration();
    let source_duration=if duration>0 && duration!=ffmpeg::ffi::AV_NOPTS_VALUE {
        Some(duration as f64/1_000_000.0)
    }else if stream.duration()>0 {
        let seconds_per_tick:f64=tb.into();
        Some(stream.duration() as f64*seconds_per_tick)
    }else{None};
    let source_duration=source_duration.ok_or("Cannot verify original source duration for native transcription")?;
    if !source_duration.is_finite()||end>source_duration+0.02{return Err("Transcription range exceeds original source duration".into());}
    let decoder=codec::context::Context::from_parameters(stream.parameters()).and_then(|c|c.decoder().audio()).map_err(|e|e.to_string())?;
    let first=unsafe{(*input.as_ptr()).start_time};
    let origin=if first==ffmpeg::ffi::AV_NOPTS_VALUE{0.0}else{first as f64/1_000_000.0};
    // The source is a seekable native file handle. Do not decode hours of
    // media from zero to extract a one-second clip near the end.
    if start>2.0 {
        let target=(origin+start-2.0)*1_000_000.0;
        if !target.is_finite()||target<0.0||target>i64::MAX as f64 {
            return Err("Invalid source seek timestamp".into());
        }
        let ts=target.round() as i64;
        input.seek(ts,..ts).map_err(|e|format!("Cannot seek to selected audio range: {e}"))?;
    }
    check_cancelled(cancelled)?;
    let writer=WavWriter::create(output,WavSpec{channels:1,sample_rate:RATE,bits_per_sample:16,sample_format:SampleFormat::Int}).map_err(|e|e.to_string())?;
    let mut range=Range{decoder,graph:None,tb,origin,start,end,writer,written:0,limit:count as u32,has_audio:false,cancelled};
    // Decode from the beginning to retain preroll/timestamp semantics. Only the
    // selected range enters the private output, never a renderer-prepared WAV.
    loop{
        check_cancelled(cancelled)?;
        let mut packet=Packet::empty();
        match packet.read(&mut input){Ok(())=>{},Err(ffmpeg::Error::Eof)=>break,Err(e)=>return Err(e.to_string())}
        if packet.stream()!=index{continue;}
        range.decoder.send_packet(&packet).map_err(|e|e.to_string())?;
        range.receive()?;
        if range.written>=range.limit{break;}
    }
    if range.written<range.limit{
        range.decoder.send_eof().map_err(|e|e.to_string())?;
        range.receive()?;
        if let Some(graph)=range.graph.as_mut(){graph.get("in").unwrap().source().flush().map_err(|e|e.to_string())?;}
        range.drain()?;
    }
    if !range.has_audio{return Err("No audio in selected range".into());}
    while range.written<range.limit{if range.written%4096==0{check_cancelled(cancelled)?;}range.writer.write_sample(0i16).map_err(|e|e.to_string())?;range.written+=1;}
    check_cancelled(cancelled)?;
    range.writer.finalize().map_err(|e|e.to_string())
}
#[cfg(test)]
mod privacy_tests{
    #[test]
    fn exact_native_range(){
        let dir=tempfile::tempdir().unwrap();
        let source=dir.path().join("source.wav");let out=dir.path().join("out.wav");
        let mut wav=hound::WavWriter::create(&source,hound::WavSpec{channels:1,sample_rate:16000,bits_per_sample:16,sample_format:hound::SampleFormat::Int}).unwrap();
        for n in 0..16000{wav.write_sample(if n<8000{17i16}else{-29i16}).unwrap();}
        wav.finalize().unwrap();
        let cancelled=std::sync::atomic::AtomicBool::new(true);
        assert!(super::extract(std::fs::File::open(&source).unwrap(),Some("source.wav"),0.25,0.75,&out,Some(&cancelled)).unwrap_err().contains("cancelled"));
        assert!(!out.exists());
        cancelled.store(false,std::sync::atomic::Ordering::Release);
        super::extract(std::fs::File::open(source).unwrap(),Some("source.wav"),0.25,0.75,&out,Some(&cancelled)).unwrap();
        let samples=hound::WavReader::open(out).unwrap().samples::<i16>().collect::<Result<Vec<_>,_>>().unwrap();
        assert_eq!(samples.len(),8000);
        assert!(samples[..4000].iter().all(|&v|v==17));
        assert!(samples[4000..].iter().all(|&v|v== -29));
    }

    #[test]
    fn privacy_inflight_native_audio_cancellation() {
        use std::io::Write;
        use std::sync::{Arc,atomic::{AtomicBool,Ordering}};
        use std::time::{Duration,Instant};
        // Sparse, valid 40-minute PCM16 WAV: no large checked-in or in-memory fixture.
        let dir=tempfile::tempdir().unwrap();
        let source=dir.path().join("long.wav");
        let output=dir.path().join("partial.wav");
        let bytes=16_000u32*60*40*2;
        let mut header=[0u8;44];
        header[0..4].copy_from_slice(b"RIFF");
        header[4..8].copy_from_slice(&(36+bytes).to_le_bytes());
        header[8..16].copy_from_slice(b"WAVEfmt ");
        header[16..20].copy_from_slice(&16u32.to_le_bytes());
        header[20..22].copy_from_slice(&1u16.to_le_bytes());
        header[22..24].copy_from_slice(&1u16.to_le_bytes());
        header[24..28].copy_from_slice(&16_000u32.to_le_bytes());
        header[28..32].copy_from_slice(&32_000u32.to_le_bytes());
        header[32..34].copy_from_slice(&2u16.to_le_bytes());
        header[34..36].copy_from_slice(&16u16.to_le_bytes());
        header[36..40].copy_from_slice(b"data");
        header[40..44].copy_from_slice(&bytes.to_le_bytes());
        {
            let mut file=std::fs::File::create(&source).unwrap();
            file.write_all(&header).unwrap();
            file.set_len(44+u64::from(bytes)).unwrap();
        }
        let flag=Arc::new(AtomicBool::new(false));
        let worker_flag=flag.clone();
        let worker=std::thread::spawn({
            let source=source.clone();
            let output=output.clone();
            move||super::extract(std::fs::File::open(source).unwrap(),Some("long.wav"),0.0,2400.0,&output,Some(&worker_flag))
        });
        // File existence is insufficient: wait for PCM already written to disk.
        let deadline=Instant::now()+Duration::from_secs(15);
        let mut streamed=false;
        while Instant::now()<deadline {
            if std::fs::metadata(&output).is_ok_and(|m|m.len()>65_536) {
                streamed=true;
                break;
            }
            if worker.is_finished(){break;}
            std::thread::sleep(Duration::from_millis(1));
        }
        let was_running=!worker.is_finished();
        flag.store(true,Ordering::Release);
        let result=worker.join().unwrap();
        assert!(streamed&&was_running,"Extraction never reached in-flight cancellation: {result:?}");
        assert!(result.unwrap_err().contains("cancelled"),"Running extraction ignored cancellation");
    }

    #[test]
    fn late_native_range_seeks_into_long_source() {
        let dir=tempfile::tempdir().unwrap();
        let source=dir.path().join("long.wav");
        let out=dir.path().join("late.wav");
        let mut wav=hound::WavWriter::create(&source,hound::WavSpec{
            channels:1,sample_rate:16_000,bits_per_sample:16,sample_format:hound::SampleFormat::Int
        }).unwrap();
        for n in 0..(180*16_000) {
            wav.write_sample(if n>=175*16_000 && n<176*16_000 {201i16} else {0i16}).unwrap();
        }
        wav.finalize().unwrap();
        super::extract(std::fs::File::open(&source).unwrap(),Some("long.wav"),175.0,176.0,&out,None).unwrap();
        let pcm=hound::WavReader::open(out).unwrap().samples::<i16>().collect::<Result<Vec<_>,_>>().unwrap();
        assert_eq!(pcm.len(),16_000);
        assert!(pcm.iter().all(|v|*v==201),"Late-seek samples do not match original source");
    }
    #[test]
    fn privacy_extraction_rejects_unbounded_and_nonexistent_intervals_before_output() {
        let dir=tempfile::tempdir().unwrap();
        let source=dir.path().join("short.wav");
        let output=dir.path().join("unwanted.wav");
        let mut writer=hound::WavWriter::create(&source,hound::WavSpec {
            channels:1,sample_rate:16_000,bits_per_sample:16,sample_format:hound::SampleFormat::Int
        }).unwrap();
        for _ in 0..16_000 { writer.write_sample(0i16).unwrap(); }
        writer.finalize().unwrap();
        let call=|start,end|super::extract(std::fs::File::open(&source).unwrap(),Some("short.wav"),start,end,&output,None);
        assert!(call(0.0,4000.0).unwrap_err().contains("Invalid transcription range"));
        assert!(!output.exists());
        assert!(call(0.0,120.0).unwrap_err().contains("source duration"));
        assert!(!output.exists());
        assert!(call(f64::NAN,1.0).is_err());
        assert!(!output.exists());
    }

}
