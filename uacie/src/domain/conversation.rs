use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::MessageRecord;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConversationRecord {
    pub id: String,
    pub source_id: String,
    pub project_id: Option<String>,
    pub external_id: String,
    pub title: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub metadata: Value,
}

#[derive(Clone, Debug)]
pub struct ImportedConversation {
    pub external_id: String,
    pub title: String,
    pub created_at: Option<String>,
    pub updated_at: Option<String>,
    pub metadata: Value,
    pub messages: Vec<ImportedMessage>,
    pub events: Vec<ImportedEvent>,
}

#[derive(Clone, Debug)]
pub struct ImportedMessage {
    pub external_id: Option<String>,
    pub sequence: u64,
    pub role: String,
    pub author: Option<String>,
    pub timestamp: Option<String>,
    pub content: String,
    pub metadata: Value,
    pub provenance: Value,
}

#[derive(Clone, Debug)]
pub struct ImportedEvent {
    pub external_id: Option<String>,
    pub sequence: u64,
    pub kind: String,
    pub timestamp: Option<String>,
    pub payload: Value,
    pub provenance: Value,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ConversationWithMessages {
    pub conversation: ConversationRecord,
    pub messages: Vec<MessageRecord>,
}
