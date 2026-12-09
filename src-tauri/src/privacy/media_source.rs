//! Identity is derived natively from the same bytes held for the operation.
use sha2::{Digest,Sha256};
use std::{fs::{File,OpenOptions},io::{Read,Seek,SeekFrom,Write},path::{Path,PathBuf},sync::atomic::{AtomicBool,Ordering}};
use tauri::{AppHandle,Manager};
use tokio_util::sync::CancellationToken;

#[derive(Clone,Debug,Eq,PartialEq)]
pub(super) struct Identity{pub path:PathBuf,pub digest:String,pub size:u64}
pub(super) struct NativeMedia{pub identity:Identity,pub file:File}
pub(super) fn scoped_source(app:&AppHandle,project:&str,source:&str)->Result<PathBuf,String>{
    let path=Path::new(source);
    if !path.is_absolute(){return Err("Choose an absolute local original source".into());}
    let path=crate::infra::local_path::checked_local_file(path)?.canonicalize().map_err(|e|e.to_string())?;
    // Original Open Clipper keeps its database/models in roaming app-data and
    // projects in Documents. Neither path may become an unscoped cloud source.
    let roaming = app.path().app_data_dir().map_err(|e|e.to_string())?;
    if roaming.exists() && path.starts_with(roaming.canonicalize().map_err(|e|e.to_string())?) {
        return Err("Private application storage is not a cloud media source".into());
    }
    let local = app.path().app_local_data_dir().map_err(|e|e.to_string())?;
    if local.exists() && path.starts_with(local.canonicalize().map_err(|e|e.to_string())?) {
        return Err("Private application storage is not a cloud media source".into());
    }
    let projects = crate::clipper::data::clipper_projects_root(app)?;
    if projects.exists() {
        ensure_project_file_scope(&path, &projects.canonicalize().map_err(|e|e.to_string())?, project)?;
    }
    if path.file_name().and_then(|n|n.to_str()).is_some_and(|n|n.starts_with("transcribe-audio")||n=="clip-trimmed.mp4") {
        return Err("Select the original source, not renderer-prepared audio or video".into());
    }
    Ok(path)
}
fn ensure_project_file_scope(path: &Path, projects: &Path, project: &str) -> Result<(), String> {
    if path.starts_with(projects) {
        let own = projects.join(project);
        if !path.starts_with(own.join("data")) && !path.starts_with(own.join("source")) {
            return Err("Source belongs to another project or private application storage".into());
        }
    }
    Ok(())
}

