use std::{
    collections::HashMap,
    io::{Cursor, Read},
    path::{Component, Path},
};

use serde_json::Value;
use sha2::{Digest, Sha256};
use zip::ZipArchive;

use crate::{
    Result, UacieError,
    domain::{ImportedConversation, ImportedEvent, ImportedMessage},
};

const CLONER_CONTEXT_KIND: &str = "cloner-context-export";
const CLONER_CONTEXT_VERSION: &str = "1.0.0";

pub(super) fn parse_archive(
    bytes: &[u8],
    max_bytes: u64,
) -> Result<(String, Vec<ImportedConversation>)> {
    let mut archive = ZipArchive::new(Cursor::new(bytes))
        .map_err(|error| UacieError::InvalidInput(format!("invalid ZIP archive: {error}")))?;
    let mut entries = HashMap::<String, usize>::new();
    let mut expanded = 0_u64;
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|error| UacieError::InvalidInput(format!("invalid ZIP entry: {error}")))?;
        let name = entry.name().to_owned();
        if !safe_package_path(&name) {
            return Err(UacieError::InvalidInput(
                "ZIP contains an unsafe entry path".into(),
            ));
        }
        expanded = expanded.saturating_add(entry.size());
        if expanded > max_bytes {
            return Err(UacieError::InvalidInput(
                "expanded ZIP content exceeds the configured limit".into(),
            ));
        }
        if !entry.is_dir() && entries.insert(name.clone(), index).is_some() {
            return Err(UacieError::InvalidInput(format!(
                "ZIP contains a duplicate entry: {name}"
            )));
        }
    }

    if let Some(context_index) = entries.get("context.json").copied() {
        return parse_cloner_export(&mut archive, &entries, context_index, max_bytes);
    }

    super::parse_archive(bytes, max_bytes)
}

fn parse_cloner_export(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    entries: &HashMap<String, usize>,
    context_index: usize,
    max_bytes: u64,
) -> Result<(String, Vec<ImportedConversation>)> {
    if entries.keys().any(|path| sensitive_export_path(path)) {
        return Err(UacieError::InvalidInput(
            "Cloner recovery package contains a credential- or session-shaped entry".into(),
        ));
    }
    let context_bytes = read_entry(archive, context_index, max_bytes)?;
    let mut context: Value = serde_json::from_slice(&context_bytes)
        .map_err(|_| UacieError::InvalidInput("Cloner context.json is not valid JSON".into()))?;
    validate_context(&context)?;
    validate_integrity(&context)?;
    let verified_pointers = validate_evidence(archive, entries, &context, max_bytes)?;
    sanitize_original_url(&mut context);

    let task = context
        .get("task")
        .and_then(Value::as_object)
        .ok_or_else(|| {
            UacieError::InvalidInput("Cloner context task metadata is missing".into())
        })?;
    let job_id = task
        .get("jobId")
        .and_then(Value::as_str)
        .unwrap_or("unknown");
    let serialized_context = serde_json::to_string_pretty(&context)?;
    let conversation = ImportedConversation {
        external_id: format!("cloner-recovery:{job_id}"),
        title: format!("Cloner recovery export · {job_id}"),
        created_at: context
            .get("exportedAt")
            .and_then(Value::as_str)
            .map(str::to_owned),
        updated_at: context
            .get("exportedAt")
            .and_then(Value::as_str)
            .map(str::to_owned),
        metadata: serde_json::json!({
            "source_untrusted": true,
            "adapter": "cloner-context-export",
            "formatVersion": CLONER_CONTEXT_VERSION,
            "taskId": job_id,
            "validatedEvidencePointers": verified_pointers.len(),
            "evidencePointerCount": context.pointer("/evidence/pointers").and_then(Value::as_array).map_or(0, Vec::len),
        }),
        messages: vec![ImportedMessage {
            external_id: Some("cloner-context.json".into()),
            sequence: 0,
            role: "user".into(),
            author: Some("Cloner export".into()),
            timestamp: context
                .get("exportedAt")
                .and_then(Value::as_str)
                .map(str::to_owned),
            content: serialized_context,
            metadata: serde_json::json!({
                "source_untrusted": true,
                "contextIntegrityValidated": true,
                "evidencePointersValidated": verified_pointers.len(),
            }),
            provenance: serde_json::json!({
                "pointer": "/context.json",
                "sha256": hex::encode(Sha256::digest(&context_bytes)),
            }),
        }],
        events: verified_pointers
            .iter()
            .enumerate()
            .map(|(sequence, pointer)| ImportedEvent {
                external_id: Some(pointer.path.clone()),
                sequence: sequence as u64,
                kind: "verified-export-evidence-pointer".into(),
                timestamp: None,
                payload: serde_json::json!({
                    "path": pointer.path,
                    "sha256": pointer.sha256,
                    "bytes": pointer.bytes,
                    "validated": true,
                }),
                provenance: serde_json::json!({
                    "pointer": format!("/evidence/pointers/{}", pointer.index),
                    "contextIntegrityValidated": true,
                }),
            })
            .collect(),
    };
    Ok(("cloner-recovery-export".into(), vec![conversation]))
}

