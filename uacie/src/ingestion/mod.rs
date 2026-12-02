mod archive;
mod chatgpt;
mod claude;
mod codex;
mod document;

use std::{
    fs,
    io::{Cursor, Read},
    path::{Component, Path, PathBuf},
};

use chrono::Utc;
use clap::ValueEnum;
use serde_json::Value;
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::{
    Result, UacieError,
    domain::{ImportBatch, SourceRecord, stable_source_id},
    error::io_error,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq, ValueEnum)]
pub enum ImportFormat {
    Auto,
    Chatgpt,
    Claude,
    CodexSession,
    CodexHistory,
    Markdown,
    Text,
    Json,
    Jsonl,
}

pub fn import_path(
    path: &Path,
    format_override: Option<ImportFormat>,
    max_bytes: u64,
) -> Result<ImportBatch> {
    let metadata = fs::metadata(path).map_err(|e| io_error(path, e))?;
    if !metadata.is_file() {
        return Err(UacieError::InvalidInput(format!(
            "import source must be a regular file: {}",
            path.display()
        )));
    }
    if metadata.len() > max_bytes {
        return Err(UacieError::InvalidInput(format!(
            "source is {} bytes; configured limit is {max_bytes}",
            metadata.len()
        )));
    }
    let bytes = fs::read(path).map_err(|e| io_error(path, e))?;
    parse_bytes(path, bytes, format_override, max_bytes)
}

pub fn parse_bytes(
    path: &Path,
    bytes: Vec<u8>,
    format_override: Option<ImportFormat>,
    max_bytes: u64,
) -> Result<ImportBatch> {
    if bytes.len() as u64 > max_bytes {
        return Err(UacieError::InvalidInput(format!(
            "source is {} bytes; configured limit is {max_bytes}",
            bytes.len()
        )));
    }
    let sha256 = hex::encode(Sha256::digest(&bytes));
    let source_id = stable_source_id(&sha256);
    let locator = path.to_string_lossy().to_string();
    let (kind, conversations) = if is_zip(&bytes) {
        if matches!(
            format_override,
            Some(ImportFormat::Markdown | ImportFormat::Text)
        ) {
            return Err(UacieError::InvalidInput(
                "text format override cannot be used with a ZIP archive".into(),
            ));
        }
        archive::parse_archive(&bytes, max_bytes)?
    } else {
        let format = format_override
            .filter(|format| *format != ImportFormat::Auto)
            .unwrap_or_else(|| detect_format(path, &bytes));
        parse_single(path, &bytes, format)?
    };
    if conversations.is_empty() {
        return Err(UacieError::Unsupported(
            "input contained no conversations or importable document content".into(),
        ));
    }
    Ok(ImportBatch {
        source: SourceRecord {
            id: source_id,
            kind,
            locator,
            sha256,
            imported_at: Utc::now().to_rfc3339(),
            metadata: serde_json::json!({"formatVersion": 1}),
        },
        source_bytes: bytes,
        conversations,
    })
}

fn is_zip(bytes: &[u8]) -> bool {
    bytes.starts_with(b"PK\x03\x04")
        || bytes.starts_with(b"PK\x05\x06")
        || bytes.starts_with(b"PK\x07\x08")
}

fn detect_format(path: &Path, bytes: &[u8]) -> ImportFormat {
    let extension = path
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    match extension.to_ascii_lowercase().as_str() {
        "md" | "markdown" => ImportFormat::Markdown,
        "txt" => ImportFormat::Text,
        "jsonl" | "ndjson" => ImportFormat::Jsonl,
        "json" => ImportFormat::Json,
        _ => {
            let content = String::from_utf8_lossy(bytes);
            let trimmed = content.trim_start();
            if trimmed.starts_with('{') || trimmed.starts_with('[') {
                ImportFormat::Json
            } else if trimmed.contains('\n')
                && trimmed
                    .lines()
                    .filter(|l| !l.trim().is_empty())
                    .all(|line| serde_json::from_str::<Value>(line).is_ok())
            {
                ImportFormat::Jsonl
            } else {
                ImportFormat::Text
            }
        }
    }
}

