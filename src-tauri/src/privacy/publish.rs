//! Direct provider uploads. The renderer supplies an export ID, not a file path or URL.
//! Protocols adapted from the pinned upstream direct-upload adapters (no vendor middleware).
use super::{cloud::available_key, get_permission, PrivacyState};
use crate::clipper::{data::clipper_export_file_path, exports_notify::{emit_exports_changed, ClipperExportsChangedEvent, EXPORTS_CHANGED_REASON_PUBLISH}};
use crate::storage::{database::LocalDb, repository::{export_repository::ExportRepository, export_publish_repository::{ExportPublishRepository, ClipperExportPublishRecord, ClipperExportPublishUpsertInput}}};
use reqwest::{Client, Request, RequestBuilder, StatusCode, header::{CONTENT_TYPE, CONTENT_LENGTH, CONTENT_RANGE, LOCATION, RANGE}, multipart::{Form,Part}};
use serde::{Deserialize,Serialize};
use serde_json::{json,Value};
use std::{future::Future,pin::Pin,time::{Duration,Instant}};
use tauri::{AppHandle,Emitter,State};
use tauri_plugin_dialog::{DialogExt,MessageDialogButtons,MessageDialogKind};
use tokio::io::{AsyncReadExt,AsyncSeekExt};
use tokio_util::sync::CancellationToken;

const CHUNK:usize=4*1024*1024;
fn uncertain_retry_notice(previous_pending:bool)->&'static str {
    if previous_pending {
        "\nWARNING: A previous publication has an unknown outcome and MAY ALREADY BE LIVE. Retrying can create a duplicate post. Check the provider before continuing."
    }else{""}
}
const YOUTUBE_INIT:&str="https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";
const X_BASE:&str="https://api.x.com/2";

