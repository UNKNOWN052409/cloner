use std::{
    env,
    path::{Path, PathBuf},
};

use crate::{Result, UacieError};

#[derive(Clone, Debug)]
pub struct Config {
    pub data_dir: PathBuf,
}

impl Config {
    pub fn load(override_dir: Option<PathBuf>) -> Result<Self> {
        let data_dir = match override_dir {
            Some(path) => path,
            None => default_data_dir()?,
        };
        Ok(Self { data_dir })
    }
}

fn default_data_dir() -> Result<PathBuf> {
    if let Some(path) = env::var_os("UACIE_DATA_DIR") {
        return Ok(PathBuf::from(path));
    }

    let project_dirs = directories::ProjectDirs::from("org", "UACIE", "UACIE")
        .ok_or_else(|| UacieError::Config("cannot determine the user data directory".into()))?;
    Ok(project_dirs.data_dir().to_path_buf())
}

pub fn resolve_data_dir(override_dir: Option<&Path>) -> Result<PathBuf> {
    match override_dir {
        Some(path) => Ok(path.to_path_buf()),
        None => default_data_dir(),
    }
}
