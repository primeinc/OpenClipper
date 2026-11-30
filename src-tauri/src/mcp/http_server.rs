//! Optional authenticated loopback transport. No Studio or media routes.
use std::{sync::Arc, time::Duration};
use axum::{Router, extract::{Request, State as AxumState}, http::{HeaderMap, StatusCode, header}, middleware::{self, Next}, response::{IntoResponse, Response}};
use rmcp::transport::streamable_http_server::{StreamableHttpServerConfig, StreamableHttpService, session::local::LocalSessionManager};
use sea_orm::DatabaseConnection;
use serde::Serialize;
use tauri::{AppHandle, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio_util::sync::CancellationToken;
use crate::mcp::server::OpenClipperMcpServer;
use crate::storage::database::LocalDb;

#[derive(Clone, Serialize)]
pub struct HttpConnection { url: String, token: String }
#[derive(Clone)]
struct AuthState { token: Arc<str>, host: Arc<str>, cancel: CancellationToken }

fn authorize(headers: &HeaderMap, auth: &AuthState) -> Result<(), StatusCode> {
    if auth.cancel.is_cancelled() { return Err(StatusCode::SERVICE_UNAVAILABLE); }
    // Native MCP clients only, not pages in a user's browser.
    if headers.contains_key(header::ORIGIN) { return Err(StatusCode::FORBIDDEN); }
    if headers.get(header::HOST).and_then(|h| h.to_str().ok()) != Some(auth.host.as_ref()) {
        return Err(StatusCode::FORBIDDEN);
    }
    let provided = headers.get(header::AUTHORIZATION).and_then(|h| h.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer ")).ok_or(StatusCode::UNAUTHORIZED)?;
    let expected = auth.token.as_bytes();
    if provided.len() != expected.len() { return Err(StatusCode::UNAUTHORIZED); }
    let difference = provided.as_bytes().iter().zip(expected).fold(0u8, |diff,(a,b)| diff | (a ^ b));
    if difference != 0 { return Err(StatusCode::UNAUTHORIZED); }
    Ok(())
}

async fn authenticate(AxumState(auth): AxumState<AuthState>, request: Request, next: Next) -> Response {
    if let Err(status) = authorize(request.headers(), &auth) { return status.into_response(); }
    tokio::select! {
        biased;
        _ = auth.cancel.cancelled() => StatusCode::SERVICE_UNAVAILABLE.into_response(),
        response = next.run(request) => response,
    }
}

struct Running {
    connection: HttpConnection,
    cancel: CancellationToken,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Running {
    fn drop(&mut self) { self.cancel.cancel(); self.task.abort(); }
}
#[derive(Default)]
struct HttpInner {
    running: Option<Running>,
    revision: u64,
}
impl HttpInner {
    fn stop(&mut self) {
        self.revision = self.revision.wrapping_add(1);
        self.running.take();
    }
    fn clear_finished(&mut self) {
        if self.running.as_ref().is_some_and(|r| r.task.is_finished()) { self.stop(); }
    }
    fn check_confirmation(&self, revision: u64) -> Result<(), String> {
        if self.revision != revision { return Err("HTTP MCP permission changed during confirmation".into()); }
        Ok(())
    }
}
#[derive(Default)]
pub struct McpHttpState(tokio::sync::Mutex<HttpInner>);

async fn start(database: Arc<DatabaseConnection>) -> Result<Running,String> {
    // The OS chooses an available loopback port. No env override or LAN binding.
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.map_err(|e|e.to_string())?;
    let addr = listener.local_addr().map_err(|e|e.to_string())?;
    let host = addr.to_string();
    let token = format!("{}{}", uuid::Uuid::new_v4().simple(), uuid::Uuid::new_v4().simple());
    let cancel = CancellationToken::new();
    let config = StreamableHttpServerConfig::default()
        .with_cancellation_token(cancel.clone()).with_json_response(true)
        .with_allowed_hosts(vec![host.clone()]);
    let mut manager = LocalSessionManager::default();
    manager.session_config.keep_alive = Some(Duration::from_secs(300));
    let service: StreamableHttpService<OpenClipperMcpServer, LocalSessionManager> = StreamableHttpService::new(
        move || Ok(OpenClipperMcpServer::new(database.clone())), Arc::new(manager), config);
    let auth = AuthState { token: Arc::from(token.as_str()), host: Arc::from(host.as_str()), cancel: cancel.clone() };
    let router = Router::new().nest_service("/mcp",service).layer(middleware::from_fn_with_state(auth,authenticate));
    let shutdown = cancel.clone();
    let task = tokio::spawn(async move {
        let _ = axum::serve(listener,router).with_graceful_shutdown(shutdown.cancelled_owned()).await;
    });
    Ok(Running { connection:HttpConnection{url:format!("http://{host}/mcp"),token},cancel,task })
}

#[tauri::command]
pub async fn get_mcp_http_connection(state: State<'_,McpHttpState>) -> Result<Option<HttpConnection>,String> {
    let mut current = state.0.lock().await;
    current.clear_finished();
    Ok(current.running.as_ref().map(|r|r.connection.clone()))
}

#[tauri::command]
pub async fn set_mcp_http_enabled(app:AppHandle, db:State<'_,LocalDb>, state:State<'_,McpHttpState>, enabled:bool)
    -> Result<Option<HttpConnection>,String> {
    let revision = {
        let mut current=state.0.lock().await;
        if !enabled { current.stop(); return Ok(None); }
        current.clear_finished();
        if let Some(r)=current.running.as_ref() { return Ok(Some(r.connection.clone())); }
        current.revision
    };
    // Do not hold the state lock across a native dialog. Revocation must
    // invalidate a pending confirmation rather than waiting for it.
    let approved=tauri::async_runtime::spawn_blocking(move||app.dialog()
        .message("Start a loopback-only MCP HTTP service for this session? Clients must know its random bearer token. Only projects with explicit MCP access are exposed. External clients may forward approved data elsewhere. Stop HTTP in Settings to revoke the token.")
        .title("Enable local HTTP MCP").kind(MessageDialogKind::Warning).buttons(MessageDialogButtons::OkCancel).blocking_show())
        .await.map_err(|_|"Privacy confirmation failed".to_string())?;
    if !approved {return Err("HTTP MCP enable cancelled".into());}
    let mut current=state.0.lock().await;
    current.check_confirmation(revision)?;
    let running=start(Arc::new(db.database.clone())).await?;
    let connection=running.connection.clone();
    current.revision = current.revision.wrapping_add(1);
    current.running=Some(running);
    Ok(Some(connection))
}

#[cfg(test)]
mod privacy_http_tests {
    use super::*;
    #[test]
    fn stop_invalidates_pending_enable_even_when_already_off() {
        let mut inner = HttpInner::default();
        let revision = inner.revision;
        inner.stop();
        assert!(inner.running.is_none());
        assert!(inner.check_confirmation(revision).is_err());
        assert!(inner.check_confirmation(inner.revision).is_ok());
    }
    #[tokio::test]
    async fn live_loopback_requires_token_and_rejects_browser_origins_and_studio_routes() {
        let path=std::env::temp_dir().join(format!("mcp-privacy-{}.sqlite3",uuid::Uuid::new_v4()));
        let db=crate::storage::database::connect_database_at_path(path.clone()).await.unwrap();
        let running=start(Arc::new(db.database.clone())).await.unwrap();
        let url=running.connection.url.clone();
        let token=running.connection.token.clone();
        let client=reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
        let payload=serde_json::json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"test","version":"1"}}});
        let request=||client.post(&url).header("accept","application/json, text/event-stream").json(&payload);
        assert_eq!(request().send().await.unwrap().status(),StatusCode::UNAUTHORIZED);
        assert_eq!(request().bearer_auth("wrong").send().await.unwrap().status(),StatusCode::UNAUTHORIZED);
        assert_eq!(request().bearer_auth(&token).header("origin","https://example.invalid").send().await.unwrap().status(),StatusCode::FORBIDDEN);
        assert_eq!(request().bearer_auth(&token).header("host","example.invalid").send().await.unwrap().status(),StatusCode::FORBIDDEN);
        assert!(request().bearer_auth(&token).send().await.unwrap().status().is_success());
        let studio=url.replace("/mcp","/studio-import/health");
        assert_eq!(client.get(studio).bearer_auth(&token).send().await.unwrap().status(),StatusCode::NOT_FOUND);
        drop(running);
        tokio::time::sleep(Duration::from_millis(100)).await;
        let fresh=reqwest::Client::builder().no_proxy().timeout(Duration::from_secs(5)).build().unwrap();
        assert!(fresh.post(&url).bearer_auth(&token).send().await.is_err());
        db.database.close().await.unwrap();
        let _=std::fs::remove_file(path);
    }
}
