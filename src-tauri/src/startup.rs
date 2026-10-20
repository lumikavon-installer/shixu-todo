//! Startup policy and the settings transaction, independent of a desktop runtime.
use crate::storage::Settings;

/// Silent startup applies to every cold launch. A tray is required so the app
/// always has a discoverable way to reopen its initial hidden window.
pub fn show_initial_window(silent_start: bool, tray_available: bool) -> bool {
    !silent_start || !tray_available
}

/// A registry Run value is a command line, so paths with spaces must be quoted.
/// Quotes/NUL cannot occur in a Windows executable path; reject them explicitly.
pub fn windows_startup_command(executable: &str) -> Result<String, String> {
    if executable.is_empty() || executable.contains(['\"', '\0']) {
        return Err("开机自启动应用路径无效。".into());
    }
    Ok(format!("\"{executable}\""))
}

/// Interpret Explorer's StartupApproved REG_BINARY value. Missing approval means
/// a Run entry is enabled. Only the known 2/3 states are conclusive; malformed or
/// newer states stay unknown so a query never accidentally overrides an OS choice.
pub fn windows_startup_approved(bytes: Option<&[u8]>) -> Result<bool, String> {
    let Some(bytes) = bytes else { return Ok(true) };
    if bytes.len() != 12 {
        return Err("Windows 自启动批准状态格式未知，请在系统启动设置中确认。".into());
    }
    match u32::from_le_bytes(bytes[..4].try_into().unwrap()) {
        2 => Ok(true),
        3 => Ok(false),
        _ => Err("Windows 自启动批准状态未知，请在系统启动设置中确认。".into()),
    }
}

pub trait SettingsEffects {
    type Shortcut: Copy + Eq;

    fn startup_enabled(&self) -> Result<bool, String>;
    fn set_startup_enabled(&self, enabled: bool) -> Result<(), String>;
    fn restore_startup(&self, enabled: bool) -> Result<(), String> {
        self.set_startup_enabled(enabled)
    }
    fn register_shortcut(&self, shortcut: Self::Shortcut) -> Result<(), String>;
    fn unregister_shortcut(&self, shortcut: Self::Shortcut) -> Result<(), String>;
    fn shortcut_registered(&self, shortcut: Self::Shortcut) -> bool;
    fn save(&self, settings: &Settings) -> Result<(), String>;
    fn warn(&self, message: String);
}

