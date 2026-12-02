use std::collections::HashSet;

use serde_json::{Map, Value};

use crate::{
    Result, UacieError,
    domain::{ImportedConversation, ImportedMessage},
};

pub fn parse(bytes: &[u8]) -> Result<Vec<ImportedConversation>> {
    parse_value(serde_json::from_slice(bytes)?)
}

pub fn parse_value(value: Value) -> Result<Vec<ImportedConversation>> {
    let items = match &value {
        Value::Array(items) => items.clone(),
        Value::Object(map) => map
            .get("conversations")
            .and_then(Value::as_array)
            .or_else(|| map.get("chats").and_then(Value::as_array))
            .cloned()
            .unwrap_or_else(|| vec![value.clone()]),
        _ => {
            return Err(UacieError::Unsupported(
                "ChatGPT export must be a conversation object or array".into(),
            ));
        }
    };
    let mut conversations = Vec::new();
    for (index, item) in items.into_iter().enumerate() {
        let object = item.as_object().ok_or_else(|| {
            UacieError::InvalidInput(format!("ChatGPT conversation {index} is not an object"))
        })?;
        let mapping = object
            .get("mapping")
            .and_then(Value::as_object)
            .ok_or_else(|| {
                UacieError::Unsupported(format!(
                    "ChatGPT conversation {index} has no recognizable mapping"
                ))
            })?;
        let current_node = object.get("current_node").and_then(Value::as_str);
        let current_branch_known = current_node.is_some_and(|node| mapping.contains_key(node));
        let mut current_branch = HashSet::new();
        if let Some(mut node_id) = current_node.filter(|_| current_branch_known) {
            for _ in 0..mapping.len() {
                if !current_branch.insert(node_id.to_owned()) {
                    break;
                }
                let Some(parent) = mapping
                    .get(node_id)
                    .and_then(|node| node.get("parent"))
                    .and_then(Value::as_str)
                else {
                    break;
                };
                if !mapping.contains_key(parent) {
                    break;
                }
                node_id = parent;
            }
        }
        let mut nodes = mapping
            .iter()
            .filter_map(|(node_key, node)| {
                let message = node.get("message")?.as_object()?;
                let author = message.get("author").and_then(Value::as_object);
                let role = author
                    .and_then(|author| author.get("role"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let content_value = message
                    .get("content")
                    .cloned()
                    .unwrap_or(Value::Null);
                let content = flatten_text(&content_value);
                let message_id = message
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or(node_key)
                    .to_string();
                let timestamp = message
                    .get("create_time")
                    .and_then(timestamp_value);
                let mut metadata = serde_json::json!({
                    "source_untrusted": true,
                    "nodeId": node_key,
                        "currentBranchKnown": current_branch_known,
                        "currentBranchMember": current_branch_known && current_branch.contains(node_key),
                    "parentId": node.get("parent"),
                    "children": node.get("children"),
                    "contentType": content_value.get("content_type"),
                    "recipient": message.get("recipient"),
                    "channel": message.get("metadata").and_then(|m| m.get("channel")),
                });
                if let Some(metadata_object) = metadata.as_object_mut()
                    && let Some(name) = author.and_then(|a| a.get("name")).cloned()
                {
                    metadata_object.insert("authorName".into(), name);
                }
                Some((
                    timestamp.clone().unwrap_or_default(),
                    message_id.clone(),
                    ImportedMessage {
                        external_id: Some(message_id),
                        sequence: 0,
                        role: role.to_string(),
                        author: author
                            .and_then(|author| author.get("name"))
                            .and_then(Value::as_str)
                            .map(str::to_string),
                        timestamp,
                        content,
                        metadata,
                        provenance: serde_json::json!({
                            "sourceId": object.get("id"),
                            "pointer": format!("/mapping/{}/message", pointer_escape(node_key)),
                            "nodeId": node_key,
                        }),
                    },
                ))
            })
            .collect::<Vec<_>>();
        nodes.sort_by(|left, right| {
            let left_depth = mapping_depth(
                mapping,
                left.2
                    .metadata
                    .get("nodeId")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            );
            let right_depth = mapping_depth(
                mapping,
                right
                    .2
                    .metadata
                    .get("nodeId")
                    .and_then(Value::as_str)
                    .unwrap_or_default(),
            );
            left_depth
                .cmp(&right_depth)
                .then_with(|| left.0.cmp(&right.0))
                .then_with(|| left.1.cmp(&right.1))
        });
        let messages = nodes
            .into_iter()
            .enumerate()
            .map(|(sequence, (_, _, mut message))| {
                message.sequence = sequence as u64;
                message
            })
            .collect::<Vec<_>>();

        let external_id = object
            .get("id")
            .and_then(Value::as_str)
            .map(str::to_string)
            .unwrap_or_else(|| format!("conversation-{index}"));
        conversations.push(ImportedConversation {
            external_id,
            title: object
                .get("title")
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| format!("Imported conversation {}", index + 1)),
            created_at: object.get("create_time").and_then(timestamp_value),
            updated_at: object.get("update_time").and_then(timestamp_value),
            metadata: serde_json::json!({
                "source_untrusted": true,
                "currentNode": object.get("current_node"),
                "conversationTemplateId": object.get("conversation_template_id"),
                "mappingNodeCount": mapping.len(),
            }),
            messages,
            events: Vec::new(),
        });
    }
    Ok(conversations)
}

fn mapping_depth(mapping: &Map<String, Value>, node_id: &str) -> usize {
    let mut current = node_id;
    let mut visited = HashSet::new();
    let mut depth = 0usize;
    for _ in 0..mapping.len() {
        if !visited.insert(current.to_owned()) {
            break;
        }
        let Some(parent) = mapping
            .get(current)
            .and_then(|node| node.get("parent"))
            .and_then(Value::as_str)
        else {
            break;
        };
        if !mapping.contains_key(parent) {
            break;
        }
        depth += 1;
        current = parent;
    }
    depth
}

fn flatten_text(value: &Value) -> String {
    let mut parts = Vec::new();
    collect_text(value, &mut parts);
    parts
        .into_iter()
        .filter(|part| !part.trim().is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

fn collect_text(value: &Value, output: &mut Vec<String>) {
    match value {
        Value::String(text) => output.push(text.clone()),
        Value::Array(values) => values.iter().for_each(|value| collect_text(value, output)),
        Value::Object(object) => {
            for key in ["text", "value", "parts", "content"] {
                if let Some(value) = object.get(key) {
                    collect_text(value, output);
                }
            }
        }
        _ => {}
    }
}

fn timestamp_value(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if !text.is_empty() => Some(text.clone()),
        Value::Number(number) => number.as_f64().and_then(|seconds| {
            let seconds = if seconds > 100_000_000_000.0 {
                seconds / 1000.0
            } else {
                seconds
            };
            let whole = seconds.floor() as i64;
            let nanos = ((seconds - whole as f64) * 1_000_000_000.0).max(0.0) as u32;
            chrono::DateTime::from_timestamp(whole, nanos).map(|timestamp| timestamp.to_rfc3339())
        }),
        _ => None,
    }
}

fn pointer_escape(value: &str) -> String {
    value.replace('~', "~0").replace('/', "~1")
}

#[allow(dead_code)]
fn _message_author_metadata(map: &Map<String, Value>) -> Value {
    Value::Object(map.clone())
}