#[derive(Clone)]
struct EvidencePointer {
    index: usize,
    path: String,
    sha256: String,
    bytes: u64,
}

fn validate_context(context: &Value) -> Result<()> {
    if context.get("kind").and_then(Value::as_str) != Some(CLONER_CONTEXT_KIND)
        || context.get("formatVersion").and_then(Value::as_str) != Some(CLONER_CONTEXT_VERSION)
        || context
            .get("exportedAt")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        || context
            .pointer("/task/jobId")
            .and_then(Value::as_str)
            .is_none_or(str::is_empty)
        || context
            .pointer("/evidence/algorithm")
            .and_then(Value::as_str)
            != Some("sha256")
        || context
            .pointer("/evidence/pointers")
            .and_then(Value::as_array)
            .is_none()
        || context
            .pointer("/partialState")
            .and_then(Value::as_object)
            .is_none()
        || context
            .pointer("/resumePlan/steps")
            .and_then(Value::as_array)
            .is_none()
    {
        return Err(UacieError::InvalidInput(
            "Cloner context.json does not match the supported 1.0.0 export contract".into(),
        ));
    }
    let environment = context
        .pointer("/config/env")
        .and_then(Value::as_object)
        .ok_or_else(|| UacieError::InvalidInput("Cloner config.env metadata is missing".into()))?;
    for entry in environment.values() {
        let Some(entry) = entry.as_object() else {
            return Err(UacieError::InvalidInput(
                "Cloner config.env entry is malformed".into(),
            ));
        };
        let configured = entry.get("set").and_then(Value::as_bool);
        let redacted = entry.get("value").and_then(Value::as_str) == Some("[REDACTED]");
        let unset = entry.get("value").is_some_and(Value::is_null);
        if !matches!(
            (configured, redacted, unset),
            (Some(true), true, false) | (Some(false), false, true)
        ) {
            return Err(UacieError::InvalidInput(
                "Cloner context contains a non-redacted configuration value".into(),
            ));
        }
    }
    Ok(())
}

fn validate_integrity(context: &Value) -> Result<()> {
    let claimed = context
        .pointer("/integrity/contextSha256")
        .and_then(Value::as_str)
        .filter(|value| {
            value.len() == 64
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        })
        .ok_or_else(|| {
            UacieError::Integrity("Cloner context integrity digest is missing".into())
        })?;
    let mut body = context.clone();
    body.as_object_mut()
        .ok_or_else(|| UacieError::InvalidInput("Cloner context is not an object".into()))?
        .remove("integrity");
    let canonical = canonical_json(&body)?;
    let actual = hex::encode(Sha256::digest(canonical.as_bytes()));
    if !actual.eq_ignore_ascii_case(claimed) {
        return Err(UacieError::Integrity(
            "Cloner context canonical SHA-256 does not match".into(),
        ));
    }
    Ok(())
}

fn validate_evidence(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    entries: &HashMap<String, usize>,
    context: &Value,
    max_bytes: u64,
) -> Result<Vec<EvidencePointer>> {
    let pointers = context
        .pointer("/evidence/pointers")
        .and_then(Value::as_array)
        .ok_or_else(|| UacieError::InvalidInput("Cloner evidence pointers are malformed".into()))?;
    let mut validated = Vec::with_capacity(pointers.len());
    for (index, pointer) in pointers.iter().enumerate() {
        let path = pointer
            .get("path")
            .and_then(Value::as_str)
            .filter(|path| {
                safe_package_path(path) && !path.contains("..") && !sensitive_export_path(path)
            })
            .ok_or_else(|| {
                UacieError::InvalidInput(format!(
                    "Cloner evidence pointer {index} has an unsafe path"
                ))
            })?;
        let sha256 = pointer
            .get("sha256")
            .and_then(Value::as_str)
            .filter(|value| {
                value.len() == 64
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
            })
            .ok_or_else(|| {
                UacieError::InvalidInput(format!(
                    "Cloner evidence pointer {index} has an invalid digest"
                ))
            })?;
        let bytes = pointer
            .get("bytes")
            .and_then(Value::as_u64)
            .filter(|value| *value <= max_bytes)
            .ok_or_else(|| {
                UacieError::InvalidInput(format!(
                    "Cloner evidence pointer {index} has an invalid size"
                ))
            })?;
        let entry_index = entries.get(path).copied().ok_or_else(|| {
            UacieError::Integrity(format!("Cloner evidence file is missing: {path}"))
        })?;
        let file_bytes = read_entry(archive, entry_index, max_bytes)?;
        if file_bytes.len() as u64 != bytes
            || !hex::encode(Sha256::digest(&file_bytes)).eq_ignore_ascii_case(sha256)
        {
            return Err(UacieError::Integrity(format!(
                "Cloner evidence file failed size or SHA-256 validation: {path}"
            )));
        }
        validated.push(EvidencePointer {
            index,
            path: path.to_owned(),
            sha256: sha256.to_owned(),
            bytes,
        });
    }
    Ok(validated)
}

