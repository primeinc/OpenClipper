use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter};

pub const CLIPPER_EXPORTS_CHANGED_EVENT: &str = "clipper-exports-changed";

pub const EXPORTS_CHANGED_REASON_UPSERT: &str = "upsert";
pub const EXPORTS_CHANGED_REASON_PATCH_SOCIAL: &str = "patch_social";
pub const EXPORTS_CHANGED_REASON_PUBLISH: &str = "publish";
pub const EXPORTS_CHANGED_REASON_DELETE: &str = "delete";
pub const EXPORTS_CHANGED_REASON_MCP: &str = "mcp";

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipperExportsChangedEvent {
    pub project_id: Option<String>,
    pub export_id: Option<String>,
    pub reason: String,
}

impl ClipperExportsChangedEvent {
    pub fn new(
        project_id: Option<String>,
        export_id: Option<String>,
        reason: impl Into<String>,
    ) -> Self {
        Self {
            project_id,
            export_id,
            reason: reason.into(),
        }
    }
}

pub fn emit_exports_changed(app: &AppHandle, detail: ClipperExportsChangedEvent) {
    let _ = app.emit(CLIPPER_EXPORTS_CHANGED_EVENT, detail);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_serializes_camel_case() {
        let event = ClipperExportsChangedEvent::new(
            Some("project-1".to_string()),
            Some("export-1".to_string()),
            EXPORTS_CHANGED_REASON_MCP,
        );
        let json = serde_json::to_value(&event).expect("serialize");
        assert_eq!(json["projectId"], "project-1");
        assert_eq!(json["exportId"], "export-1");
        assert_eq!(json["reason"], "mcp");
    }


}
