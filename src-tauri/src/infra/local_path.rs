//! Validate a regular local source before the media layer opens it.
//! Windows UNC, mapped network drives, device/ADS paths and reparse-point
//! traversal are excluded. This is not an OS sandbox or a defense against
//! concurrent malicious changes by another process with filesystem access.
use std::path::{Path,PathBuf};

#[cfg(windows)]
fn drive_path(path:&Path)->Result<PathBuf,String>{
    use std::path::{Component,Prefix};
    use windows::{core::PCWSTR,Win32::Storage::FileSystem::GetDriveTypeW};
    let absolute=if path.is_absolute(){path.to_path_buf()}else{
        if path.has_root()||matches!(path.components().next(),Some(Component::Prefix(_))){return Err("Relative device paths are not supported".into());}
        std::env::current_dir().map_err(|e|e.to_string())?.join(path)
    };
    let mut components=absolute.components();
    let drive=match components.next(){
        Some(Component::Prefix(prefix))=>match prefix.kind(){Prefix::Disk(n)|Prefix::VerbatimDisk(n)=>n,_=>return Err("Network and device paths are not supported. Copy media to a local drive first.".into())},
        _=>return Err("Expected a local drive path".into()),
    };
    if !matches!(components.next(),Some(Component::RootDir)){return Err("Expected an absolute local drive path".into());}
    let root=[drive as u16,b':' as u16,b'\\' as u16,0];
    // Microsoft GetDriveTypeW: 2 removable, 3 fixed, 5 optical, 6 RAM disk.
    if !matches!(unsafe{GetDriveTypeW(PCWSTR(root.as_ptr()))},2|3|5|6){return Err("Network or unavailable drive; copy media to local storage first".into());}
    let mut checked=PathBuf::from(format!("{}:\\",drive as char));
    for component in components{
        let Component::Normal(name)=component else{return Err("Unsupported media path component".into());};
        let name_text=name.to_string_lossy();
        if name_text.contains(':')||name_text.ends_with('.')||name_text.ends_with(' '){return Err("Unsupported media path component".into());}
        let stem=name_text.split('.').next().unwrap_or("").to_ascii_uppercase();
        if matches!(stem.as_str(),"CON"|"PRN"|"AUX"|"NUL"|"CONIN$"|"CONOUT$")||
            (stem.len()==4&&(stem.starts_with("COM")||stem.starts_with("LPT"))&&matches!(stem.as_bytes()[3],b'1'..=b'9')){
            return Err("Device paths are not supported".into());
        }
        checked.push(name);
        // Check each component before accessing a descendant; do not follow a
        // junction or cloud hydration reparse point.
        let metadata=std::fs::symlink_metadata(&checked).map_err(|_|"Local media path is unavailable")?;
        use std::os::windows::fs::MetadataExt;
        if metadata.file_attributes()&0x400!=0{return Err("Linked or cloud-placeholder media paths are not supported. Copy to a regular local file first.".into());}
    }
    Ok(checked)
}
pub fn checked_local_file(path:&Path)->Result<PathBuf,String>{
    #[cfg(windows)]
    let path=drive_path(path)?;
    #[cfg(not(windows))]
    let path=path.to_path_buf();
    let metadata=std::fs::symlink_metadata(&path).map_err(|_|"Local media file is unavailable")?;
    if !metadata.is_file(){return Err("Expected a regular local media file".into());}
    Ok(path)
}

pub fn checked_local_directory(path: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() { return Err("Choose an absolute local directory".into()); }
    #[cfg(windows)]
    let path = drive_path(path)?;
    #[cfg(not(windows))]
    let path = {
        let mut checked = PathBuf::new();
        for component in path.components() {
            match component {
                std::path::Component::RootDir | std::path::Component::Normal(_) => checked.push(component),
                _ => return Err("Unsupported directory path".into()),
            }
            if !std::fs::symlink_metadata(&checked).map_err(|e|e.to_string())?.is_dir() {
                return Err("Linked or non-directory destination".into());
            }
        }
        checked
    };
    if !std::fs::symlink_metadata(&path).map_err(|e|e.to_string())?.is_dir() {
        return Err("Expected an existing local directory".into());
    }
    Ok(path)
}

pub fn checked_local_destination(path: &Path, private_root: &Path) -> Result<PathBuf, String> {
    if !path.is_absolute() { return Err("Choose an absolute local file path".into()); }
    let name = path.file_name().and_then(|s|s.to_str()).ok_or("Invalid destination filename")?;
    crate::clipper::data::validate_export_file_name(name)?;
    let parent = checked_local_directory(path.parent().ok_or("Missing destination directory")?)?;
    let parent = parent.canonicalize().map_err(|e|e.to_string())?;
    let private_root = private_root.canonicalize().map_err(|e|e.to_string())?;
    if parent.starts_with(&private_root) {
        return Err("Choose a destination outside OpenClipper's private storage".into());
    }
    let destination = parent.join(name);
    match std::fs::symlink_metadata(&destination) {
        Ok(_) => { checked_local_file(&destination)?; }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    Ok(destination)
}

#[cfg(test)]
mod privacy_tests{
    use super::*;
    #[test]
    fn destination_cannot_overwrite_private_storage() {
        let dir = std::env::temp_dir().join(format!("export-destination-{}",uuid::Uuid::new_v4()));
        let private = dir.join("private");
        std::fs::create_dir_all(&private).unwrap();
        assert!(checked_local_destination(&private.join("db.sqlite"), &private).is_err());
        assert!(checked_local_destination(&dir.join("export.mp4"), &private).is_ok());
        assert!(checked_local_destination(Path::new("relative.mp4"), &private).is_err());
        #[cfg(windows)]
        assert!(checked_local_destination(Path::new(r"\\example.invalid\share\export.mp4"), &private).is_err());
        std::fs::remove_dir_all(dir).unwrap();
    }
    #[test]
    fn rejects_urls_and_directories(){
        assert!(checked_local_file(Path::new("https://example.invalid/video.mp4")).is_err());
        assert!(checked_local_file(&std::env::temp_dir()).is_err());
        #[cfg(windows)] for path in [r"\\example.invalid\private\video.mp4",r"\\?\UNC\example.invalid\private\video.mp4",r"\\.\pipe\private",r"C:private.mp4",r"C:\NUL.mp4",r"C:\video.mp4:stream"]{
            assert!(checked_local_file(Path::new(path)).is_err(),"{path}");
        }
    }
}
