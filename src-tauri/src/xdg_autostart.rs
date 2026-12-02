//! XDG autostart files, kept independent of Tauri so registration is testable.
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};

const ENTRY_FILE: &str = "app.shixu.todo.desktop";

pub fn config_dir(override_dir: Option<&Path>, home: &Path) -> PathBuf {
    match override_dir.filter(|path| path.is_absolute()) {
        Some(path) => path.to_owned(),
        None => home.join(".config"),
    }
}

pub fn desktop_entry(executable: &Path) -> Result<String, String> {
    let executable = executable.to_str().ok_or("应用路径不是有效的 Unicode。")?;
    if executable.is_empty() || executable.chars().any(char::is_control) {
        return Err("开机自启动应用路径无效。".into());
    }
    // Exec has its own quoting rules, followed by Desktop Entry string escaping.
    // Percent signs must be doubled so paths cannot introduce Exec field codes.
    let mut quoted = String::new();
    for ch in executable.chars() {
        match ch {
            '%' => quoted.push_str("%%"),
            '\\' | '"' | '`' | '$' => {
                quoted.push('\\');
                quoted.push(ch);
            }
            _ => quoted.push(ch),
        }
    }
    let quoted = quoted.replace('\\', "\\\\");
    Ok(format!("[Desktop Entry]\nType=Application\nVersion=1.0\nName=TODO清单\nExec=\"{quoted}\"\nTerminal=false\nStartupNotify=false\n"))
}

fn path(config_dir: &Path) -> PathBuf {
    config_dir.join("autostart").join(ENTRY_FILE)
}

fn entry_exists(config_dir: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path(config_dir)) {
        Ok(metadata) if metadata.file_type().is_file() => Ok(true),
        Ok(_) => Err("开机自启动条目必须为普通文件，不能是链接或文件夹。".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.to_string()),
    }
}

// Preserve disabled entries and their exact contents across failed settings saves.
pub struct Snapshot {
    config_dir: PathBuf,
    entry: Option<Vec<u8>>,
}

impl Snapshot {
    pub fn read(config_dir: &Path) -> Result<Self, String> {
        Ok(Self {
            config_dir: config_dir.to_owned(),
            entry: read_entry(config_dir)?,
        })
    }

    pub fn enabled(&self) -> Result<bool, String> {
        entry_enabled(self.entry.as_deref())
    }

    pub fn restore(&self) -> Result<(), String> {
        write_entry(&self.config_dir, self.entry.as_deref())
    }
}

fn read_entry(config_dir: &Path) -> Result<Option<Vec<u8>>, String> {
    if !entry_exists(config_dir)? {
        return Ok(None);
    }
    let mut entry = Vec::new();
    fs::File::open(path(config_dir))
        .and_then(|file| file.take(64 * 1024 + 1).read_to_end(&mut entry))
        .map_err(|error| error.to_string())?;
    if entry.len() > 64 * 1024 {
        return Err("开机自启动条目超过大小限制。".into());
    }
    Ok(Some(entry))
}

pub fn enabled(config_dir: &Path) -> Result<bool, String> {
    entry_enabled(read_entry(config_dir)?.as_deref())
}

fn entry_enabled(entry: Option<&[u8]>) -> Result<bool, String> {
    let Some(entry) = entry else { return Ok(false) };
    let entry = std::str::from_utf8(entry).map_err(|error| error.to_string())?;
    let mut desktop_group = false;
    let mut found_group = false;
    let mut active = true;
    for line in entry.lines().map(str::trim) {
        if line.starts_with('[') {
            desktop_group = line == "[Desktop Entry]";
            found_group |= desktop_group;
        } else if desktop_group && !line.starts_with('#') {
            if let Some((key, value)) = line.split_once('=') {
                match (key.trim(), value.trim()) {
                    ("Hidden", "true") | ("X-GNOME-Autostart-enabled", "false") => active = false,
                    ("Hidden", "false") | ("X-GNOME-Autostart-enabled", "true") => {},
                    ("Hidden" | "X-GNOME-Autostart-enabled", _) => return Err("开机自启动条目的启用状态无效。".into()),
                    _ => {},
                }
            }
        }
    }
    if !found_group {
        return Err("开机自启动条目缺少 Desktop Entry。".into());
    }
    Ok(active)
}

