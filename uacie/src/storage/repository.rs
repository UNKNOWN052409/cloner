use std::{
    fs,
    path::{Path, PathBuf},
};

use chrono::Utc;
use rusqlite::{OptionalExtension, params};
use serde_json::Value;
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::{
    Result, UacieError,
    domain::{
        ConversationRecord, ImportBatch, ImportReport, MessageRecord, SearchHit, SourceRecord,
        validate_batch,
    },
    error::io_error,
};

use super::db::Database;

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct CheckpointRecord {
    pub id: String,
    pub conversation_id: String,
    pub message_id: Option<String>,
    pub label: String,
    pub created_at: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct ChatSessionRecord {
    pub id: String,
    pub title: String,
    pub provider: String,
    pub model: String,
    pub depth: String,
    pub context_conversation_id: Option<String>,
    pub context_through_sequence: Option<u64>,
    pub include_imported_context: bool,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
pub struct ChatMessageRecord {
    pub id: String,
    pub session_id: String,
    pub sequence: u64,
    pub role: String,
    pub content: String,
    pub metadata: Value,
    pub created_at: String,
}

pub struct NewChatSession<'a> {
    pub title: &'a str,
    pub provider: &'a str,
    pub model: &'a str,
    pub depth: &'a str,
    pub context_conversation_id: Option<&'a str>,
    pub context_through_sequence: Option<u64>,
    pub include_imported_context: bool,
}

pub struct Store {
    db: Database,
}

impl Store {
    pub fn open(data_dir: &Path) -> Result<Self> {
        Ok(Self {
            db: Database::open(data_dir)?,
        })
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self> {
        Ok(Self {
            db: Database::in_memory()?,
        })
    }

    pub fn data_dir(&self) -> &Path {
        &self.db.data_dir
    }

    pub fn database_path(&self) -> &Path {
        &self.db.path
    }

    pub fn integrity_check(&self) -> Result<String> {
        Ok(self
            .db
            .connection
            .query_row("PRAGMA integrity_check", [], |row| row.get(0))?)
    }

    pub fn import_batch(
        &mut self,
        batch: ImportBatch,
        project_name: Option<&str>,
    ) -> Result<ImportReport> {
        validate_batch(&batch)?;
        verify_source_digest(&batch.source, &batch.source_bytes)?;

        if let Some(existing_id) = self
            .db
            .connection
            .query_row(
                "SELECT id FROM sources WHERE sha256 = ?1",
                [&batch.source.sha256],
                |row| row.get::<_, String>(0),
            )
            .optional()?
        {
            return Ok(ImportReport {
                source_id: existing_id,
                imported: false,
                duplicate: true,
                conversations: batch.conversations.len(),
                messages: batch.message_count(),
            });
        }

        let source_path = persist_source(
            &self.db.data_dir.join("sources"),
            &batch.source.sha256,
            &batch.source_bytes,
        )?;
        let tx = self.db.connection.transaction()?;
        let project_id = if let Some(name) = project_name.map(str::trim).filter(|n| !n.is_empty()) {
            let id = stable_id("project", name);
            tx.execute(
                "INSERT OR IGNORE INTO projects(id, name, created_at) VALUES(?1, ?2, ?3)",
                params![id, name, Utc::now().to_rfc3339()],
            )?;
            Some(id)
        } else {
            None
        };

        let source = &batch.source;
        let mut source_metadata = source.metadata.clone();
        if !source_metadata.is_object() {
            source_metadata = serde_json::json!({ "sourceMetadata": source_metadata });
        }
        if let Some(object) = source_metadata.as_object_mut() {
            object.insert(
                "storedObject".into(),
                Value::String(
                    source_path
                        .strip_prefix(&self.db.data_dir)
                        .unwrap_or(&source_path)
                        .to_string_lossy()
                        .replace('\\', "/"),
                ),
            );
        }
        tx.execute(
            "INSERT INTO sources(id, kind, locator, sha256, imported_at, metadata_json)
             VALUES(?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                source.id,
                source.kind,
                source.locator,
                source.sha256,
                source.imported_at,
                serde_json::to_string(&source_metadata)?
            ],
        )?;

        let mut message_total = 0usize;
        for imported in &batch.conversations {
            let conversation_id = stable_id(
                "conversation",
                &format!("{}\0{}", source.id, imported.external_id),
            );
            tx.execute(
                "INSERT INTO conversations(
                    id, source_id, project_id, external_id, title, created_at, updated_at, metadata_json
                 ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    conversation_id,
                    source.id,
                    project_id,
                    imported.external_id,
                    imported.title,
                    imported.created_at,
                    imported.updated_at,
                    serde_json::to_string(&imported.metadata)?
                ],
            )?;

            for message in &imported.messages {
                let external_key = message
                    .external_id
                    .clone()
                    .unwrap_or_else(|| format!("sequence:{}", message.sequence));
                let message_id = stable_id(
                    "message",
                    &format!(
                        "{}\0{}\0{}",
                        conversation_id, external_key, message.sequence
                    ),
                );
                tx.execute(
                    "INSERT INTO messages(
                        id, conversation_id, sequence, role, author, timestamp, content,
                        metadata_json, provenance_json
                     ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
                    params![
                        message_id,
                        conversation_id,
                        message.sequence as i64,
                        message.role,
                        message.author,
                        message.timestamp,
                        message.content,
                        serde_json::to_string(&message.metadata)?,
                        serde_json::to_string(&message.provenance)?
                    ],
                )?;
                tx.execute(
                    "INSERT INTO message_fts(message_id, conversation_id, project_id, content)
                     VALUES(?1, ?2, ?3, ?4)",
                    params![message_id, conversation_id, project_id, message.content],
                )?;
                message_total += 1;
            }

            for event in &imported.events {
                let external_key = event
                    .external_id
                    .clone()
                    .unwrap_or_else(|| format!("sequence:{}", event.sequence));
                let event_id = stable_id(
                    "event",
                    &format!("{}\0{}\0{}", conversation_id, external_key, event.sequence),
                );
                tx.execute(
                    "INSERT INTO conversation_events(
                        id, conversation_id, sequence, kind, timestamp, payload_json, provenance_json
                     ) VALUES(?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                    params![
                        event_id,
                        conversation_id,
                        event.sequence as i64,
                        event.kind,
                        event.timestamp,
                        serde_json::to_string(&event.payload)?,
                        serde_json::to_string(&event.provenance)?
                    ],
                )?;
            }
        }
        tx.commit()?;

        Ok(ImportReport {
            source_id: source.id.clone(),
            imported: true,
            duplicate: false,
            conversations: batch.conversations.len(),
            messages: message_total,
        })
    }

    pub fn list_conversations(
        &self,
        project_name: Option<&str>,
    ) -> Result<Vec<ConversationRecord>> {
        let mut statement = self.db.connection.prepare(
            "SELECT c.id, c.source_id, c.project_id, c.external_id, c.title,
                    c.created_at, c.updated_at, c.metadata_json
             FROM conversations c
             LEFT JOIN projects p ON p.id = c.project_id
             WHERE (?1 IS NULL OR p.name = ?1)
             ORDER BY COALESCE(c.updated_at, c.created_at, '') DESC, c.id",
        )?;
        let rows = statement.query_map([project_name], |row| {
            let metadata: String = row.get(7)?;
            Ok(ConversationRecord {
                id: row.get(0)?,
                source_id: row.get(1)?,
                project_id: row.get(2)?,
                external_id: row.get(3)?,
                title: row.get(4)?,
                created_at: row.get(5)?,
                updated_at: row.get(6)?,
                metadata: serde_json::from_str(&metadata).unwrap_or(Value::Null),
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(UacieError::from)
    }

    pub fn conversation(&self, id: &str) -> Result<(ConversationRecord, Vec<MessageRecord>)> {
        let conversation = self
            .db
            .connection
            .query_row(
                "SELECT id, source_id, project_id, external_id, title, created_at, updated_at, metadata_json
                 FROM conversations WHERE id = ?1",
                [id],
                map_conversation,
            )
            .optional()?
            .ok_or_else(|| UacieError::NotFound(format!("conversation {id}")))?;
        let mut statement = self.db.connection.prepare(
            "SELECT id, conversation_id, sequence, role, author, timestamp, content, metadata_json, provenance_json
             FROM messages WHERE conversation_id = ?1 ORDER BY sequence, id",
        )?;
        let rows = statement.query_map([id], map_message)?;
        let messages = rows.collect::<std::result::Result<Vec<_>, _>>()?;
        Ok((conversation, messages))
    }

    pub fn search(
        &self,
        query: &str,
        limit: usize,
        project_name: Option<&str>,
    ) -> Result<Vec<SearchHit>> {
        let query = query.trim();
        if query.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let expression = fts_expression(query);
        if expression.is_empty() {
            return Ok(Vec::new());
        }
        let mut statement = self.db.connection.prepare(
            "SELECT m.message_id, m.conversation_id, c.title, msg.role, msg.timestamp,
                    snippet(message_fts, 3, '', '', ' … ', 18), bm25(message_fts), msg.sequence
             FROM message_fts m
             JOIN messages msg ON msg.id = m.message_id
             JOIN conversations c ON c.id = m.conversation_id
             LEFT JOIN projects p ON p.id = c.project_id
             WHERE message_fts MATCH ?1 AND (?2 IS NULL OR p.name = ?2)
             ORDER BY bm25(message_fts), COALESCE(msg.timestamp, '') DESC
             LIMIT ?3",
        )?;
        let rows = statement.query_map(
            params![expression, project_name, limit.min(100) as i64],
            |row| {
                Ok(SearchHit {
                    message_id: row.get(0)?,
                    conversation_id: row.get(1)?,
                    title: row.get(2)?,
                    role: row.get(3)?,
                    timestamp: row.get(4)?,
                    snippet: row.get(5)?,
                    score: row.get(6)?,
                    sequence: row.get::<_, i64>(7)?.max(0) as u64,
                })
            },
        )?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(UacieError::from)
    }

    pub fn search_conversation(
        &self,
        query: &str,
        limit: usize,
        conversation_id: &str,
    ) -> Result<Vec<SearchHit>> {
        let expression = fts_expression(query.trim());
        if expression.is_empty() || limit == 0 {
            return Ok(Vec::new());
        }
        let mut statement = self.db.connection.prepare(
            "SELECT m.message_id, m.conversation_id, c.title, msg.role, msg.timestamp,
                    snippet(message_fts, 3, '', '', ' … ', 18), bm25(message_fts), msg.sequence
             FROM message_fts m
             JOIN messages msg ON msg.id = m.message_id
             JOIN conversations c ON c.id = m.conversation_id
             WHERE message_fts MATCH ?1 AND m.conversation_id = ?2
             ORDER BY bm25(message_fts), COALESCE(msg.timestamp, '') DESC
             LIMIT ?3",
        )?;
        let rows = statement.query_map(
            params![expression, conversation_id, limit.min(100) as i64],
            |row| {
                Ok(SearchHit {
                    message_id: row.get(0)?,
                    conversation_id: row.get(1)?,
                    title: row.get(2)?,
                    role: row.get(3)?,
                    timestamp: row.get(4)?,
                    snippet: row.get(5)?,
                    score: row.get(6)?,
                    sequence: row.get::<_, i64>(7)?.max(0) as u64,
                })
            },
        )?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(UacieError::from)
    }

    pub fn create_chat_session(&self, input: NewChatSession<'_>) -> Result<ChatSessionRecord> {
        if input.title.trim().is_empty() {
            return Err(UacieError::InvalidInput(
                "chat title must not be empty".into(),
            ));
        }
        if let Some(conversation_id) = input.context_conversation_id
            && self
                .db
                .connection
                .query_row(
                    "SELECT 1 FROM conversations WHERE id=?1",
                    [conversation_id],
                    |_| Ok(()),
                )
                .optional()?
                .is_none()
        {
            return Err(UacieError::NotFound(format!(
                "conversation {conversation_id}"
            )));
        }
        let now = Utc::now().to_rfc3339();
        let session = ChatSessionRecord {
            id: Uuid::new_v4().to_string(),
            title: input.title.trim().chars().take(120).collect(),
            provider: input.provider.to_owned(),
            model: input.model.to_owned(),
            depth: input.depth.to_owned(),
            context_conversation_id: input.context_conversation_id.map(str::to_owned),
            context_through_sequence: input.context_through_sequence,
            include_imported_context: input.include_imported_context,
            created_at: now.clone(),
            updated_at: now,
        };
        self.db.connection.execute(
            "INSERT INTO chat_sessions(id,title,provider,model,depth,context_conversation_id,
                context_through_sequence,include_imported_context,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10)",
            params![
                session.id,
                session.title,
                session.provider,
                session.model,
                session.depth,
                session.context_conversation_id,
                session.context_through_sequence,
                session.include_imported_context,
                session.created_at,
                session.updated_at
            ],
        )?;
        Ok(session)
    }

    pub fn chat_session(&self, id: &str) -> Result<ChatSessionRecord> {
        self.db
            .connection
            .query_row(
                "SELECT id,title,provider,model,depth,context_conversation_id,
                context_through_sequence,include_imported_context,created_at,updated_at
             FROM chat_sessions WHERE id=?1",
                [id],
                |row| {
                    Ok(ChatSessionRecord {
                        id: row.get(0)?,
                        title: row.get(1)?,
                        provider: row.get(2)?,
                        model: row.get(3)?,
                        depth: row.get(4)?,
                        context_conversation_id: row.get(5)?,
                        context_through_sequence: row.get(6)?,
                        include_imported_context: row.get::<_, i64>(7)? != 0,
                        created_at: row.get(8)?,
                        updated_at: row.get(9)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| UacieError::NotFound(format!("chat session {id}")))
    }

    pub fn list_chat_sessions(&self) -> Result<Vec<ChatSessionRecord>> {
        let mut statement = self.db.connection.prepare(
            "SELECT id,title,provider,model,depth,context_conversation_id,
                context_through_sequence,include_imported_context,created_at,updated_at
             FROM chat_sessions ORDER BY updated_at DESC",
        )?;
        let rows = statement.query_map([], |row| {
            Ok(ChatSessionRecord {
                id: row.get(0)?,
                title: row.get(1)?,
                provider: row.get(2)?,
                model: row.get(3)?,
                depth: row.get(4)?,
                context_conversation_id: row.get(5)?,
                context_through_sequence: row.get(6)?,
                include_imported_context: row.get::<_, i64>(7)? != 0,
                created_at: row.get(8)?,
                updated_at: row.get(9)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(UacieError::from)
    }

    pub fn chat_messages(&self, session_id: &str) -> Result<Vec<ChatMessageRecord>> {
        let mut statement = self.db.connection.prepare(
            "SELECT id,session_id,sequence,role,content,metadata_json,created_at
             FROM chat_messages WHERE session_id=?1 ORDER BY sequence",
        )?;
        let rows = statement.query_map([session_id], |row| {
            let metadata: String = row.get(5)?;
            Ok(ChatMessageRecord {
                id: row.get(0)?,
                session_id: row.get(1)?,
                sequence: row.get(2)?,
                role: row.get(3)?,
                content: row.get(4)?,
                metadata: serde_json::from_str(&metadata).unwrap_or(Value::Null),
                created_at: row.get(6)?,
            })
        })?;
        rows.collect::<std::result::Result<Vec<_>, _>>()
            .map_err(UacieError::from)
    }

    pub fn append_chat_message(
        &self,
        session_id: &str,
        role: &str,
        content: &str,
        metadata: &Value,
    ) -> Result<ChatMessageRecord> {
        let sequence: u64 = self.db.connection.query_row(
            "SELECT COALESCE(MAX(sequence)+1,0) FROM chat_messages WHERE session_id=?1",
            [session_id],
            |row| row.get(0),
        )?;
        let message = ChatMessageRecord {
            id: Uuid::new_v4().to_string(),
            session_id: session_id.to_owned(),
            sequence,
            role: role.to_owned(),
            content: content.to_owned(),
            metadata: metadata.clone(),
            created_at: Utc::now().to_rfc3339(),
        };
        self.db.connection.execute(
            "INSERT INTO chat_messages(id,session_id,sequence,role,content,metadata_json,created_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![
                message.id, message.session_id, message.sequence, message.role, message.content,
                serde_json::to_string(&message.metadata)?, message.created_at
            ],
        )?;
        self.db.connection.execute(
            "UPDATE chat_sessions SET updated_at=?2 WHERE id=?1",
            params![session_id, message.created_at],
        )?;
        Ok(message)
    }

    pub fn source_path(&self, source_id: &str) -> Result<PathBuf> {
        let sha256: String = self
            .db
            .connection
            .query_row(
                "SELECT sha256 FROM sources WHERE id=?1",
                [source_id],
                |row| row.get(0),
            )
            .optional()?
            .ok_or_else(|| UacieError::NotFound(format!("source {source_id}")))?;
        let path = self
            .db
            .data_dir
            .join("sources")
            .join(format!("{sha256}.blob"));
        let bytes = fs::read(&path).map_err(|e| io_error(&path, e))?;
        if hex::encode(Sha256::digest(&bytes)) != sha256 {
            return Err(UacieError::Integrity(format!(
                "stored source {source_id} failed SHA-256 verification"
            )));
        }
        Ok(path)
    }

    pub fn create_checkpoint(
        &mut self,
        conversation_id: &str,
        message_id: Option<&str>,
        label: &str,
    ) -> Result<CheckpointRecord> {
        if label.trim().is_empty() {
            return Err(UacieError::InvalidInput(
                "checkpoint label must not be empty".into(),
            ));
        }
        let exists = self
            .db
            .connection
            .query_row(
                "SELECT 1 FROM conversations WHERE id = ?1",
                [conversation_id],
                |_| Ok(()),
            )
            .optional()?
            .is_some();
        if !exists {
            return Err(UacieError::NotFound(format!(
                "conversation {conversation_id}"
            )));
        }
        if let Some(message_id) = message_id {
            let belongs = self
                .db
                .connection
                .query_row(
                    "SELECT 1 FROM messages WHERE id = ?1 AND conversation_id = ?2",
                    params![message_id, conversation_id],
                    |_| Ok(()),
                )
                .optional()?
                .is_some();
            if !belongs {
                return Err(UacieError::InvalidInput(
                    "checkpoint message does not belong to this conversation".into(),
                ));
            }
        }
        let checkpoint = CheckpointRecord {
            id: Uuid::new_v4().to_string(),
            conversation_id: conversation_id.to_string(),
            message_id: message_id.map(str::to_string),
            label: label.trim().to_string(),
            created_at: Utc::now().to_rfc3339(),
        };
        self.db.connection.execute(
            "INSERT INTO checkpoints(id, conversation_id, message_id, label, created_at)
             VALUES(?1, ?2, ?3, ?4, ?5)",
            params![
                checkpoint.id,
                checkpoint.conversation_id,
                checkpoint.message_id,
                checkpoint.label,
                checkpoint.created_at
            ],
        )?;
        Ok(checkpoint)
    }

    pub fn checkpoint(&self, id: &str) -> Result<CheckpointRecord> {
        self.db
            .connection
            .query_row(
                "SELECT id, conversation_id, message_id, label, created_at
                 FROM checkpoints WHERE id = ?1",
                [id],
                |row| {
                    Ok(CheckpointRecord {
                        id: row.get(0)?,
                        conversation_id: row.get(1)?,
                        message_id: row.get(2)?,
                        label: row.get(3)?,
                        created_at: row.get(4)?,
                    })
                },
            )
            .optional()?
            .ok_or_else(|| UacieError::NotFound(format!("checkpoint {id}")))
    }
}

fn map_conversation(row: &rusqlite::Row<'_>) -> rusqlite::Result<ConversationRecord> {
    let metadata: String = row.get(7)?;
    Ok(ConversationRecord {
        id: row.get(0)?,
        source_id: row.get(1)?,
        project_id: row.get(2)?,
        external_id: row.get(3)?,
        title: row.get(4)?,
        created_at: row.get(5)?,
        updated_at: row.get(6)?,
        metadata: serde_json::from_str(&metadata).unwrap_or(Value::Null),
    })
}

fn map_message(row: &rusqlite::Row<'_>) -> rusqlite::Result<MessageRecord> {
    Ok(MessageRecord {
        id: row.get(0)?,
        conversation_id: row.get(1)?,
        sequence: row.get::<_, i64>(2)?.max(0) as u64,
        role: row.get(3)?,
        author: row.get(4)?,
        timestamp: row.get(5)?,
        content: row.get(6)?,
        metadata_json: row.get(7)?,
        provenance_json: row.get(8)?,
    })
}

fn verify_source_digest(source: &SourceRecord, bytes: &[u8]) -> Result<()> {
    let actual = hex::encode(Sha256::digest(bytes));
    if actual != source.sha256.to_ascii_lowercase() {
        return Err(UacieError::Integrity(format!(
            "source digest mismatch: expected {}, got {actual}",
            source.sha256
        )));
    }
    Ok(())
}

fn persist_source(root: &Path, sha256: &str, bytes: &[u8]) -> Result<PathBuf> {
    fs::create_dir_all(root).map_err(|e| io_error(root, e))?;
    let destination = root.join(format!("{sha256}.blob"));
    if destination.exists() {
        let existing = fs::read(&destination).map_err(|e| io_error(&destination, e))?;
        if hex::encode(Sha256::digest(&existing)) != sha256 {
            return Err(UacieError::Integrity(
                "existing content-addressed source has the wrong digest".into(),
            ));
        }
        return Ok(destination);
    }
    let temp = root.join(format!(".{sha256}.{}.tmp", std::process::id()));
    fs::write(&temp, bytes).map_err(|e| io_error(&temp, e))?;
    if hex::encode(Sha256::digest(
        &fs::read(&temp).map_err(|e| io_error(&temp, e))?,
    )) != sha256
    {
        let _ = fs::remove_file(&temp);
        return Err(UacieError::Integrity(
            "content-addressed source write failed digest verification".into(),
        ));
    }
    match fs::rename(&temp, &destination) {
        Ok(()) => Ok(destination),
        Err(error) if destination.exists() => {
            let _ = fs::remove_file(&temp);
            let existing = fs::read(&destination).map_err(|e| io_error(&destination, e))?;
            if hex::encode(Sha256::digest(&existing)) == sha256 {
                Ok(destination)
            } else {
                Err(io_error(destination, error))
            }
        }
        Err(error) => {
            let _ = fs::remove_file(&temp);
            Err(io_error(destination, error))
        }
    }
}

fn stable_id(kind: &str, value: &str) -> String {
    Uuid::new_v5(
        &Uuid::NAMESPACE_URL,
        format!("uacie:{kind}:{value}").as_bytes(),
    )
    .to_string()
}

fn fts_expression(query: &str) -> String {
    query
        .split_whitespace()
        .filter(|word| word.chars().any(char::is_alphanumeric))
        .map(|word| format!("\"{}\"", word.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .join(" ")
}
