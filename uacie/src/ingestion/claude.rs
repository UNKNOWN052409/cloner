use serde_json::Value;

use crate::{
    Result, UacieError,
    domain::{ImportedConversation, ImportedEvent, ImportedMessage},
};

pub fn parse(bytes: &[u8]) -> Result<Vec<ImportedConversation>> {
    parse_value(serde_json::from_slice(bytes)?)
}

pub fn parse_value(value: Value) -> Result<Vec<ImportedConversation>> {
    let candidates = conversation_values(&value);
    if candidates.is_empty() {
        return Err(UacieError::Unsupported(
            "Claude export has no recognized conversations/chats array".into(),
        ));
    }

    let mut output = Vec::new();
    for (index, conversation) in candidates.into_iter().enumerate() {
        let messages_value = ["chat_messages", "messages", "turns"]
            .iter()
            .find_map(|key| conversation.get(*key).and_then(Value::as_array))
            .ok_or_else(|| {
                UacieError::Unsupported(format!(
                    "Claude conversation {index} has no messages/turns array"
                ))
            })?;
        let mut messages = Vec::new();
        let mut events = Vec::new();
        for (sequence, raw) in messages_value.iter().enumerate() {
            let role = string_field(raw, &["sender", "role", "author"])
                .unwrap_or_else(|| "unknown".into());
            let content = raw
                .get("content")
                .or_else(|| raw.get("text"))
                .cloned()
                .unwrap_or(Value::Null);
            let message_id = string_field(raw, &["uuid", "id", "message_id"])
                .unwrap_or_else(|| format!("message-{sequence}"));
            let timestamp = string_field(raw, &["created_at", "timestamp", "updated_at"]);
            let text = flatten_text(&content);

            if text.trim().is_empty() && contains_tool_event(&content) {
                events.push(ImportedEvent {
                    external_id: Some(message_id.clone()),
                    sequence: sequence as u64,
                    kind: "tool_or_content_event".into(),
                    timestamp: timestamp.clone(),
                    payload: content.clone(),
                    provenance: serde_json::json!({
                        "source_untrusted": true,
                        "pointer": format!("/conversations/{index}/messages/{sequence}"),
                    }),
                });
            }
            messages.push(ImportedMessage {
                external_id: Some(message_id.clone()),
                sequence: sequence as u64,
                role,
                author: string_field(raw, &["name", "author_name"]),
                timestamp,
                content: text,
                metadata: serde_json::json!({
                    "source_untrusted": true,
                    "rawMessage": raw,
                }),
                provenance: serde_json::json!({
                    "pointer": format!("/conversations/{index}/messages/{sequence}"),
                    "messageId": message_id,
                }),
            });
            collect_tool_events(&content, sequence as u64, &message_id, &mut events);
        }
        let id = string_field(conversation, &["uuid", "id", "conversation_id"])
            .unwrap_or_else(|| format!("conversation-{index}"));
        output.push(ImportedConversation {
            external_id: id,
            title: string_field(conversation, &["name", "title"])
                .unwrap_or_else(|| format!("Imported Claude conversation {}", index + 1)),
            created_at: string_field(conversation, &["created_at", "createdAt"]),
            updated_at: string_field(conversation, &["updated_at", "updatedAt"]),
            metadata: serde_json::json!({
                "source_untrusted": true,
                "rawConversationMetadata": conversation.get("metadata"),
            }),
            messages,
            events,
        });
    }
    Ok(output)
}

fn conversation_values(value: &Value) -> Vec<&Value> {
    match value {
        Value::Array(values) => values.iter().collect(),
        Value::Object(object) => ["conversations", "chats", "threads"]
            .iter()
            .find_map(|key| object.get(*key).and_then(Value::as_array))
            .map(|values| values.iter().collect())
            .or_else(|| {
                ["chat_messages", "messages", "turns"]
                    .iter()
                    .any(|key| object.get(*key).is_some_and(Value::is_array))
                    .then_some(vec![value])
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

fn string_field(value: &Value, keys: &[&str]) -> Option<String> {
    keys.iter()
        .find_map(|key| value.get(*key).and_then(Value::as_str))
        .filter(|text| !text.trim().is_empty())
        .map(str::to_string)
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
        Value::Object(object) => {
            if let Some(text) = object.get("text").and_then(Value::as_str) {
                return text.to_string();
            }
            ["parts", "content", "blocks"]
                .iter()
                .find_map(|key| object.get(*key))
                .map(flatten_text)
                .unwrap_or_default()
        }
        _ => String::new(),
    }
}

fn contains_tool_event(value: &Value) -> bool {
    match value {
        Value::Array(values) => values.iter().any(contains_tool_event),
        Value::Object(object) => {
            object
                .get("type")
                .and_then(Value::as_str)
                .is_some_and(|kind| kind.contains("tool"))
                || object.values().any(contains_tool_event)
        }
        _ => false,
    }
}

fn collect_tool_events(
    value: &Value,
    sequence: u64,
    message_id: &str,
    out: &mut Vec<ImportedEvent>,
) {
    match value {
        Value::Array(values) => {
            for (index, value) in values.iter().enumerate() {
                collect_tool_events(
                    value,
                    sequence.saturating_mul(1000) + index as u64,
                    message_id,
                    out,
                );
            }
        }
        Value::Object(object) => {
            if let Some(kind) = object
                .get("type")
                .and_then(Value::as_str)
                .filter(|kind| kind.contains("tool"))
            {
                out.push(ImportedEvent {
                    external_id: Some(format!("{message_id}:{sequence}")),
                    sequence,
                    kind: kind.to_string(),
                    timestamp: None,
                    payload: Value::Object(object.clone()),
                    provenance: serde_json::json!({
                        "source_untrusted": true,
                        "messageId": message_id,
                    }),
                });
            }
            for value in object.values() {
                collect_tool_events(value, sequence, message_id, out);
            }
        }
        _ => {}
    }
}