pub fn set_enabled(config_dir: &Path, executable: Option<&Path>) -> Result<(), String> {
    let entry = executable.map(desktop_entry).transpose()?;
    write_entry(config_dir, entry.as_deref().map(str::as_bytes))
}

fn write_entry(config_dir: &Path, entry: Option<&[u8]>) -> Result<(), String> {
    let exists = entry_exists(config_dir)?;
    let entry_path = path(config_dir);
    let Some(entry) = entry else {
        return if exists {
            fs::remove_file(entry_path).map_err(|error| error.to_string())
        } else {
            Ok(())
        };
    };
    let directory = entry_path.parent().ok_or("开机自启动目录无效。")?;
    fs::create_dir_all(directory).map_err(|error| error.to_string())?;
    let mut temporary =
        tempfile::NamedTempFile::new_in(directory).map_err(|error| error.to_string())?;
    temporary
        .write_all(entry)
        .and_then(|_| temporary.as_file().sync_all())
        .map_err(|error| error.to_string())?;
    temporary
        .persist(&entry_path)
        .map_err(|error| error.to_string())?;
    #[cfg(unix)]
    fs::File::open(directory)
        .and_then(|file| file.sync_all())
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_absolute_xdg_config_override_or_default_home_directory() {
        let home = tempfile::tempdir().unwrap();
        let custom = home.path().join("custom config");
        assert_eq!(config_dir(Some(&custom), home.path()), custom);
        for override_dir in [None, Some(Path::new("relative")), Some(Path::new(""))] {
            assert_eq!(
                config_dir(override_dir, home.path()),
                home.path().join(".config")
            );
        }
    }

    #[test]
    fn quotes_appimage_paths_and_escapes_exec_metacharacters() {
        let entry = desktop_entry(Path::new("/home/user/My Apps/拾序%20.AppImage")).unwrap();
        assert!(entry.contains("Exec=\"/home/user/My Apps/拾序%%20.AppImage\"\n"));
        let special = desktop_entry(Path::new("/tmp/a\"$`\\b.AppImage")).unwrap();
        assert!(special.contains(r#"Exec="/tmp/a\\"\\$\\`\\\\b.AppImage""#));
        for path in ["", "/tmp/a\nb", "/tmp/a\0b"] {
            assert!(desktop_entry(Path::new(path)).is_err());
        }
    }

    #[test]
    fn desktop_settings_disable_is_queried_without_rewriting_and_can_be_reenabled() {
        let directory = tempfile::tempdir().unwrap();
        let executable = Path::new("/opt/shixu");
        for flag in ["Hidden=true", "X-GNOME-Autostart-enabled=false"] {
            set_enabled(directory.path(), Some(executable)).unwrap();
            let entry = format!("{}{}\n", desktop_entry(executable).unwrap(), flag);
            fs::write(path(directory.path()), &entry).unwrap();
            assert!(!enabled(directory.path()).unwrap());
            assert_eq!(fs::read_to_string(path(directory.path())).unwrap(), entry);
            set_enabled(directory.path(), Some(executable)).unwrap();
            assert!(enabled(directory.path()).unwrap());
            fs::write(path(directory.path()), &entry).unwrap();
            set_enabled(directory.path(), None).unwrap();
            assert!(!path(directory.path()).exists());
        }
    }

    #[test]
    fn failed_settings_save_restores_disabled_entry_bytes_or_missing_file() {
        use crate::{startup::{apply_settings, SettingsEffects}, storage::Settings};
        use std::cell::{Cell, RefCell};

        struct Effects {
            directory: PathBuf,
            snapshot: RefCell<Option<Snapshot>>,
            saves: Cell<usize>,
        }

        impl SettingsEffects for Effects {
            type Shortcut = u8;

            fn startup_enabled(&self) -> Result<bool, String> {
                let snapshot = Snapshot::read(&self.directory)?;
                let enabled = snapshot.enabled()?;
                *self.snapshot.borrow_mut() = Some(snapshot);
                Ok(enabled)
            }
            fn set_startup_enabled(&self, enabled: bool) -> Result<(), String> {
                set_enabled(&self.directory, enabled.then_some(Path::new("/opt/new app/shixu")))
            }
            fn restore_startup(&self, _: bool) -> Result<(), String> {
                self.snapshot.borrow().as_ref().unwrap().restore()
            }
            fn register_shortcut(&self, _: u8) -> Result<(), String> { unreachable!() }
            fn unregister_shortcut(&self, _: u8) -> Result<(), String> { unreachable!() }
            fn shortcut_registered(&self, _: u8) -> bool { unreachable!() }
            fn save(&self, _: &Settings) -> Result<(), String> {
                self.saves.set(self.saves.get() + 1);
                if self.saves.get() == 1 {
                    assert!(enabled(&self.directory)?);
                    Err("settings save failed".into())
                } else {
                    Ok(())
                }
            }
            fn warn(&self, message: String) { panic!("unexpected rollback warning: {message}") }
        }

        for flag in [None, Some("Hidden=true"), Some("X-GNOME-Autostart-enabled=false")] {
            let directory = tempfile::tempdir().unwrap();
            let original = flag.map(|flag| format!(
                "# original custom entry\r\n[Desktop Entry]\r\nType=Application\r\nName=拾序\r\nExec=/opt/original\r\n{flag}\r\nX-Custom=keep me\r\n"
            ).into_bytes());
            if let Some(bytes) = &original {
                fs::create_dir_all(directory.path().join("autostart")).unwrap();
                fs::write(path(directory.path()), bytes).unwrap();
            }
            let effects = Effects {
                directory: directory.path().to_owned(),
                snapshot: RefCell::new(None),
                saves: Cell::new(0),
            };
            let previous = Settings::default();
            let next = Settings { start_at_login: true, ..previous.clone() };
            assert_eq!(apply_settings(&effects, &previous, &next, None, None).unwrap_err(), "settings save failed");
            assert_eq!(effects.saves.get(), 2);
            assert!(!enabled(directory.path()).unwrap());
            match original {
                Some(bytes) => assert_eq!(fs::read(path(directory.path())).unwrap(), bytes),
                None => assert!(!path(directory.path()).exists()),
            }
        }
    }

    #[test]
    fn registration_can_update_and_disable_and_rejects_non_files() {
        let directory = tempfile::tempdir().unwrap();
        assert!(!enabled(directory.path()).unwrap());
        set_enabled(directory.path(), None).unwrap();
        for executable in ["/opt/old/shixu", "/opt/new app/拾序.AppImage"] {
            set_enabled(directory.path(), Some(Path::new(executable))).unwrap();
            assert!(enabled(directory.path()).unwrap());
            assert_eq!(
                fs::read_to_string(path(directory.path())).unwrap(),
                desktop_entry(Path::new(executable)).unwrap()
            );
        }
        set_enabled(directory.path(), None).unwrap();
        assert!(!enabled(directory.path()).unwrap());
        let snapshot = Snapshot::read(directory.path()).unwrap();
        fs::create_dir(path(directory.path())).unwrap();
        assert!(Snapshot::read(directory.path()).is_err());
        assert!(snapshot.restore().is_err());
        assert!(set_enabled(directory.path(), Some(Path::new("/opt/app"))).is_err());
        assert!(set_enabled(directory.path(), None).is_err());
    }
}