fn read_entry(
    archive: &mut ZipArchive<Cursor<&[u8]>>,
    index: usize,
    max_bytes: u64,
) -> Result<Vec<u8>> {
    let entry = archive
        .by_index(index)
        .map_err(|_| UacieError::InvalidInput("invalid ZIP entry in Cloner package".into()))?;
    if entry.size() > max_bytes {
        return Err(UacieError::InvalidInput(
            "Cloner package entry exceeds the configured size limit".into(),
        ));
    }
    let mut output = Vec::with_capacity(entry.size() as usize);
    entry
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut output)
        .map_err(|_| UacieError::InvalidInput("cannot read Cloner ZIP entry".into()))?;
    if output.len() as u64 > max_bytes {
        return Err(UacieError::InvalidInput(
            "Cloner package entry exceeds the configured size limit".into(),
        ));
    }
    Ok(output)
}

fn safe_package_path(value: &str) -> bool {
    !value.is_empty()
        && !value.contains('\0')
        && !value.contains('\\')
        && !value.starts_with('/')
        && !value.contains("..")
        && !Path::new(value).is_absolute()
        && Path::new(value).components().all(|component| {
            !matches!(
                component,
                Component::ParentDir | Component::RootDir | Component::Prefix(_)
            )
        })
}

fn sensitive_export_path(value: &str) -> bool {
    let segments = value.split('/').collect::<Vec<_>>();
    if segments.first().is_some_and(|segment| {
        matches!(
            segment.to_ascii_lowercase().as_str(),
            "auth" | "auth-sessions" | "private" | "export-staging"
        )
    }) {
        return true;
    }
    segments.iter().any(|segment| {
        let name = segment.to_ascii_lowercase();
        let code_file = [
            ".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".css", ".html", ".htm", ".mhtml",
            ".svg", ".woff", ".woff2", ".ttf", ".eot", ".png", ".jpg", ".jpeg", ".gif", ".webp",
            ".avif", ".ico", ".map",
        ]
        .iter()
        .any(|extension| name.ends_with(extension));
        name == ".env"
            || name.starts_with(".env.")
            || name.contains("cookie")
            || (!code_file
                && [
                    "password",
                    "passwd",
                    "token",
                    "apikey",
                    "api-key",
                    "api_key",
                    "vault",
                    "storage",
                    "session",
                    "credential",
                    "secret",
                ]
                .iter()
                .any(|pattern| name.contains(pattern)))
    })
}

fn sanitize_original_url(context: &mut Value) {
    let Some(url) = context
        .pointer("/task/originalUrl")
        .and_then(Value::as_str)
        .map(str::to_owned)
    else {
        return;
    };
    if let Ok(mut parsed) = url::Url::parse(&url) {
        let _ = parsed.set_username("");
        let _ = parsed.set_password(None);
        parsed.set_query(None);
        parsed.set_fragment(None);
        if let Some(task) = context.pointer_mut("/task").and_then(Value::as_object_mut) {
            task.insert("originalUrl".into(), Value::String(parsed.to_string()));
        }
    }
}