pub(super) fn check_cancelled(cancelled:Option<&AtomicBool>)->Result<(),String>{
    if cancelled.is_some_and(|flag|flag.load(Ordering::Acquire)){Err("Cloud preparation cancelled".into())}else{Ok(())}
}
fn check_snapshot_cancelled(cancelled:Option<&AtomicBool>, token:Option<&CancellationToken>)->Result<(),String>{
    check_cancelled(cancelled)?;
    if token.is_some_and(CancellationToken::is_cancelled){return Err("Media operation cancelled".into());}
    Ok(())
}
fn read_identity(file:&mut File,path:PathBuf,mut destination:Option<&mut File>,cancelled:Option<&AtomicBool>,token:Option<&CancellationToken>)->Result<Identity,String>{
    let mut digest=Sha256::new();let mut size=0u64;let mut buf=vec![0u8;1024*1024];
    loop{
        check_snapshot_cancelled(cancelled,token)?;
        let n=file.read(&mut buf).map_err(|e|e.to_string())?;if n==0{break;}
        digest.update(&buf[..n]);size+=n as u64;
        if let Some(copy)=destination.as_deref_mut(){copy.write_all(&buf[..n]).map_err(|e|e.to_string())?;}
    }
    check_snapshot_cancelled(cancelled,token)?;
    if size==0{return Err("Source is empty".into());}
    Ok(Identity{path,digest:format!("{:x}",digest.finalize()),size})
}
#[cfg(test)]
pub(super) fn snapshot(path:PathBuf)->Result<NativeMedia,String>{
    snapshot_cancellable(path,None)
}
pub(super) fn snapshot_cancellable(path:PathBuf,cancelled:Option<&AtomicBool>)->Result<NativeMedia,String>{
    snapshot_checked(path,cancelled,None)
}
pub(super) fn snapshot_with_token(path:PathBuf,token:&CancellationToken)->Result<NativeMedia,String>{
    snapshot_checked(path,None,Some(token))
}
fn snapshot_checked(path:PathBuf,cancelled:Option<&AtomicBool>,token:Option<&CancellationToken>)->Result<NativeMedia,String>{
    check_snapshot_cancelled(cancelled,token)?;
    let path=crate::infra::local_path::checked_local_file(&path)?.canonicalize().map_err(|e|e.to_string())?;
    let mut options=OpenOptions::new();options.read(true);
    #[cfg(windows)]{use std::os::windows::fs::OpenOptionsExt;options.share_mode(1);}
    let mut file=options.open(&path).map_err(|e|e.to_string())?;
    #[cfg(windows)]
    let identity=read_identity(&mut file,path,None,cancelled,token)?;
    #[cfg(not(windows))]
    let identity={
        let mut copy=tempfile::tempfile().map_err(|e|e.to_string())?;
        let identity=read_identity(&mut file,path,Some(&mut copy),cancelled,token)?;
        file=copy;
        identity
    };
    file.seek(SeekFrom::Start(0)).map_err(|e|e.to_string())?;
    Ok(NativeMedia{identity,file})
}
// On non-Windows the immutable upload copy does not lock the selected path.
// Rehash the current file after the native selection/approval, not the copy.
#[cfg(any(not(windows),test))]
pub(super) fn verify_current_identity(expected:&Identity,cancelled:Option<&AtomicBool>)->Result<(),String>{
    check_cancelled(cancelled)?;
    let path=crate::infra::local_path::checked_local_file(&expected.path)?.canonicalize().map_err(|e|e.to_string())?;
    let mut file=File::open(&path).map_err(|e|e.to_string())?;
    if read_identity(&mut file,path,None,cancelled,None)?!=*expected{return Err("Selected source changed during confirmation; select and approve it again".into());}
    Ok(())
}
#[cfg(test)]
mod privacy_tests{
    #[test]
    fn documents_project_sources_remain_project_scoped() {
        let projects = std::path::Path::new("C:/Users/example/Documents/OpenClipper/projects");
        let own = projects.join("own/source/camera.mp4");
        let other = projects.join("other/source/camera.mp4");
        assert!(super::ensure_project_file_scope(&own, projects, "own").is_ok());
        assert!(super::ensure_project_file_scope(&other, projects, "own").is_err());
        assert!(super::ensure_project_file_scope(&projects.join("own/data/clip-trimmed.mp4"), projects, "other").is_err());
    }
    #[test]
    fn same_length_replacement_invalidates_native_identity(){
        let dir=tempfile::tempdir().unwrap();let path=dir.path().join("source.mp4");
        std::fs::write(&path,b"first").unwrap();
        let first=super::snapshot(path.clone()).unwrap();let id=first.identity.clone();
        #[cfg(windows)]assert!(std::fs::write(&path,b"other").is_err());
        assert!(super::verify_current_identity(&id,None).is_ok());
        #[cfg(windows)]
        drop(first);
        std::fs::write(&path,b"other").unwrap();
        assert!(super::verify_current_identity(&id,None).is_err());
        #[cfg(not(windows))]
        {let mut held=first.file;let mut bytes=Vec::new();use std::io::Read;held.read_to_end(&mut bytes).unwrap();assert_eq!(bytes,b"first");}
        let second=super::snapshot(path).unwrap();
        assert_eq!(id.size,second.identity.size);assert_ne!(id,second.identity);
        let cancelled=std::sync::atomic::AtomicBool::new(true);
        assert!(super::snapshot_cancellable(second.identity.path.clone(),Some(&cancelled)).is_err());
        let token=tokio_util::sync::CancellationToken::new();
        token.cancel();
        assert!(super::snapshot_with_token(second.identity.path.clone(),&token).is_err());
        assert!(super::verify_current_identity(&second.identity,Some(&cancelled)).is_err());
    }
}
