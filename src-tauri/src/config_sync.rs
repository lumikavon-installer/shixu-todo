//! Portable preferences only. Call merge while holding settings_transaction.
use crate::storage::{validate_settings, Settings};
use ai_config_sync::{digest, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Portable {
    global_shortcut: String,
    close_to_tray: bool,
    silent_start: bool,
    reminder_sound_enabled: bool,
    reminder_sound: String,
}
pub fn read(settings: &Settings) -> Value {
    json!({"globalShortcut": settings.global_shortcut, "closeToTray": settings.close_to_tray,
        "silentStart": settings.silent_start, "reminderSoundEnabled": settings.reminder_sound_enabled,
        "reminderSound": settings.reminder_sound})
}
pub fn merge(current: &Settings, value: Value, expected: &str) -> Result<Settings> {
    if digest(&read(current))? != expected {
        return Err("SYNC_LOCAL_CHANGED".into());
    }
    let portable: Portable = serde_json::from_value(value).map_err(|_| "SYNC_CONFIG")?;
    let next = Settings {
        global_shortcut: portable.global_shortcut,
        close_to_tray: portable.close_to_tray,
        silent_start: portable.silent_start,
        reminder_sound_enabled: portable.reminder_sound_enabled,
        reminder_sound: portable.reminder_sound,
        ..current.clone()
    };
    validate_settings(&next).map_err(|_| "SYNC_CONFIG")?;
    Ok(next)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn portable_merge_preserves_os_preference_and_rejects_stale_or_extra_fields() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = crate::storage::Storage::open(dir.path().to_path_buf()).unwrap();
        let local = Settings {
            start_at_login: true,
            ..Settings::default()
        };
        store.save_settings(&local).unwrap();
        let expected = digest(&read(&local)).unwrap();
        let mut incoming = read(&local);
        incoming["silentStart"] = json!(true);
        let merged = merge(&local, incoming.clone(), &expected).unwrap();
        store.save_settings(&merged).unwrap();
        assert!(store.settings.start_at_login && store.settings.silent_start);
        assert_eq!(
            merge(&store.settings, incoming.clone(), &expected).unwrap_err(),
            "SYNC_LOCAL_CHANGED"
        );
        incoming["startAtLogin"] = json!(false);
        assert_eq!(
            merge(&local, incoming, &expected).unwrap_err(),
            "SYNC_CONFIG"
        );
        assert!(read(&local).get("startAtLogin").is_none());
    }
}