fn canonical_json(value: &Value) -> Result<String> {
    match value {
        Value::Null => Ok("null".into()),
        Value::Bool(value) => Ok(value.to_string()),
        Value::Number(value) => Ok(value.to_string()),
        Value::String(value) => serde_json::to_string(value).map_err(Into::into),
        Value::Array(items) => {
            let values = items
                .iter()
                .map(canonical_json)
                .collect::<Result<Vec<_>>>()?;
            Ok(format!("[{}]", values.join(",")))
        }
        Value::Object(object) => {
            let mut keys = object.keys().collect::<Vec<_>>();
            keys.sort_by_key(|key| key.encode_utf16().collect::<Vec<_>>());
            let mut parts = Vec::with_capacity(keys.len());
            for key in keys {
                parts.push(format!(
                    "{}:{}",
                    serde_json::to_string(key)?,
                    canonical_json(&object[key])?
                ));
            }
            Ok(format!("{{{}}}", parts.join(",")))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use serde_json::json;
    use zip::{ZipWriter, write::SimpleFileOptions};

    use super::*;

    fn package(tamper: bool) -> Vec<u8> {
        let evidence = b"verified artifact".as_slice();
        let shipped_evidence = if tamper {
            b"changed".as_slice()
        } else {
            evidence
        };
        let mut context = json!({
            "formatVersion":"1.0.0",
            "kind":"cloner-context-export",
            "exportedAt":"2026-11-26T00:00:00.000Z",
            "task":{"jobId":"job-fixture","originalUrl":"https://example.test/path?token=secret"},
            "evidence":{
                "algorithm":"sha256",
                "pointers":[{
                    "path":"docs/INSPECTION.md",
                    "sha256":hex::encode(Sha256::digest(evidence)),
                    "bytes":evidence.len()
                }]
            },
            "config":{"env":{"OPENAI_API_KEY":{"set":true,"value":"[REDACTED]"}}},
            "partialState":{"exploration":{"completed":true}},
            "resumePlan":{"steps":[]}
        });
        let digest = hex::encode(Sha256::digest(canonical_json(&context).unwrap().as_bytes()));
        context["integrity"] = json!({
            "algorithm":"sha256-canonical-json",
            "contextSha256":digest
        });
        let context_bytes = serde_json::to_vec_pretty(&context).unwrap();
        let mut output = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut output);
            let options = SimpleFileOptions::default();
            zip.start_file("context.json", options).unwrap();
            zip.write_all(&context_bytes).unwrap();
            zip.start_file("docs/INSPECTION.md", options).unwrap();
            zip.write_all(shipped_evidence).unwrap();
            zip.finish().unwrap();
        }
        output.into_inner()
    }

    fn path_sensitive_package() -> Vec<u8> {
        let mut context = json!({
            "formatVersion":"1.0.0",
            "kind":"cloner-context-export",
            "exportedAt":"2026-11-26T00:00:00.000Z",
            "task":{"jobId":"job-sensitive-fixture","originalUrl":null},
            "evidence":{"algorithm":"sha256","pointers":[]},
            "config":{"env":{}},
            "partialState":{},
            "resumePlan":{"steps":[]}
        });
        let digest = hex::encode(Sha256::digest(canonical_json(&context).unwrap().as_bytes()));
        context["integrity"] = json!({"contextSha256":digest});
        let context_bytes = serde_json::to_vec(&context).unwrap();
        let mut output = Cursor::new(Vec::new());
        {
            let mut zip = ZipWriter::new(&mut output);
            let options = SimpleFileOptions::default();
            zip.start_file("context.json", options).unwrap();
            zip.write_all(&context_bytes).unwrap();
            zip.start_file("auth/cookies.json", options).unwrap();
            zip.write_all(b"{\"cookies\":[]}").unwrap();
            zip.finish().unwrap();
        }
        output.into_inner()
    }

    #[test]
    fn cloner_export_requires_valid_context_digest_and_every_evidence_hash() {
        let bytes = package(false);
        let (kind, conversations) = parse_archive(&bytes, 1024 * 1024).unwrap();
        assert_eq!(kind, "cloner-recovery-export");
        assert_eq!(conversations.len(), 1);
        assert_eq!(conversations[0].events.len(), 1);
        assert!(conversations[0].messages[0].content.contains("job-fixture"));
        assert!(
            !conversations[0].messages[0]
                .content
                .contains("?token=secret")
        );

        let tampered = package(true);
        assert!(parse_archive(&tampered, 1024 * 1024).is_err());
    }

    #[test]
    fn canonical_serializer_orders_object_keys() {
        let left = json!({"z":1,"a":{"b":true,"a":null}});
        let right = json!({"a":{"a":null,"b":true},"z":1});
        assert_eq!(
            canonical_json(&left).unwrap(),
            canonical_json(&right).unwrap()
        );
    }

    #[test]
    fn cloner_context_rejects_session_material_even_when_unreferenced() {
        assert!(parse_archive(&path_sensitive_package(), 1024 * 1024).is_err());
    }
}
