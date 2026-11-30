use crate::infra::media_protocol;

pub fn register(builder: tauri::Builder<tauri::Wry>) -> tauri::Builder<tauri::Wry> {
    builder
        .register_asynchronous_uri_scheme_protocol("grepcut-media", |_ctx, request, responder| {
            tauri::async_runtime::spawn_blocking(move || {
                responder.respond(media_protocol::media_protocol_handler(request));
            });
        })
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("block-external-nav")
                .on_navigation(|_, url| {
                    url.scheme() == "tauri"
                    || matches!((url.scheme(), url.host_str()), ("https" | "http", Some("tauri.localhost")))
                    || (cfg!(debug_assertions) && url.scheme() == "http" && url.host_str() == Some("localhost") && url.port() == Some(1420))
                })
                .build(),
        )
}
