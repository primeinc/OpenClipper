//! Explicit user navigation; no renderer opener permission or automatic launches.
use std::sync::atomic::{AtomicU64,Ordering};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt,MessageDialogButtons,MessageDialogKind};
use tauri_plugin_opener::OpenerExt;
use url::Url;
static LINK_EPOCH:AtomicU64=AtomicU64::new(0);
#[tauri::command]
pub fn get_external_links_allowed()->bool{LINK_EPOCH.load(Ordering::Acquire)%2==1}
fn revoke(){let _=LINK_EPOCH.fetch_update(Ordering::AcqRel,Ordering::Acquire,|n|Some(n+if n%2==0{2}else{1}));}
#[tauri::command]
pub async fn set_external_links_allowed(app:AppHandle,allowed:bool)->Result<(),String>{
    if !allowed{revoke();return Ok(());}
    let epoch=LINK_EPOCH.load(Ordering::Acquire);
    let accepted=tauri::async_runtime::spawn_blocking(move||app.dialog().message("Allow explicitly selected external help and published-video links in the system browser for this session? External websites receive your IP address and may use their own cookies. The app will show the destination and ask before each launch. No project files will be automatically transferred.")
        .title("External links").kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show())
        .await.map_err(|_|"Confirmation failed".to_string())?;
    if !accepted{return Err("External links not enabled".into());}
    LINK_EPOCH.compare_exchange(epoch,epoch+if epoch%2==0{1}else{2},Ordering::AcqRel,Ordering::Acquire)
        .map_err(|_|"External link setting changed".to_string())?;
    Ok(())
}
fn approved(value:&str)->Result<Url,String>{
    if value.len()>2048{return Err("Link too long".into());}
    let url=Url::parse(value).map_err(|_|"Invalid link".to_string())?;
    if url.scheme()!="https"||url.port().is_some()||!url.username().is_empty()||url.password().is_some(){
        return Err("Only HTTPS external links without embedded credentials are supported".into());
    }
    let host=url.host_str().unwrap_or("");
    let path=url.path();
    let allowed=match host{
        "console.groq.com"=>path=="/keys"&&url.query().is_none(),
        "openrouter.ai"=>path=="/settings/keys"&&url.query().is_none(),
        "chatgpt.com"|"www.remove.bg"=>path=="/"&&url.query().is_none(),
        "www.youtube.com"|"youtube.com"=>path=="/t/terms"&&url.query().is_none()||path=="/watch"&&url.query_pairs().count()==1&&url.query_pairs().all(|(k,v)|k=="v"&&v.len()==11&&v.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')),
        "x.com"=>url.query().is_none()&&path.strip_prefix("/i/web/status/").is_some_and(|id|!id.is_empty()&&id.bytes().all(|b|b.is_ascii_digit())),
        "github.com"=>path=="/primeinc/OpenClipper"&&url.query().is_none(),
        "grepcut.com"=>path=="/en/terms-of-service/open-clipper"&&url.query().is_none()&&url.fragment()==Some("youtube-import"),
        _=>false,
    };
    if !allowed||(url.fragment().is_some()&&host!="grepcut.com"){return Err("This external destination is not supported".into());}
    Ok(url)
}
#[tauri::command]
pub async fn open_private_external_link(app:AppHandle,url:String)->Result<(),String>{
    let epoch=LINK_EPOCH.load(Ordering::Acquire);
    if epoch%2==0{return Err("Enable external links in Settings first".into());}
    let url=approved(&url)?;
    let message=format!("Open this external website in your browser? It will receive normal browser connection metadata. No project file is attached.\n\n{url}");
    let dialog_app=app.clone();
    let accepted=tauri::async_runtime::spawn_blocking(move||dialog_app.dialog().message(message).title("Open external website")
        .kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show()).await.map_err(|_|"Confirmation failed".to_string())?;
    if !accepted{return Err("External navigation cancelled".into());}
    if LINK_EPOCH.load(Ordering::Acquire)!=epoch{return Err("External links permission changed".into());}
    app.opener().open_url(url.to_string(),None::<&str>).map_err(|_|"Could not open system browser".into())
}
#[cfg(test)]
mod privacy_tests{
    use super::*;
    #[test]
    fn only_disclosed_destinations_and_no_payload_urls(){
        assert!(approved("https://console.groq.com/keys").is_ok());
        assert!(approved("https://www.youtube.com/watch?v=abcdefghijk").is_ok());
        assert!(approved("https://grepcut.com/en/terms-of-service/open-clipper#youtube-import").is_ok());
        for url in ["https://studio.grepcut.com","https://console.groq.com.evil.org/keys","https://chatgpt.com/?project=secret","https://www.youtube.com/watch?v=abcdefghijk&project=secret","file:///etc/passwd","http://chatgpt.com","https://user:secret@chatgpt.com"]{assert!(approved(url).is_err(),"{url}");}
    }
}
