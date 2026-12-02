use std::collections::BTreeMap;

use serde_json::Value;

use crate::{
    Result, UacieError,
    domain::{ImportedConversation, ImportedEvent, ImportedMessage},
};

pub fn parse_session(bytes: &[u8]) -> Result<Vec<ImportedConversation>> {
    let text = std::str::from_utf8(bytes)
        .map_err(|e| UacieError::InvalidInput(format!("Codex JSONL is not valid UTF-8: {e}")))?;
    let mut records = Vec::new();
    for (index, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let value = serde_json::from_str::<Value>(line).map_err(|error| {
            UacieError::InvalidInput(format!(
                "invalid Codex JSONL at line {}: {error}",
                index + 1
            ))
        })?;
        records.push((index as u64, value));
    }
    parse_records(records)
}

pub fn parse_history(bytes: &[u8]) -> Result<Vec<ImportedConversation>> {
    let text = std::str::from_utf8(bytes)
        .map_err(|e| UacieError::InvalidInput(format!("Codex history is not valid UTF-8: {e}")))?;
    let mut conversations: BTreeMap<String, ImportedConversation> = BTreeMap::new();
    for (line_no, line) in text.lines().enumerate() {
        if line.trim().is_empty() {
            continue;
        }
        let value: Value = serde_json::from_str(line).map_err(|error| {
            UacieError::InvalidInput(format!(
                "invalid Codex history at line {}: {error}",
                line_no + 1
            ))
        })?;
        let session_id = string_field(&value, &["session_id"])
            .unwrap_or_else(|| "history-unknown-session".into());
        let conversation =
            conversations
                .entry(session_id.clone())
                .or_insert_with(|| ImportedConversation {
                    external_id: session_id.clone(),
                    title: format!("Codex prompt history — {session_id}"),
                    created_at: None,
                    updated_at: None,
                    metadata: serde_json::json!({
                        "source_untrusted": true,
                        "format": "Codex CLI prompt history; not a full session transcript",
                    }),
                    messages: Vec::new(),
                    events: Vec::new(),
                });
        let text = value
            .get("text")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let timestamp = value
            .get("ts")
            .and_then(Value::as_i64)
            .and_then(|ts| chrono::DateTime::from_timestamp(ts, 0))
            .map(|dt| dt.to_rfc3339());
        let sequence = conversation.messages.len() as u64;
        conversation.messages.push(ImportedMessage {
            external_id: Some(format!("line-{}", line_no + 1)),
            sequence,
            role: "user".into(),
            author: None,
            timestamp,
            content: text.to_string(),
            metadata: serde_json::json!({"source_untrusted": true}),
            provenance: serde_json::json!({
                "line": line_no + 1,
                "sessionId": session_id,
            }),
        });
    }
    Ok(conversations.into_values().collect())
}

pub fn parse_json(value: Value) -> Result<Vec<ImportedConversation>> {
    let records = match value {
        Value::Array(values) => values
            .into_iter()
            .enumerate()
            .map(|(i, value)| (i as u64, value))
            .collect(),
        Value::Object(object) => object
            .get("events")
            .or_else(|| object.get("records"))
            .and_then(Value::as_array)
            .map(|values| {
                values
                    .iter()
                    .cloned()
                    .enumerate()
                    .map(|(i, v)| (i as u64, v))
                    .collect()
            })
            .unwrap_or_else(|| vec![(0, Value::Object(object))]),
        _ => {
            return Err(UacieError::Unsupported(
                "Codex JSON must contain records".into(),
            ));
        }
    };
    parse_records(records)
}

