use http_range_header::parse_range_header;
use serde::Serialize;
use std::{
    collections::HashMap,
    fs::File,
    io::{Read, Seek, SeekFrom},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use tauri::http::{header, Method, Request, Response, StatusCode};

const MEDIA_PROTOCOL: &str = "grepcut-media";

// Cap pojedynczego body z protokołu media. Wbudowane WebView2/WebKit i tak
// pobiera duże pliki kolejnymi Range requestami, więc nie ma sensu trzymać
// w pamięci więcej niż jeden chunk naraz — to zapobiega OOM/crashowi procesu
// Tauri przy importowaniu wielogigabajtowych wideo.
const MAX_RANGE_CHUNK: u64 = 8 * 1024 * 1024;

static MEDIA_REGISTRY: OnceLock<Mutex<HashMap<String, PathBuf>>> = OnceLock::new();

fn registry() -> &'static Mutex<HashMap<String, PathBuf>> {
    MEDIA_REGISTRY.get_or_init(|| Mutex::new(HashMap::new()))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredMediaSource {
    url: String,
}

fn register_canonical(path: &Path) -> Result<RegisteredMediaSource, String> {
    let checked = crate::infra::local_path::checked_local_file(path)?;
    let canonical = std::fs::canonicalize(&checked)
        .map_err(|error| format!("Cannot resolve media path '{}': {}", path.display(), error))?;

    if !canonical.is_file() {
        return Err(format!("Media path is not a file: {}", canonical.display()));
    }

    // A capability URL is not a hash of a predictable file path. Reuse a random
    // session capability for the same canonical file.
    let mut entries = registry().lock().map_err(|error| error.to_string())?;
    let token = entries.iter().find(|(_, value)| **value == canonical)
        .map(|(token, _)| token.clone()).unwrap_or_else(|| uuid::Uuid::new_v4().simple().to_string());
    entries.insert(token.clone(), canonical);

    Ok(RegisteredMediaSource {
        url: media_url(&token),
    })
}

#[tauri::command]
pub fn register_media_source(path: String) -> Result<RegisteredMediaSource, String> {
    register_canonical(Path::new(&path))
}

pub fn media_protocol_handler(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    let origin = request.headers().get(header::ORIGIN).cloned();
    if origin.as_ref().is_some_and(|o| !o.to_str().is_ok_and(allowed_origin)) {
        return Response::builder().status(StatusCode::FORBIDDEN).body(Vec::new()).unwrap_or_else(error_response);
    }
    let mut response = handle_media_request(request);
    if let Some(origin) = origin {
        response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin);
        response.headers_mut().insert(header::VARY, tauri::http::HeaderValue::from_static("Origin"));
    }
    response
}

fn handle_media_request(request: Request<Vec<u8>>) -> Response<Vec<u8>> {
    if request.method() == Method::OPTIONS {
        return response_builder(StatusCode::NO_CONTENT, "application/octet-stream", 0)
            .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, HEAD, OPTIONS")
            .header(header::ACCESS_CONTROL_ALLOW_HEADERS, "Range, Content-Type")
            .body(Vec::new())
            .unwrap_or_else(error_response);
    }

    if request.method() != Method::GET && request.method() != Method::HEAD {
        return response_builder(StatusCode::METHOD_NOT_ALLOWED, "text/plain", 0)
            .body(b"method not allowed".to_vec())
            .unwrap_or_else(error_response);
    }

    match resolve_request_path(&request) {
        Ok(path) => serve_file(request, path),
        Err(message) => response_builder(StatusCode::NOT_FOUND, "text/plain", message.len() as u64)
            .body(message.into_bytes())
            .unwrap_or_else(error_response),
    }
}

fn resolve_request_path(request: &Request<Vec<u8>>) -> Result<PathBuf, String> {
    let token = request.uri().path().trim_start_matches('/');
    if token.len() != 32 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid media capability".into());
    }
    let path = registry().lock().map_err(|e| e.to_string())?.get(token).cloned()
        .ok_or_else(|| "Unknown media capability".to_string())?;
    let checked = crate::infra::local_path::checked_local_file(&path)?;
    if std::fs::canonicalize(&checked).map_err(|e| e.to_string())? != path {
        return Err("Media source no longer available".into());
    }
    Ok(path)
}

fn allowed_origin(origin: &str) -> bool {
    matches!(origin, "https://tauri.localhost" | "tauri://localhost")
        || (cfg!(debug_assertions) && origin == "http://localhost:1420")
}

