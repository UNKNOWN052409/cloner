use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct MessageRecord {
    pub id: String,
    pub conversation_id: String,
    pub sequence: u64,
    pub role: String,
    pub author: Option<String>,
    pub timestamp: Option<String>,
    pub content: String,
    pub metadata_json: String,
    pub provenance_json: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SearchHit {
    pub message_id: String,
    pub conversation_id: String,
    pub title: String,
    pub role: String,
    pub timestamp: Option<String>,
    pub snippet: String,
    pub score: f64,
    pub sequence: u64,
}