fn parse_single(
    path: &Path,
    bytes: &[u8],
    format: ImportFormat,
) -> Result<(String, Vec<crate::domain::ImportedConversation>)> {
    match format {
        ImportFormat::Auto => unreachable!("auto is resolved before parsing"),
        ImportFormat::Chatgpt => Ok(("chatgpt-export".into(), chatgpt::parse(bytes)?)),
        ImportFormat::Claude => Ok(("claude-export".into(), claude::parse(bytes)?)),
        ImportFormat::CodexSession => {
            Ok(("codex-session-jsonl".into(), codex::parse_session(bytes)?))
        }
        ImportFormat::CodexHistory => {
            Ok(("codex-history-jsonl".into(), codex::parse_history(bytes)?))
        }
        ImportFormat::Markdown | ImportFormat::Text => {
            let kind = if format == ImportFormat::Markdown {
                "markdown"
            } else {
                "text"
            };
            Ok((kind.into(), document::parse(path, bytes, kind)?))
        }
        ImportFormat::Json => {
            let value: Value = serde_json::from_slice(bytes)?;
            let detected = detect_json_kind(&value);
            match detected {
                Some("chatgpt") => Ok(("chatgpt-export".into(), chatgpt::parse_value(value)?)),
                Some("claude") => Ok(("claude-export".into(), claude::parse_value(value)?)),
                Some("codex") => Ok(("codex-session-json".into(), codex::parse_json(value)?)),
                _ => Err(UacieError::Unsupported(
                    "JSON shape is not a recognized ChatGPT, Claude, or Codex conversation export; use an explicit supported format or a text file".into(),
                )),
            }
        }
        ImportFormat::Jsonl => {
            if path
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.eq_ignore_ascii_case("history.jsonl"))
            {
                Ok(("codex-history-jsonl".into(), codex::parse_history(bytes)?))
            } else {
                Ok(("codex-session-jsonl".into(), codex::parse_session(bytes)?))
            }
        }
    }
}

fn detect_json_kind(value: &Value) -> Option<&'static str> {
    let root = value.as_object();
    let conversations = match value {
        Value::Array(items) => Some(items.as_slice()),
        Value::Object(map) => map
            .get("conversations")
            .and_then(Value::as_array)
            .or_else(|| map.get("chats").and_then(Value::as_array))
            .map(Vec::as_slice),
        _ => None,
    };
    if let Some(items) = conversations {
        if items.iter().any(|item| item.get("mapping").is_some()) {
            return Some("chatgpt");
        }
        if items.iter().any(|item| {
            item.get("chat_messages").is_some()
                || item.get("messages").is_some()
                || item.get("turns").is_some()
        }) {
            return Some("claude");
        }
    }
    if root.is_some_and(|map| map.contains_key("mapping") || map.contains_key("current_node")) {
        return Some("chatgpt");
    }
    if root.is_some_and(|map| {
        map.contains_key("chat_messages")
            || map.contains_key("turns")
            || map.contains_key("messages")
    }) {
        return Some("claude");
    }
    if root.is_some_and(|map| map.contains_key("session_id") || map.contains_key("rollout")) {
        return Some("codex");
    }
    None
}

fn safe_archive_entry(name: &str) -> bool {
    let path = PathBuf::from(name);
    if path.is_absolute() || name.starts_with(['/', '\\']) || name.contains('\0') {
        return false;
    }
    path.components().all(|component| {
        !matches!(
            component,
            Component::ParentDir | Component::RootDir | Component::Prefix(_)
        )
    })
}