/// Reserve the replacement shortcut before releasing the old one. Apply OS
/// changes before committing preferences, and undo all effects if any step fails.
/// The caller serializes transactions and publishes the active binding on success.
pub fn apply_settings<E: SettingsEffects>(
    effects: &E,
    previous: &Settings,
    next: &Settings,
    old_shortcut: Option<E::Shortcut>,
    new_shortcut: Option<E::Shortcut>,
) -> Result<Settings, String> {
    let shortcut_changed = old_shortcut != new_shortcut;
    let startup_requested = previous.start_at_login != next.start_at_login;
    // Query even on unrelated saves. External OS changes must be reflected in
    // preferences without being undone by an unchanged checkbox in a stale form.
    let old_startup = match effects.startup_enabled() {
        Ok(enabled) => Some(enabled),
        Err(error) if startup_requested => return Err(error),
        Err(_) => None,
    };
    let mut next = next.clone();
    if !startup_requested {
        if let Some(enabled) = old_startup {
            next.start_at_login = enabled;
        }
    }
    if shortcut_changed {
        if let Some(shortcut) = new_shortcut {
            effects.register_shortcut(shortcut)?;
        }
    }
    let startup_changed = old_startup.is_some_and(|enabled| enabled != next.start_at_login);
    let mut old_shortcut_touched = false;
    let mut save_attempted = false;
    let result = (|| {
        if startup_changed {
            effects.set_startup_enabled(next.start_at_login)?;
        }
        if shortcut_changed {
            if let Some(shortcut) = old_shortcut {
                // An OS operation may partially succeed before returning an error.
                old_shortcut_touched = true;
                effects.unregister_shortcut(shortcut)?;
            }
        }
        save_attempted = true;
        effects.save(&next)
    })();
    let Err(error) = result else { return Ok(next) };

    let mut rollback_errors = Vec::new();
    if startup_changed {
        if let Err(error) = effects.restore_startup(old_startup.unwrap()) {
            rollback_errors.push(format!("开机自启动恢复失败：{error}"));
        }
    }
    if old_shortcut_touched {
        if let Some(shortcut) = old_shortcut {
            if !effects.shortcut_registered(shortcut) {
                if let Err(error) = effects.register_shortcut(shortcut) {
                    rollback_errors.push(format!("原快捷键恢复失败：{error}"));
                }
            }
        }
    }
    if shortcut_changed {
        if let Some(shortcut) = new_shortcut {
            if let Err(error) = effects.unregister_shortcut(shortcut) {
                rollback_errors.push(format!("新快捷键注销失败：{error}"));
            }
        }
    }
    if save_attempted {
        // A directory-sync error can occur after an atomic replacement on Unix.
        // Restore persisted preferences as well as the in-memory/OS state.
        if let Err(error) = effects.save(previous) {
            rollback_errors.push(format!("原设置恢复写入失败：{error}"));
        }
    }
    if rollback_errors.is_empty() {
        Err(error)
    } else {
        let message = format!(
            "{error}；回滚未完全完成，请检查设置并重新启动拾序：{}",
            rollback_errors.join("；")
        );
        effects.warn(message.clone());
        Err(message)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;
    use std::collections::BTreeSet;

    struct FakeEffects {
        startup: RefCell<bool>,
        shortcuts: RefCell<BTreeSet<u8>>,
        saved: RefCell<Settings>,
        calls: RefCell<Vec<String>>,
        failures: RefCell<Vec<&'static str>>,
        warnings: RefCell<Vec<String>>,
    }

    impl FakeEffects {
        fn new(startup: bool, settings: &Settings) -> Self {
            Self {
                startup: RefCell::new(startup),
                shortcuts: RefCell::new(BTreeSet::from([1])),
                saved: RefCell::new(settings.clone()),
                calls: RefCell::new(Vec::new()),
                failures: RefCell::new(Vec::new()),
                warnings: RefCell::new(Vec::new()),
            }
        }
        fn call(&self, name: &str) -> Result<(), String> {
            self.calls.borrow_mut().push(name.into());
            let mut failures = self.failures.borrow_mut();
            if let Some(i) = failures.iter().position(|failure| *failure == name) {
                failures.remove(i);
                Err(format!("failed: {name}"))
            } else {
                Ok(())
            }
        }
    }
    impl SettingsEffects for FakeEffects {
        type Shortcut = u8;
        fn startup_enabled(&self) -> Result<bool, String> {
            self.call("startup-query")?;
            Ok(*self.startup.borrow())
        }
        fn set_startup_enabled(&self, enabled: bool) -> Result<(), String> {
            if self.failures.borrow().contains(&"startup-partial") {
                *self.startup.borrow_mut() = enabled;
                return self.call("startup-partial");
            }
            self.call(if enabled { "enable" } else { "disable" })?;
            *self.startup.borrow_mut() = enabled;
            Ok(())
        }
        fn register_shortcut(&self, shortcut: u8) -> Result<(), String> {
            self.call(if shortcut == 1 {
                "register-old"
            } else {
                "register-new"
            })?;
            self.shortcuts.borrow_mut().insert(shortcut);
            Ok(())
        }
        fn unregister_shortcut(&self, shortcut: u8) -> Result<(), String> {
            self.call(if shortcut == 1 {
                "unregister-old"
            } else {
                "unregister-new"
            })?;
            self.shortcuts.borrow_mut().remove(&shortcut);
            Ok(())
        }
        fn shortcut_registered(&self, shortcut: u8) -> bool {
            self.shortcuts.borrow().contains(&shortcut)
        }
        fn save(&self, settings: &Settings) -> Result<(), String> {
            self.call("save")?;
            *self.saved.borrow_mut() = settings.clone();
            Ok(())
        }
        fn warn(&self, message: String) {
            self.warnings.borrow_mut().push(message);
        }
    }

    #[test]
    fn silent_start_requires_a_tray_for_manual_and_login_launches() {
        // No launch-source flag participates in this policy.
        for silent in [false, true] {
            for tray in [false, true] {
                assert_eq!(show_initial_window(silent, tray), !(silent && tray));
            }
        }
    }

    #[test]
    fn windows_startup_quotes_spaces_and_unicode_without_shell_expansion() {
        let executable = r"C:\Program Files\拾序\shixu-todo.exe";
        assert_eq!(
            windows_startup_command(executable).unwrap(),
            format!("\"{executable}\"")
        );
        for executable in ["", "a\"b.exe", "a\0b.exe"] {
            assert!(windows_startup_command(executable).is_err());
        }
    }

    #[test]
    fn enabling_and_disabling_startup_commits_with_shortcut_and_silent_settings() {
        for enabled in [true, false] {
            let previous = Settings {
                start_at_login: !enabled,
                ..Settings::default()
            };
            let next = Settings {
                start_at_login: enabled,
                silent_start: true,
                ..previous.clone()
            };
            let effects = FakeEffects::new(!enabled, &previous);
            apply_settings(&effects, &previous, &next, Some(1), Some(2)).unwrap();
            assert_eq!(*effects.startup.borrow(), enabled);
            assert_eq!(*effects.shortcuts.borrow(), BTreeSet::from([2]));
            assert_eq!(*effects.saved.borrow(), next);
            assert_eq!(effects.calls.borrow().last().unwrap(), "save");
        }
    }

    #[test]
    fn persistence_failure_restores_os_shortcuts_and_preferences_in_both_directions() {
        for enabled in [true, false] {
            let previous = Settings {
                start_at_login: !enabled,
                ..Settings::default()
            };
            let next = Settings {
                start_at_login: enabled,
                silent_start: true,
                ..previous.clone()
            };
            let effects = FakeEffects::new(!enabled, &previous);
            effects.failures.borrow_mut().push("save");
            assert!(apply_settings(&effects, &previous, &next, Some(1), Some(2)).is_err());
            assert_eq!(*effects.startup.borrow(), !enabled);
            assert_eq!(*effects.shortcuts.borrow(), BTreeSet::from([1]));
            assert_eq!(*effects.saved.borrow(), previous);
            assert!(effects.warnings.borrow().is_empty());
        }
    }

    #[test]
    fn startup_and_shortcut_failures_leave_previous_settings_usable() {
        for failure in [
            "startup-query",
            "register-new",
            "enable",
            "startup-partial",
            "unregister-old",
        ] {
            let previous = Settings::default();
            let next = Settings {
                start_at_login: true,
                ..previous.clone()
            };
            let effects = FakeEffects::new(false, &previous);
            effects.failures.borrow_mut().push(failure);
            assert!(apply_settings(&effects, &previous, &next, Some(1), Some(2)).is_err());
            assert!(!*effects.startup.borrow());
            assert_eq!(*effects.shortcuts.borrow(), BTreeSet::from([1]));
            assert_eq!(*effects.saved.borrow(), previous);
        }
    }

    #[test]
    fn unchanged_unavailable_shortcut_and_startup_do_not_block_other_settings() {
        let previous = Settings::default();
        let next = Settings {
            silent_start: true,
            ..previous.clone()
        };
        let effects = FakeEffects::new(false, &previous);
        effects.shortcuts.borrow_mut().clear();
        effects.failures.borrow_mut().push("startup-query");
        apply_settings(&effects, &previous, &next, None, None).unwrap();
        assert_eq!(*effects.calls.borrow(), ["startup-query", "save"]);
        assert_eq!(*effects.saved.borrow(), next);
    }

    #[test]
    fn windows_approval_handles_disabled_missing_and_unknown_states() {
        assert!(windows_startup_approved(None).unwrap());
        for (value, expected) in [(2u32, Some(true)), (3, Some(false)), (0, None), (6, None), (7, None), (258, None)] {
            let mut bytes = [0; 12];
            bytes[..4].copy_from_slice(&value.to_le_bytes());
            assert_eq!(windows_startup_approved(Some(&bytes)).ok(), expected);
        }
        for bytes in [&[][..], &[2][..], &[2, 0, 0, 0][..], &[3; 13][..]] {
            assert!(windows_startup_approved(Some(bytes)).is_err());
        }
    }

    #[test]
    fn unrelated_save_reflects_external_disable_without_reenabling_it() {
        let previous = Settings { start_at_login: true, ..Settings::default() };
        let next = Settings { silent_start: true, ..previous.clone() };
        let effects = FakeEffects::new(false, &previous);
        let committed = apply_settings(&effects, &previous, &next, Some(1), Some(1)).unwrap();
        assert!(!committed.start_at_login);
        assert!(committed.silent_start);
        assert_eq!(*effects.saved.borrow(), committed);
        assert_eq!(*effects.calls.borrow(), ["startup-query", "save"]);
    }

    #[test]
    fn failed_os_rollback_is_returned_and_emitted_as_a_warning() {
        let previous = Settings::default();
        let next = Settings {
            start_at_login: true,
            ..previous.clone()
        };
        let effects = FakeEffects::new(false, &previous);
        effects.failures.borrow_mut().extend(["save", "disable"]);
        let error = apply_settings(&effects, &previous, &next, Some(1), Some(2)).unwrap_err();
        assert!(error.contains("开机自启动恢复失败"));
        assert_eq!(effects.warnings.borrow().len(), 1);
        assert_eq!(*effects.shortcuts.borrow(), BTreeSet::from([1]));
        assert_eq!(*effects.saved.borrow(), previous);
    }

    #[test]
    fn rollback_preserves_external_os_state_and_reports_failed_cleanup() {
        let previous = Settings::default();
        let next = Settings {
            start_at_login: true,
            ..previous.clone()
        };
        let effects = FakeEffects::new(true, &previous);
        effects
            .failures
            .borrow_mut()
            .extend(["save", "unregister-new"]);
        let error = apply_settings(&effects, &previous, &next, Some(1), Some(2)).unwrap_err();
        assert!(*effects.startup.borrow());
        assert!(error.contains("新快捷键注销失败"));
        assert_eq!(effects.warnings.borrow().len(), 1);
        assert_eq!(*effects.saved.borrow(), previous);
    }
}
