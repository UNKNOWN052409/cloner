use std::path::PathBuf;

#[derive(Debug, thiserror::Error)]
pub enum UacieError {
    #[error("I/O error at {path}: {source}")]
    Io {
        path: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("database error: {0}")]
    Database(#[from] rusqlite::Error),
    #[error("JSON error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("configuration error: {0}")]
    Config(String),
    #[error("invalid input: {0}")]
    InvalidInput(String),
    #[error("unsupported input: {0}")]
    Unsupported(String),
    #[error("record not found: {0}")]
    NotFound(String),
    #[error("integrity validation failed: {0}")]
    Integrity(String),
    #[error("provider error: {0}")]
    Provider(String),
}

pub type Result<T, E = UacieError> = std::result::Result<T, E>;

pub fn io_error(path: impl Into<PathBuf>, source: std::io::Error) -> UacieError {
    UacieError::Io {
        path: path.into(),
        source,
    }
}