pub(crate) fn serve_file(request: Request<Vec<u8>>, path: PathBuf) -> Response<Vec<u8>> {
    let metadata = match std::fs::metadata(&path) {
        Ok(metadata) => metadata,
        Err(error) => {
            return response_builder(StatusCode::NOT_FOUND, "text/plain", 0)
                .body(format!("media file not found: {}", error).into_bytes())
                .unwrap_or_else(error_response);
        }
    };

    let file_len = metadata.len();
    let mime = mime_for_path(&path);
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok());

    let range = match range_header {
        Some(value) => match parse_range(value, file_len) {
            Ok(range) => Some(range),
            Err(_) => {
                return response_builder(StatusCode::RANGE_NOT_SATISFIABLE, "text/plain", 0)
                    .header(header::CONTENT_RANGE, format!("bytes */{}", file_len))
                    .body(Vec::new())
                    .unwrap_or_else(error_response);
            }
        },
        None => None,
    };

    let (start, end, status) = match range {
        Some((start, end)) => {
            // Ograniczamy zakres do MAX_RANGE_CHUNK aby nigdy nie alokować
            // jednorazowo więcej niż chunk. Klient dokończy pobieranie kolejnymi
            // Range requestami (Content-Range mówi mu ile faktycznie dostał).
            let capped_end = end.min(start.saturating_add(MAX_RANGE_CHUNK - 1));
            (start, capped_end, StatusCode::PARTIAL_CONTENT)
        }
        None => {
            if file_len == 0 {
                (0, 0, StatusCode::OK)
            } else if file_len <= MAX_RANGE_CHUNK {
                (0, file_len - 1, StatusCode::OK)
            } else {
                // Duży plik bez nagłówka Range — odpowiadamy 206 z pierwszym
                // chunkiem. WebView/<video> zacznie odtąd chodzić Range'ami,
                // zamiast oczekiwać całego pliku w jednej odpowiedzi.
                (0, MAX_RANGE_CHUNK - 1, StatusCode::PARTIAL_CONTENT)
            }
        }
    };

    let body_len = if file_len == 0 { 0 } else { end - start + 1 };
    let mut builder = response_builder(status, mime, body_len);
    if status == StatusCode::PARTIAL_CONTENT {
        builder = builder.header(
            header::CONTENT_RANGE,
            format!("bytes {}-{}/{}", start, end, file_len),
        );
    }

    if request.method() == Method::HEAD || body_len == 0 {
        return builder.body(Vec::new()).unwrap_or_else(error_response);
    }

    let body = match read_file_range(&path, start, body_len) {
        Ok(body) => body,
        Err(error) => {
            return response_builder(StatusCode::INTERNAL_SERVER_ERROR, "text/plain", 0)
                .body(format!("failed to read media: {}", error).into_bytes())
                .unwrap_or_else(error_response);
        }
    };

    builder.body(body).unwrap_or_else(error_response)
}

fn response_builder(
    status: StatusCode,
    content_type: &str,
    content_length: u64,
) -> tauri::http::response::Builder {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_LENGTH, content_length.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(
            header::ACCESS_CONTROL_EXPOSE_HEADERS,
            "Accept-Ranges, Content-Length, Content-Range",
        )
}

fn error_response(_: tauri::http::Error) -> Response<Vec<u8>> {
    Response::builder()
        .status(StatusCode::INTERNAL_SERVER_ERROR)
        .body(Vec::new())
        .expect("static response should be valid")
}

fn read_file_range(path: &Path, start: u64, len: u64) -> std::io::Result<Vec<u8>> {
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(start))?;
    let mut buffer = vec![0; len as usize];
    file.read_exact(&mut buffer)?;
    Ok(buffer)
}

fn parse_range(value: &str, file_len: u64) -> Result<(u64, u64), ()> {
    if file_len == 0 {
        return Err(());
    }
    let validated = parse_range_header(value)
        .map_err(|_| ())?
        .validate(file_len)
        .map_err(|_| ())?;
    let range = validated.first().ok_or(())?;
    Ok((*range.start(), *range.end()))
}

fn media_url(token: &str) -> String {
    // Windows WebView2 serves custom protocols as http(s)://<scheme>.localhost/.
    // Keep `https` in sync with `useHttpsScheme: true` on the main window in tauri.conf.json.
    if cfg!(windows) {
        format!("https://{}.localhost/{}", MEDIA_PROTOCOL, token)
    } else {
        format!("{}://localhost/{}", MEDIA_PROTOCOL, token)
    }
}

fn mime_for_path(path: &Path) -> &'static str {
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "avi" => "video/x-msvideo",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "ogg" | "oga" => "audio/ogg",
        "flac" => "audio/flac",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn caps_large_media_reads_and_reports_the_actual_range() {
        let path = std::env::temp_dir().join(format!("clipper-range-{}.mp4", uuid::Uuid::new_v4()));
        let file = File::create(&path).unwrap();
        let file_len = MAX_RANGE_CHUNK * 2 + 13;
        file.set_len(file_len).unwrap();
        drop(file);
        let request = Request::builder().method(Method::GET).uri("https://grepcut-media.localhost/token")
            .header(header::RANGE, "bytes=0-").body(Vec::new()).unwrap();
        let response = serve_file(request, path.clone());
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.body().len(), MAX_RANGE_CHUNK as usize);
        assert_eq!(response.headers()[header::CONTENT_RANGE], format!("bytes 0-{}/{}", MAX_RANGE_CHUNK - 1, file_len));
        let request = Request::builder().method(Method::GET).uri("https://grepcut-media.localhost/token")
            .header(header::RANGE, format!("bytes={}-", file_len - 13)).body(Vec::new()).unwrap();
        let response = serve_file(request, path.clone());
        assert_eq!(response.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(response.body().len(), 13);
        std::fs::remove_file(&path).unwrap();
        let request = Request::builder().method(Method::GET).uri("https://grepcut-media.localhost/token").body(Vec::new()).unwrap();
        assert_eq!(serve_file(request, path).status(), StatusCode::NOT_FOUND);
    }
}
