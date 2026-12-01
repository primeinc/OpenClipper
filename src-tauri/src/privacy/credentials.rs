//! Windows user credential vault. There is deliberately no plaintext fallback.
//! CredReadW/CredWriteW/CredDeleteW use CRED_PERSIST_LOCAL_MACHINE (current user,
//! this computer, across logons; not enterprise roaming).
const PREFIX: &str = "OpenClipperPrivacy/provider/";
pub(super) fn target(provider:&str)->Result<String,String>{
    if !matches!(provider,"groq"|"openrouter"|"youtube-publish"|"x-publish"){
        return Err("Invalid credential provider".into());
    }
    Ok(format!("{PREFIX}{provider}"))
}
pub(super) fn read(provider:&str)->Result<Option<String>,String>{platform::read(&target(provider)?)}
pub(super) fn write(provider:&str,value:&str)->Result<(),String>{platform::write(&target(provider)?,value)}
pub(super) fn remove(provider:&str)->Result<(),String>{platform::remove(&target(provider)?)}

#[cfg(windows)]
mod platform {
    use windows::core::{PCWSTR,PWSTR,HRESULT};
    use windows::Win32::Foundation::ERROR_NOT_FOUND;
    use windows::Win32::Security::Credentials::{
        CredReadW, CredWriteW, CredDeleteW, CredFree, CREDENTIALW,
        CRED_TYPE_GENERIC,CRED_PERSIST_LOCAL_MACHINE,
    };
    fn wide(target:&str)->Vec<u16>{target.encode_utf16().chain(Some(0)).collect()}
    pub(super) fn read(target:&str)->Result<Option<String>,String>{
        let target=wide(target);
        let mut ptr: *mut CREDENTIALW=std::ptr::null_mut();
        unsafe{
            match CredReadW(PCWSTR(target.as_ptr()),CRED_TYPE_GENERIC,None,&mut ptr){
                Ok(())=>{},
                Err(e) if e.code()==HRESULT::from_win32(ERROR_NOT_FOUND.0)=>return Ok(None),
                Err(_)=>return Err("Windows Credential Manager read failed".into()),
            }
            if ptr.is_null(){return Err("Windows Credential Manager returned no credential".into());}
            let credential=&*ptr;
            let result=if credential.CredentialBlobSize==0||credential.CredentialBlob.is_null(){
                Err("Credential is empty".into())
            }else{
                String::from_utf8(std::slice::from_raw_parts(credential.CredentialBlob,credential.CredentialBlobSize as usize).to_vec())
                    .map(Some).map_err(|_|"Credential is invalid".into())
            };
            CredFree(ptr.cast());
            result
        }
    }
    pub(super) fn write(target:&str,value:&str)->Result<(),String>{
        if value.is_empty()||value.len()>2560{return Err("Windows vault credentials must be 1–2560 bytes".into());}
        let mut target=wide(target);
        let mut user=wide("Open Clipper Privacy");
        let mut secret=value.as_bytes().to_vec();
        let credential=CREDENTIALW{
            Type:CRED_TYPE_GENERIC,TargetName:PWSTR(target.as_mut_ptr()),
            CredentialBlobSize:secret.len() as u32,CredentialBlob:secret.as_mut_ptr(),
            Persist:CRED_PERSIST_LOCAL_MACHINE,UserName:PWSTR(user.as_mut_ptr()),
            ..Default::default()
        };
        let result=unsafe{CredWriteW(&credential,0)}.map_err(|_|"Windows Credential Manager write failed".to_string());
        secret.fill(0);
        result
    }
    pub(super) fn remove(target:&str)->Result<(),String>{
        let target=wide(target);
        match unsafe{CredDeleteW(PCWSTR(target.as_ptr()),CRED_TYPE_GENERIC,None)}{
            Ok(())=>Ok(()),
            Err(e) if e.code()==HRESULT::from_win32(ERROR_NOT_FOUND.0)=>Ok(()),
            Err(_)=>Err("Windows Credential Manager removal failed".into()),
        }
    }
    #[cfg(test)]
    mod privacy_tests{
        use super::*;
        #[test]
        fn vault_roundtrip_and_remove(){
            let target=format!("OpenClipperPrivacy/test/{}",uuid::Uuid::new_v4());
            assert!(read(&target).unwrap().is_none());
            write(&target,"synthetic-test-credential").unwrap();
            let result=read(&target);
            let removed=remove(&target);
            assert_eq!(result.unwrap().as_deref(),Some("synthetic-test-credential"));
            removed.unwrap();
            assert!(read(&target).unwrap().is_none());
        }
    }
}
#[cfg(not(windows))]
mod platform{
    pub(super) fn read(_: &str)->Result<Option<String>,String>{Ok(None)}
    pub(super) fn write(_: &str,_:&str)->Result<(),String>{Err("Secure persistent credentials are unavailable on this platform; use session memory".into())}
    pub(super) fn remove(_: &str)->Result<(),String>{Ok(())}
}
