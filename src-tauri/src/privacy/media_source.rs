//! Identity is derived natively from the same bytes held for the operation.
use sha2::{Digest,Sha256};
use std::{fs::{File,OpenOptions},io::{Read,Seek,SeekFrom},path::{Path,PathBuf}};
#[cfg(not(windows))]
use std::io::Write;
use tauri::{AppHandle,Manager};

#[derive(Clone,Debug,Eq,PartialEq)]
pub(super) struct Identity{pub path:PathBuf,pub digest:String,pub size:u64}
pub(super) struct NativeMedia{pub identity:Identity,pub file:File}
pub(super) fn scoped_source(app:&AppHandle,project:&str,source:&str)->Result<PathBuf,String>{
    let path=Path::new(source);
    if !path.is_absolute(){return Err("Choose an absolute local original source".into());}
    let path=crate::infra::local_path::checked_local_file(path)?.canonicalize().map_err(|e|e.to_string())?;
    let private=app.path().app_local_data_dir().map_err(|e|e.to_string())?.canonicalize().map_err(|e|e.to_string())?;
    if path.starts_with(&private){
        let project_root=private.join("projects").join(project);
        if !path.starts_with(project_root.join("data"))&&!path.starts_with(project_root.join("source")){return Err("Source belongs to another project or private application storage".into());}
        if path.file_name().and_then(|n|n.to_str()).is_some_and(|n|n.starts_with("transcribe-audio")||n=="clip-trimmed.mp4"){return Err("Select the original source, not renderer-prepared audio or video".into());}
    }
    Ok(path)
}
pub(super) fn snapshot(path:PathBuf)->Result<NativeMedia,String>{
    let path=crate::infra::local_path::checked_local_file(&path)?.canonicalize().map_err(|e|e.to_string())?;
    let mut options=OpenOptions::new();options.read(true);
    #[cfg(windows)]{use std::os::windows::fs::OpenOptionsExt;options.share_mode(1);}
    let mut file=options.open(&path).map_err(|e|e.to_string())?;
    #[cfg(not(windows))]
    let mut copy=tempfile::tempfile().map_err(|e|e.to_string())?;
    let mut digest=Sha256::new();let mut size=0u64;let mut buf=vec![0u8;1024*1024];
    loop{
        let n=file.read(&mut buf).map_err(|e|e.to_string())?;if n==0{break;}
        digest.update(&buf[..n]);size+=n as u64;
        #[cfg(not(windows))]copy.write_all(&buf[..n]).map_err(|e|e.to_string())?;
    }
    if size==0{return Err("Source is empty".into());}
    #[cfg(not(windows))]let mut file=copy;
    file.seek(SeekFrom::Start(0)).map_err(|e|e.to_string())?;
    Ok(NativeMedia{identity:Identity{path,digest:format!("{:x}",digest.finalize()),size},file})
}
#[cfg(test)]
mod privacy_tests{
    #[test]
    fn same_length_replacement_invalidates_native_identity(){
        let dir=tempfile::tempdir().unwrap();let path=dir.path().join("source.mp4");
        std::fs::write(&path,b"first").unwrap();
        let first=super::snapshot(path.clone()).unwrap();let id=first.identity.clone();
        #[cfg(windows)]assert!(std::fs::write(&path,b"other").is_err());
        drop(first);std::fs::write(&path,b"other").unwrap();
        let second=super::snapshot(path).unwrap();
        assert_eq!(id.size,second.identity.size);assert_ne!(id,second.identity);
    }
}