pub(super) struct PublishJob {
    pub(super) project_id:String, pub(super) provider:String, pub(super) cancel:CancellationToken,
}
#[derive(Deserialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub struct PublishInput {
    export_id:String, provider:String, title:String, description:String,
    privacy_status:Option<String>, made_for_kids:Option<bool>, retry_uncertain:bool,
}
#[derive(Clone,Serialize)]
#[serde(rename_all="camelCase")]
struct Progress<'a>{export_id:&'a str,provider:&'a str,bytes:u64,total:u64,phase:&'a str}
fn platform(provider:&str)->Result<&'static str,String>{
    match provider {"youtube-publish"=>Ok("youtube"),"x-publish"=>Ok("x"),_=>Err("Unknown publishing provider".into())}
}
fn validate_input(i:&PublishInput)->Result<(),String>{
    platform(&i.provider)?;
    if i.title.trim().is_empty(){return Err("Title/post text required".into());}
    if i.provider=="youtube-publish"{
        if i.title.chars().count()>100||i.description.len()>5000||!matches!(i.privacy_status.as_deref(),Some("private"|"unlisted"|"public"))||i.made_for_kids.is_none(){
            return Err("Check YouTube title, description, visibility and audience".into());
        }
    }else if i.title.chars().count()>280||!i.description.is_empty()||i.privacy_status.is_some()||i.made_for_kids.is_some(){
        return Err("X requires post text up to 280 characters, without YouTube fields".into());
    }
    Ok(())
}
fn checked_url(provider:&str,url:&reqwest::Url)->bool{
    if url.scheme()!="https"||!url.username().is_empty()||url.password().is_some()||url.port().is_some()||url.fragment().is_some(){return false;}
    match provider{
        "youtube-publish"=>matches!(url.host_str(),Some("www.googleapis.com"|"youtube.googleapis.com"))&&url.path()=="/upload/youtube/v3/videos",
        "x-publish"=>url.host_str()==Some("api.x.com")&&(url.path()=="/2/tweets"||url.path()=="/2/media/upload"||url.path().starts_with("/2/media/upload/")),
        _=>false,
    }
}
fn upload_url(value:&str)->Result<reqwest::Url,String>{
    let url=reqwest::Url::parse(value).map_err(|_|"Invalid upload session URL")?;
    if !checked_url("youtube-publish",&url)||!url.query_pairs().any(|(k,v)|k=="upload_id"&&!v.is_empty()){
        return Err("Provider returned an unapproved upload URL".into());
    }
    Ok(url)
}
fn valid_id(provider:&str,id:&str)->bool{
    if provider=="youtube-publish"{id.len()==11&&id.bytes().all(|b|b.is_ascii_alphanumeric()||b==b'_'||b==b'-')}
    else{!id.is_empty()&&id.len()<=32&&id.bytes().all(|b|b.is_ascii_digit())}
}
struct Reply{status:StatusCode,location:Option<String>,range:Option<String>,body:Vec<u8>}
impl Reply{
    fn success(&self)->Result<(),String>{if self.status.is_success(){Ok(())}else{Err(format!("Provider returned HTTP {}",self.status.as_u16()))}}
    fn json(&self)->Result<Value,String>{serde_json::from_slice(&self.body).map_err(|_|"Invalid provider response".into())}
}
type ReplyFuture<'a>=Pin<Box<dyn Future<Output=Result<Reply,String>>+Send+'a>>;
trait Transport:Send+Sync{fn execute<'a>(&'a self,request:Request,cancel:&'a CancellationToken)->ReplyFuture<'a>;}
struct HttpTransport(Client);
impl Transport for HttpTransport{
    fn execute<'a>(&'a self,request:Request,cancel:&'a CancellationToken)->ReplyFuture<'a>{Box::pin(async move{
        tokio::select!{biased;
            _=cancel.cancelled()=>Err("Publication cancelled".into()),
            result=async{
                let mut response=self.0.execute(request).await.map_err(|_|"Provider connection failed".to_string())?;
                let status=response.status();
                let location=response.headers().get(LOCATION).and_then(|h|h.to_str().ok()).map(str::to_owned);
                let range=response.headers().get(RANGE).and_then(|h|h.to_str().ok()).map(str::to_owned);
                let mut body=Vec::new();
                while let Some(chunk)=response.chunk().await.map_err(|_|"Provider response failed".to_string())?{
                    if body.len().saturating_add(chunk.len())>2*1024*1024{return Err("Provider response too large".into());}
                    body.extend_from_slice(&chunk);
                }
                Ok(Reply{status,location,range,body})
            }=>result
        }
    })}
}
struct Context<'a>{client:&'a Client,transport:&'a dyn Transport,provider:&'a str,token:&'a str,cancel:&'a CancellationToken,deadline:Instant}
impl Context<'_>{
    async fn send(&self,builder:RequestBuilder)->Result<Reply,String>{
        let remaining=self.deadline.saturating_duration_since(Instant::now());
        if self.cancel.is_cancelled()||remaining.is_zero(){return Err("Publication cancelled or expired".into());}
        let request=builder.bearer_auth(self.token).build().map_err(|_|"Invalid provider request")?;
        if !checked_url(self.provider,request.url()){return Err("Unapproved provider destination".into());}
        tokio::select!{biased;
            _=self.cancel.cancelled()=>Err("Publication cancelled".into()),
            r=tokio::time::timeout(remaining,self.transport.execute(request,self.cancel))=>r.map_err(|_|"Publication expired".to_string())?
        }
    }
}
async fn read_chunk(file:&mut tokio::fs::File,offset:u64,size:u64)->Result<Vec<u8>,String>{
    let len=(size-offset).min(CHUNK as u64) as usize;
    file.seek(std::io::SeekFrom::Start(offset)).await.map_err(|_|"Export seek failed")?;
    let mut chunk=vec![0;len];
    file.read_exact(&mut chunk).await.map_err(|_|"Export changed or could not be read")?;
    Ok(chunk)
}
fn next_offset(range:Option<&str>,offset:u64,sent:u64,total:u64)->Result<u64,String>{
    let n=range.and_then(|v|v.strip_prefix("bytes=0-")).and_then(|v|v.parse::<u64>().ok()).and_then(|v|v.checked_add(1)).ok_or("Invalid provider upload range")?;
    if n<=offset||n>offset+sent||n>=total{return Err("Unexpected upload range".into());}
    Ok(n)
}
async fn youtube(c:&Context<'_>,i:&PublishInput,file:&mut tokio::fs::File,size:u64,progress:&(dyn Fn(u64,&str)+Send+Sync))->Result<String,String>{
    let reply=c.send(c.client.post(YOUTUBE_INIT).header("X-Upload-Content-Type","video/mp4")
        .header("X-Upload-Content-Length",size.to_string()).json(&json!({"snippet":{"title":i.title,"description":i.description,"categoryId":"22"},"status":{"privacyStatus":i.privacy_status,"selfDeclaredMadeForKids":i.made_for_kids}}))).await?;
    reply.success()?;
    let url=upload_url(reply.location.as_deref().ok_or("Missing upload session URL")?)?;
    let mut offset=0;
    while offset<size{
        let chunk=read_chunk(file,offset,size).await?;
        let sent=chunk.len() as u64;
        let reply=c.send(c.client.put(url.clone()).header(CONTENT_TYPE,"video/mp4").header(CONTENT_LENGTH,sent.to_string())
            .header(CONTENT_RANGE,format!("bytes {}-{}/{}",offset,offset+sent-1,size)).body(chunk)).await?;
        if reply.status.as_u16()==308{offset=next_offset(reply.range.as_deref(),offset,sent,size)?;progress(offset,"uploading");continue;}
        reply.success()?;
        if offset+sent!=size{return Err("Provider finished before all bytes were sent".into());}
        let body=reply.json()?;
        let id=body["id"].as_str().filter(|id|valid_id(c.provider,id)).ok_or("Missing valid video ID")?;
        progress(size,"published");
        return Ok(id.into());
    }
    Err("Provider did not confirm publication".into())
}
async fn x(c:&Context<'_>,i:&PublishInput,file:&mut tokio::fs::File,size:u64,progress:&(dyn Fn(u64,&str)+Send+Sync))->Result<String,String>{
    if size.div_ceil(CHUNK as u64)>1000{return Err("X export exceeds supported segment count".into());}
    let reply=c.send(c.client.post(format!("{X_BASE}/media/upload/initialize")).json(&json!({"total_bytes":size,"media_type":"video/mp4","media_category":"tweet_video"}))).await?;
    reply.success()?;
    let value=reply.json()?;
    let id=value["data"]["id"].as_str().filter(|v|valid_id(c.provider,v)).ok_or("Missing valid media ID")?;
    let mut offset=0;
    let mut segment=0;
    while offset<size{
        let chunk=read_chunk(file,offset,size).await?;
        let sent=chunk.len() as u64;
        let form=Form::new().text("segment_index",segment.to_string()).part("media",Part::bytes(chunk).file_name("chunk.mp4").mime_str("video/mp4").map_err(|_|"Invalid media type")?);
        c.send(c.client.post(format!("{X_BASE}/media/upload/{id}/append")).multipart(form)).await?.success()?;
        offset+=sent;segment+=1;progress(offset,"uploading");
    }
    let reply=c.send(c.client.post(format!("{X_BASE}/media/upload/{id}/finalize"))).await?;
    reply.success()?;
    let mut body=reply.json()?;
    let deadline=Instant::now()+Duration::from_secs(420);
    loop{
        let info=&body["data"]["processing_info"];
        if info.is_null()||info["state"]=="succeeded"{break;}
        if !matches!(info["state"].as_str(),Some("pending"|"in_progress"))||Instant::now()>=deadline{return Err("X media processing failed or expired".into());}
        progress(size,"processing");
        tokio::select!{biased;_=c.cancel.cancelled()=>return Err("Publication cancelled".into()),_=tokio::time::sleep(Duration::from_secs(info["check_after_secs"].as_u64().unwrap_or(2).clamp(1,30)))=>{}}
        let mut status_url=reqwest::Url::parse(&format!("{X_BASE}/media/upload")).map_err(|_|"Invalid status endpoint")?;
        status_url.query_pairs_mut().append_pair("command","STATUS").append_pair("media_id",id);
        let reply=c.send(c.client.get(status_url)).await?;
        reply.success()?;body=reply.json()?;
    }
    let reply=c.send(c.client.post(format!("{X_BASE}/tweets")).json(&json!({"text":i.title,"media":{"media_ids":[id]}}))).await?;
    reply.success()?;
    let value=reply.json()?;
    let post=value["data"]["id"].as_str().filter(|v|valid_id(c.provider,v)).ok_or("Missing valid post ID")?;
    progress(size,"published");Ok(post.into())
}
fn verify_native_selection(expected:&std::path::Path,selected:&std::path::Path)->Result<bool,String>{
    let actual=crate::infra::local_path::checked_local_file(selected)?.canonicalize().map_err(|e|e.to_string())?;
    Ok(actual==expected)
}
#[tauri::command]
pub async fn publish_direct_export(app:AppHandle,db:State<'_,LocalDb>,state:State<'_,PrivacyState>,input:PublishInput)->Result<ClipperExportPublishRecord,String>{
    validate_input(&input)?;
    let platform=platform(&input.provider)?;
    let export=ExportRepository::get_by_id(&db.database,&input.export_id).await.map_err(|e|e.to_string())?.ok_or("Export not found")?;
    let grant=get_permission(&db.database,&export.project_id,&input.provider).await?;
    if !grant.enabled{return Err("Enable this publishing provider in Project privacy first".into());}
    let key=(export.id.clone(),input.provider.clone());
    let cancel=CancellationToken::new();
    {
        let mut active=state.0.lock().await;
        if active.publishes.contains_key(&key){return Err("Publication already running".into());}
        if get_permission(&db.database,&export.project_id,&input.provider).await?!=grant{return Err("Permission changed".into());}
        active.publishes.insert(key.clone(),PublishJob{project_id:export.project_id.clone(),provider:input.provider.clone(),cancel:cancel.clone()});
    }
    let result:Result<ClipperExportPublishRecord,String>=async{
        let history=ExportPublishRepository::list_by_export_id(&db.database,&export.id).await.map_err(|e|e.to_string())?;
        if history.iter().any(|r|r.platform==platform&&r.status=="succeeded"){return Err("Already published to this provider".into());}
        let previous_pending=history.iter().any(|r|r.platform==platform&&r.status=="pending");
        if previous_pending&&!input.retry_uncertain{return Err("Previous outcome uncertain. Check the provider before explicitly retrying".into());}
        let path=clipper_export_file_path(&app,&export.project_id,&export.file_name)?;
        if path.extension().and_then(|v|v.to_str()).is_none_or(|s|!s.eq_ignore_ascii_case("mp4")){return Err("Only rendered MP4 exports are supported".into());}
        let snapshot_cancel=cancel.clone();
        let media=tauri::async_runtime::spawn_blocking(move||super::media_source::snapshot_with_token(path,&snapshot_cancel))
            .await.map_err(|e|e.to_string())??;
        let size=media.identity.size;
        if size==0||export.file_size<0||size!=export.file_size as u64{return Err("Export size differs from its local record".into());}
        let token={let active=state.0.lock().await;available_key(&active,&input.provider)?};
        let privacy=if grant.remind{"\nThis sends the selected video, metadata, IP and access token directly to the provider. The provider may retain data or charge fees."}else{""};
        let retry_notice=uncertain_retry_notice(previous_pending);
        let message=format!("Publish a user-selected local file to {}?\nProject: {}\nFile: {}\nBytes: {}\nSHA-256: {}\nTitle / post: {}\nDescription: {}\nVisibility: {}\nMade for kids: {}{}{}\n\nThe editor's export record is not proof of render provenance. Verify the actual file. After accepting, you must independently select this exact file in the native file picker.",
            platform,super::dialog_field(&export.project_id,160),
            super::dialog_field(&media.identity.path.to_string_lossy(),1024),size,media.identity.digest,
            super::dialog_field(&input.title,280),super::dialog_field(&input.description,5000),
            input.privacy_status.as_deref().unwrap_or("Account visibility (X)"),input.made_for_kids.map(|v|v.to_string()).unwrap_or_else(||"Not applicable".into()),privacy,retry_notice);
        let dialog=app.clone();
        let dialog_slot=super::native_dialog_slots().acquire_owned().await.map_err(|_|"Native dialog unavailable")?;
        let accepted=tauri::async_runtime::spawn_blocking(move||{
            let _dialog_slot=dialog_slot;
            dialog.dialog().message(message).title("Confirm publication").kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show()
        }).await.map_err(|_|"Publication confirmation failed")?;
        if !accepted||cancel.is_cancelled()||get_permission(&db.database,&export.project_id,&input.provider).await?!=grant{return Err("Publication cancelled or permission changed".into());}
        // A native file selection, not a renderer-supplied ID, authorizes the
        // specific held bytes. No request or pending publication record exists
        // before this succeeds. The picker never preselects the filename.
        let expected=media.identity.path.clone();
        let dialog=app.clone();
        let picker_slot=super::native_dialog_slots().acquire_owned().await.map_err(|_|"Native dialog unavailable")?;
        let chosen=tauri::async_runtime::spawn_blocking(move||{
            let _picker_slot=picker_slot;
            let mut picker=dialog.dialog().file().set_title("Select exact export to publish").add_filter("MP4 video",&["mp4"]);
            if let Some(parent)=expected.parent(){picker=picker.set_directory(parent);}
            let chosen=picker.blocking_pick_file().ok_or("Export selection cancelled")?.into_path().map_err(|e|e.to_string())?;
            verify_native_selection(&expected,&chosen)
        }).await.map_err(|e|e.to_string())??;
        if !chosen||cancel.is_cancelled()||get_permission(&db.database,&export.project_id,&input.provider).await?!=grant{return Err("Publication cancelled, file differs, or permission changed".into());}
        // The Windows held handle denies mutation/deletion. An anonymous
        // non-Windows snapshot must be compared with the file actually selected.
        #[cfg(not(windows))]
        {
            let expected=media.identity.clone();
            tauri::async_runtime::spawn_blocking(move||super::media_source::verify_current_identity(&expected,None))
                .await.map_err(|e|e.to_string())??;
        }
        if cancel.is_cancelled()||get_permission(&db.database,&export.project_id,&input.provider).await?!=grant{return Err("Publication cancelled or permission changed".into());}
        let raw=media.file;
        let job=uuid::Uuid::new_v4().to_string();
        let receipt=|status:&str,external_id:Option<String>,watch_url:Option<String>,error_message:Option<String>|ClipperExportPublishUpsertInput{
            export_id:export.id.clone(),platform:platform.into(),status:status.into(),job_id:Some(job.clone()),external_id,watch_url,error_message,published_at:None,
        };
        // Record uncertainty before the first request. Never automatically retry a publish.
        ExportPublishRepository::upsert(&db.database,receipt("pending",None,None,Some("Outcome not yet confirmed".into()))).await.map_err(|e|e.to_string())?;
        let client=Client::builder().https_only(true).redirect(reqwest::redirect::Policy::none()).referer(false).timeout(Duration::from_secs(300)).build().map_err(|_|"Could not initialize provider client")?;
        let transport=HttpTransport(client.clone());
        let c=Context{client:&client,transport:&transport,provider:&input.provider,token:&token,cancel:&cancel,deadline:Instant::now()+Duration::from_secs(7200)};
        let progress=|bytes,phase:&str|{let _=app.emit("privacy-publish-progress",Progress{export_id:&export.id,provider:&input.provider,bytes,total:size,phase});};
        let mut file=tokio::fs::File::from_std(raw);
        let remote=if platform=="youtube"{youtube(&c,&input,&mut file,size,&progress).await}else{x(&c,&input,&mut file,size,&progress).await};
        let id=match remote{Ok(id)=>id,Err(e)=>{
            let _=ExportPublishRepository::upsert(&db.database,receipt("pending",None,None,Some(e.clone()))).await;
            emit_exports_changed(&app,ClipperExportsChangedEvent::new(Some(export.project_id.clone()),Some(export.id.clone()),EXPORTS_CHANGED_REASON_PUBLISH));
            return Err(format!("{e}. Check the provider before retrying; remote outcome may be uncertain."));
        }};
        let url=if platform=="youtube"{format!("https://www.youtube.com/watch?v={id}")}else{format!("https://x.com/i/web/status/{id}")};
        let record=ExportPublishRepository::upsert(&db.database,receipt("succeeded",Some(id),Some(url),None)).await.map_err(|_|"Provider confirmed publication but local receipt failed; check provider before retrying")?;
        emit_exports_changed(&app,ClipperExportsChangedEvent::new(Some(export.project_id.clone()),Some(export.id.clone()),EXPORTS_CHANGED_REASON_PUBLISH));
        Ok(record)
    }.await;
    state.0.lock().await.publishes.remove(&key);
    result
}
#[tauri::command]
pub async fn cancel_direct_publish(state:State<'_,PrivacyState>,export_id:String,provider:String)->Result<(),String>{
    platform(&provider)?;
    if let Some(job)=state.0.lock().await.publishes.get(&(export_id,provider)){job.cancel.cancel();}
    Ok(())
}
#[cfg(test)]
mod privacy_tests{
    use super::*;
    use std::{collections::VecDeque,sync::Mutex};
    #[test]
    fn selection_rejects_same_size_substitute(){
        let dir=tempfile::tempdir().unwrap();
        let a=dir.path().join("a.mp4");let b=dir.path().join("b.mp4");
        std::fs::write(&a,b"same").unwrap();std::fs::write(&b,b"size").unwrap();
        let expected=a.canonicalize().unwrap();
        assert!(verify_native_selection(&expected,&a).unwrap());
        assert!(!verify_native_selection(&expected,&b).unwrap());
    }
    struct Mock{replies:Mutex<VecDeque<Reply>>,seen:Mutex<Vec<(String,String)>>}
    impl Transport for Mock{
        fn execute<'a>(&'a self,r:Request,_:&'a CancellationToken)->ReplyFuture<'a>{Box::pin(async move{
            assert_eq!(r.headers().get("authorization").unwrap(),"Bearer synthetic");
            self.seen.lock().unwrap().push((r.method().to_string(),r.url().path().into()));
            self.replies.lock().unwrap().pop_front().ok_or("Unexpected request".into())
        })}
    }
    fn response(status:u16,body:Value,location:Option<&str>)->Reply{Reply{status:StatusCode::from_u16(status).unwrap(),body:serde_json::to_vec(&body).unwrap(),location:location.map(str::to_owned),range:None}}
    #[test]
    fn uncertain_retry_requires_explicit_trusted_disclosure() {
        assert!(uncertain_retry_notice(false).is_empty());
        assert!(uncertain_retry_notice(true).contains("duplicate"));
        assert!(uncertain_retry_notice(true).contains("MAY ALREADY BE LIVE"));
    }
    #[test]fn destination_and_offset(){
        assert!(upload_url("https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc").is_ok());
        for url in ["http://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc","https://evil.example/upload/youtube/v3/videos?upload_id=abc","https://user@www.googleapis.com/upload/youtube/v3/videos?upload_id=abc"]{assert!(upload_url(url).is_err());}
        assert_eq!(next_offset(Some("bytes=0-3"),0,4,8).unwrap(),4);
        assert!(next_offset(Some("bytes=0-8"),0,4,8).is_err());
        assert_ne!(super::super::key("p","youtube").unwrap(),super::super::key("p","youtube-publish").unwrap());
    }
    #[tokio::test]async fn direct_sequences_and_revocation(){
        let path=std::env::temp_dir().join(format!("publish-{}.mp4",uuid::Uuid::new_v4()));
        std::fs::write(&path,[1u8,2,3,4]).unwrap();
        let mut file=tokio::fs::File::open(&path).await.unwrap();
        let client=Client::new();let cancel=CancellationToken::new();
        let mock=Mock{replies:Mutex::new(VecDeque::from([
            response(200,json!({}),Some("https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc")),
            response(200,json!({"id":"abcdefghijk"}),None),
            response(200,json!({"data":{"id":"123"}}),None),
            response(204,json!({}),None),response(200,json!({"data":{"id":"123"}}),None),
            response(201,json!({"data":{"id":"456"}}),None)
        ])),seen:Mutex::new(vec![])};
        let mut i=PublishInput{export_id:"e".into(),provider:"youtube-publish".into(),title:"test".into(),description:"".into(),privacy_status:Some("private".into()),made_for_kids:Some(false),retry_uncertain:false};
        {let c=Context{client:&client,transport:&mock,provider:&i.provider,token:"synthetic",cancel:&cancel,deadline:Instant::now()+Duration::from_secs(20)};
        assert_eq!(youtube(&c,&i,&mut file,4,&|_,_|{}).await.unwrap(),"abcdefghijk");}
        i.provider="x-publish".into();i.privacy_status=None;i.made_for_kids=None;
        let c=Context{client:&client,transport:&mock,provider:&i.provider,token:"synthetic",cancel:&cancel,deadline:Instant::now()+Duration::from_secs(20)};
        assert_eq!(x(&c,&i,&mut file,4,&|_,_|{}).await.unwrap(),"456");
        cancel.cancel();assert!(x(&c,&i,&mut file,4,&|_,_|{}).await.is_err());
        assert_eq!(mock.seen.lock().unwrap().iter().map(|(m,p)|format!("{m} {p}")).collect::<Vec<_>>(),vec!["POST /upload/youtube/v3/videos","PUT /upload/youtube/v3/videos","POST /2/media/upload/initialize","POST /2/media/upload/123/append","POST /2/media/upload/123/finalize","POST /2/tweets"]);
        drop(file);let _=std::fs::remove_file(path);
    }
}