fn parse_archive(
    bytes: &[u8],
    max_bytes: u64,
) -> Result<(String, Vec<crate::domain::ImportedConversation>)> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| UacieError::InvalidInput(format!("invalid ZIP archive: {e}")))?;
    let mut candidates = Vec::new();
    let mut expanded_total = 0u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|e| UacieError::InvalidInput(format!("invalid ZIP entry: {e}")))?;
        let name = entry.name().to_string();
        if !safe_archive_entry(&name) {
            return Err(UacieError::InvalidInput(format!(
                "unsafe ZIP entry path: {name}"
            )));
        }
        if entry.is_dir() {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if !(lower.ends_with(".json")
            || lower.ends_with(".jsonl")
            || lower.ends_with(".md")
            || lower.ends_with(".txt"))
        {
            continue;
        }
        expanded_total = expanded_total.saturating_add(entry.size());
        if expanded_total > max_bytes {
            return Err(UacieError::InvalidInput(format!(
                "expanded ZIP content exceeds the configured limit of {max_bytes} bytes"
            )));
        }
        if lower.contains("conversation")
            || lower.contains("chat")
            || lower.ends_with(".jsonl")
            || lower.ends_with(".md")
            || lower.ends_with(".txt")
        {
            candidates.push((index, name));
        }
    }
    if candidates.is_empty() {
        return Err(UacieError::Unsupported(
            "ZIP contains no conversation JSON/JSONL or text files".into(),
        ));
    }

    let mut conversations = Vec::new();
    let mut kinds = Vec::new();
    let mut remaining = max_bytes;
    for (index, name) in candidates {
        let entry = archive
            .by_index(index)
            .map_err(|e| UacieError::InvalidInput(format!("invalid ZIP entry: {e}")))?;
        let mut entry_bytes = Vec::with_capacity(entry.size().min(remaining) as usize);
        entry
            .take(remaining.saturating_add(1))
            .read_to_end(&mut entry_bytes)
            .map_err(|e| UacieError::InvalidInput(format!("cannot read ZIP entry {name}: {e}")))?;
        remaining = remaining.saturating_sub(entry_bytes.len() as u64);
        if entry_bytes.len() as u64 > max_bytes || remaining > max_bytes {
            return Err(UacieError::InvalidInput(
                "expanded ZIP content exceeds configured limit".into(),
            ));
        }
        let path = PathBuf::from(&name);
        let format = detect_format(&path, &entry_bytes);
        let result = match format {
            ImportFormat::Json => {
                let value: Value = serde_json::from_slice(&entry_bytes)?;
                match detect_json_kind(&value) {
                    Some("chatgpt") => Some(("chatgpt-export", chatgpt::parse_value(value)?)),
                    Some("claude") => Some(("claude-export", claude::parse_value(value)?)),
                    Some("codex") => Some(("codex-session-json", codex::parse_json(value)?)),
                    _ => None,
                }
            }
            ImportFormat::Jsonl => {
                Some(("codex-session-jsonl", codex::parse_session(&entry_bytes)?))
            }
            ImportFormat::Markdown => Some((
                "markdown",
                document::parse(&path, &entry_bytes, "markdown")?,
            )),
            ImportFormat::Text => Some(("text", document::parse(&path, &entry_bytes, "text")?)),
            _ => None,
        };
        if let Some((kind, mut parsed)) = result {
            kinds.push(kind);
            conversations.append(&mut parsed);
        }
    }
    if conversations.is_empty() {
        return Err(UacieError::Unsupported(
            "ZIP contains text files but no recognized conversation export".into(),
        ));
    }
    let kind = kinds
        .iter()
        .copied()
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>()
        .join("+");
    Ok((kind, conversations))
}

#[cfg(test)]
mod tests {
    use std::{fs, io::Write};

    use tempfile::tempdir;
    use zip::{ZipWriter, write::SimpleFileOptions};

    use super::*;

    #[test]
    fn unknown_json_is_rejected_instead_of_guessed() {
        let error = parse_bytes(
            Path::new("unknown.json"),
            br#"{"items":[1,2,3]}"#.to_vec(),
            None,
            1024,
        )
        .unwrap_err();
        assert!(matches!(error, UacieError::Unsupported(_)));
    }

    #[test]
    fn source_is_bounded_before_parsing() {
        let error = parse_bytes(Path::new("notes.md"), vec![b'a'; 20], None, 10).unwrap_err();
        assert!(matches!(error, UacieError::InvalidInput(_)));
    }

    #[test]
    fn filesystem_import_uses_path_only_as_source_locator() {
        let temp = tempdir().unwrap();
        let input = temp.path().join("note.md");
        fs::write(&input, "# Memory\n\nKeep source links.").unwrap();
        let batch = import_path(&input, None, 1024).unwrap();
        assert_eq!(batch.conversations.len(), 1);
        assert_eq!(
            batch.conversations[0].messages[0].content,
            "# Memory\n\nKeep source links."
        );
        assert_eq!(batch.source.kind, "markdown");
    }

    #[test]
    fn archive_entry_traversal_is_rejected() {
        let mut output = Cursor::new(Vec::new());
        {
            let mut writer = ZipWriter::new(&mut output);
            writer
                .start_file("../outside.json", SimpleFileOptions::default())
                .unwrap();
            writer.write_all(br#"[]"#).unwrap();
            writer.finish().unwrap();
        }
        let result = parse_archive(output.get_ref(), 1024);
        assert!(matches!(result, Err(UacieError::InvalidInput(_))));
    }
}