fn parse_records(records: Vec<(u64, Value)>) -> Result<Vec<ImportedConversation>> {
    if records.is_empty() {
        return Err(UacieError::Unsupported(
            "Codex session contains no records".into(),
        ));
    }
    let default_session_id = records
        .iter()
        .find_map(|(_, value)| {
            value
                .get("payload")
                .and_then(|payload| string_field(payload, &["id", "session_id"]))
                .or_else(|| string_field(value, &["session_id"]))
        })
        .unwrap_or_else(|| "codex-session".into());
    let mut conversations: BTreeMap<String, ImportedConversation> = BTreeMap::new();
    for (line_no, value) in records {
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or("record");
        let payload = value.get("payload").unwrap_or(&value);
        let session_id = string_field(&value, &["session_id"])
            .or_else(|| string_field(payload, &["session_id"]))
            .unwrap_or_else(|| default_session_id.clone());
        let conversation =
            conversations
                .entry(session_id.clone())
                .or_insert_with(|| ImportedConversation {
                    external_id: session_id.clone(),
                    title: format!("Codex session {session_id}"),
                    created_at: None,
                    updated_at: None,
                    metadata: serde_json::json!({"source_untrusted": true}),
                    messages: Vec::new(),
                    events: Vec::new(),
                });
        if matches!(kind, "session_meta" | "session_metadata") {
            conversation.metadata = serde_json::json!({
                "source_untrusted": true,
                "session": payload,
            });
        }

        if let Some((role, text, message_id)) = extract_message(kind, payload) {
            let sequence = conversation.messages.len() as u64;
            conversation.messages.push(ImportedMessage {
                external_id: message_id.or_else(|| Some(format!("line-{line_no}"))),
                sequence,
                role,
                author: None,
                timestamp: timestamp(&value).or_else(|| timestamp(payload)),
                content: text,
                metadata: serde_json::json!({
                    "source_untrusted": true,
                    "recordType": kind,
                }),
                provenance: serde_json::json!({
                    "line": line_no + 1,
                    "recordType": kind,
                }),
            });
            continue;
        }

        if kind == "session_meta"
            || kind == "turn_context"
            || kind == "event_msg"
            || kind == "response_item"
            || kind == "record"
        {
            let event_kind = classify_event(kind, payload);
            let sequence = conversation.events.len() as u64;
            conversation.events.push(ImportedEvent {
                external_id: string_field(payload, &["id", "call_id", "item_id"]),
                sequence,
                kind: event_kind,
                timestamp: timestamp(&value).or_else(|| timestamp(payload)),
                payload: value.clone(),
                provenance: serde_json::json!({
                    "source_untrusted": true,
                    "line": line_no + 1,
                }),
            });
        }
    }
    Ok(conversations.into_values().collect())
}

fn extract_message(kind: &str, payload: &Value) -> Option<(String, String, Option<String>)> {
    let payload_type = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if kind == "response_item" && payload_type == "message" {
        let role = string_field(payload, &["role"]).unwrap_or_else(|| "unknown".into());
        let content = payload.get("content").map(flatten_text).unwrap_or_default();
        if !content.is_empty() {
            return Some((role, content, string_field(payload, &["id"])));
        }
    }
    if kind == "event_msg" {
        let event_type = string_field(payload, &["type"]).unwrap_or_default();
        let role = match event_type.as_str() {
            "user_message" => "user",
            "agent_message" | "assistant_message" => "assistant",
            _ => return None,
        };
        let text = string_field(payload, &["message", "text", "content"]).unwrap_or_default();
        if !text.is_empty() {
            return Some((role.into(), text, string_field(payload, &["id"])));
        }
    }
    if let Some(role) = string_field(payload, &["role"]) {
        let text = payload
            .get("content")
            .or_else(|| payload.get("text"))
            .map(flatten_text)
            .unwrap_or_default();
        if !text.is_empty() {
            return Some((role, text, string_field(payload, &["id", "message_id"])));
        }
    }
    None
}

fn classify_event(record_kind: &str, payload: &Value) -> String {
    let payload_type = payload
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if payload_type.contains("function_call") || payload_type.contains("tool_call") {
        "tool_call".into()
    } else if payload_type.contains("function_call_output")
        || payload_type.contains("tool_result")
        || payload_type.contains("tool_output")
    {
        "tool_result".into()
    } else if record_kind == "session_meta" {
        "session_metadata".into()
    } else if record_kind == "turn_context" {
        "turn_context".into()
    } else {
        format!("codex:{record_kind}:{payload_type}")
    }
}

fn flatten_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Array(values) => values
            .iter()
            .map(flatten_text)
            .filter(|text| !text.trim().is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
        Value::Object(object) => object
            .get("text")
            .or_else(|| object.get("content"))
            .map(flatten_text)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

fn string_field(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .filter(|value| !value.trim().is_empty())
        .map(str::to_string)
}

fn timestamp(value: &Value) -> Option<String> {
    string_field(value, &["timestamp", "created_at", "ts"])
}
