use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::ImportedConversation;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SourceRecord {
    pub id: String,
    pub kind: String,
    pub locator: String,
    pub sha256: String,
    pub imported_at: String,
    #[serde(default)]
    pub metadata: Value,
}

#[derive(Clone, Debug)]
pub struct ImportBatch {
    pub source: SourceRecord,
    pub source_bytes: Vec<u8>,
    pub conversations: Vec<ImportedConversation>,
}

impl ImportBatch {
    pub fn message_count(&self) -> usize {
        self.conversations.iter().map(|c| c.messages.len()).sum()
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct ImportReport {
    pub source_id: String,
    pub imported: bool,
    pub duplicate: bool,
    pub conversations: usize,
    pub messages: usize,
}

pub fn validate_batch(batch: &ImportBatch) -> crate::Result<()> {
    if batch.source.id.trim().is_empty() {
        return Err(crate::UacieError::InvalidInput(
            "source id must not be empty".into(),
        ));
    }
    if batch.source.sha256.len() != 64
        || !batch
            .source
            .sha256
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(crate::UacieError::InvalidInput(
            "source SHA-256 must be 64 hexadecimal characters".into(),
        ));
    }
    for conversation in &batch.conversations {
        if conversation.external_id.trim().is_empty() {
            return Err(crate::UacieError::InvalidInput(
                "conversation external id must not be empty".into(),
            ));
        }
        for message in &conversation.messages {
            if message.role.trim().is_empty() {
                return Err(crate::UacieError::InvalidInput(
                    "message role must not be empty".into(),
                ));
            }
        }
    }
    Ok(())
}

pub fn stable_source_id(sha256: &str) -> String {
    format!("src-{sha256}")
}

pub fn empty_metadata() -> serde_json::Value {
    serde_json::Value::Object(Default::default())
}
