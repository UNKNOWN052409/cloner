use std::path::Path;

use crate::{
    Result, UacieError,
    domain::{ImportedConversation, ImportedMessage},
};

pub fn parse(path: &Path, bytes: &[u8], kind: &str) -> Result<Vec<ImportedConversation>> {
    let content = std::str::from_utf8(bytes)
        .map_err(|e| UacieError::InvalidInput(format!("document is not valid UTF-8: {e}")))?;
    if content.trim().is_empty() {
        return Err(UacieError::InvalidInput("document is empty".into()));
    }
    let title = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.trim().is_empty())
        .unwrap_or("Imported document")
        .to_string();
    Ok(vec![ImportedConversation {
        external_id: "document".into(),
        title,
        created_at: None,
        updated_at: None,
        metadata: serde_json::json!({
            "source_untrusted": true,
            "documentKind": kind,
            "byteLength": bytes.len(),
        }),
        messages: vec![ImportedMessage {
            external_id: Some("document-content".into()),
            sequence: 0,
            role: "source".into(),
            author: None,
            timestamp: None,
            content: content.to_string(),
            metadata: serde_json::json!({"source_untrusted": true}),
            provenance: serde_json::json!({
                "path": path.to_string_lossy(),
                "lineStart": 1,
                "lineEnd": content.lines().count(),
            }),
        }],
        events: Vec::new(),
    }])
}
