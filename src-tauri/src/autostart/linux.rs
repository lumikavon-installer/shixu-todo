use crate::xdg_autostart;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let home = app.path().home_dir().map_err(|error| error.to_string())?;
    let config_override = std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from);
    Ok(xdg_autostart::config_dir(config_override.as_deref(), &home))
}

pub fn snapshot(app: &AppHandle) -> Result<xdg_autostart::Snapshot, String> {
    xdg_autostart::Snapshot::read(&config_dir(app)?)
}

pub fn enabled(app: &AppHandle) -> Result<bool, String> {
    xdg_autostart::enabled(&config_dir(app)?)
}

pub fn set_enabled(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let executable = if enabled {
        Some(match app.env().appimage {
            Some(path) => path,
            None => std::env::current_exe().map_err(|error| error.to_string())?,
        })
    } else {
        None
    };
    xdg_autostart::set_enabled(&config_dir(app)?, executable.as_deref())
}
