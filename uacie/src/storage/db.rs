use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};

use crate::{Result, error::io_error};

use super::schema;

pub struct Database {
    pub connection: Connection,
    pub path: PathBuf,
    pub data_dir: PathBuf,
}

impl Database {
    pub fn open(data_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(data_dir).map_err(|e| io_error(data_dir, e))?;
        let path = data_dir.join("uacie.sqlite3");
        let connection = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        connection.busy_timeout(std::time::Duration::from_secs(5))?;
        schema::initialize(&connection)?;
        Ok(Self {
            connection,
            path,
            data_dir: data_dir.to_path_buf(),
        })
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self> {
        let connection = Connection::open_in_memory()?;
        schema::initialize(&connection)?;
        Ok(Self {
            connection,
            path: PathBuf::from(":memory:"),
            data_dir: PathBuf::from("."),
        })
    }
}
