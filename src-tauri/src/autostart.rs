//! OS startup integration. The frontend only calls the settings transaction.
use tauri::AppHandle;

#[cfg(target_os = "linux")]
mod linux;

#[cfg(any(target_os = "windows", target_os = "macos"))]
const APP_ID: &str = "app.shixu.todo";

pub fn initialize(_app: &AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    _app.plugin(
        tauri_plugin_autostart::Builder::new()
            .app_name(APP_ID)
            .build(),
    )
    .map_err(|error| error.to_string())?;
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    return Err("当前系统不支持开机自启动。".into());
    #[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
    Ok(())
}

pub struct Snapshot {
    pub enabled: bool,
    #[cfg(target_os = "windows")]
    registration: windows::Registration,
    #[cfg(target_os = "linux")]
    registration: crate::xdg_autostart::Snapshot,
}

pub fn snapshot(app: &AppHandle) -> Result<Snapshot, String> {
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        let registration = windows::Registration::read()?;
        Ok(Snapshot { enabled: registration.enabled()?, registration })
    }
    #[cfg(target_os = "linux")]
    {
        let registration = linux::snapshot(app)?;
        Ok(Snapshot { enabled: registration.enabled()?, registration })
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    {
        Ok(Snapshot { enabled: enabled(app)? })
    }
}

pub fn restore(app: &AppHandle, snapshot: &Snapshot) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    {
        let _ = app;
        snapshot.registration.restore()
    }
    #[cfg(target_os = "linux")]
    {
        let _ = app;
        snapshot.registration.restore()
    }
    #[cfg(not(any(target_os = "windows", target_os = "linux")))]
    set_enabled(app, snapshot.enabled)
}

#[cfg(target_os = "macos")]
fn manager(
    app: &AppHandle,
) -> Result<tauri::State<'_, tauri_plugin_autostart::AutoLaunchManager>, String> {
    use tauri::Manager;
    app.try_state::<tauri_plugin_autostart::AutoLaunchManager>()
        .ok_or_else(|| "开机自启动接口不可用，请重新启动拾序后重试。".into())
}

pub fn enabled(_app: &AppHandle) -> Result<bool, String> {
    #[cfg(target_os = "windows")]
    let result = windows::enabled();
    #[cfg(target_os = "linux")]
    let result = linux::enabled(_app);
    #[cfg(target_os = "macos")]
    let result = manager(_app)?
        .is_enabled()
        .map_err(|error| error.to_string());
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    let result: Result<bool, String> = Err("当前系统不支持开机自启动。".into());
    result.map_err(|error| format!("无法读取开机自启动状态：{error}"))
}

pub fn set_enabled(_app: &AppHandle, enabled: bool) -> Result<(), String> {
    #[cfg(target_os = "windows")]
    let result = windows::set_enabled(enabled);
    #[cfg(target_os = "linux")]
    let result = linux::set_enabled(_app, enabled);
    #[cfg(target_os = "macos")]
    let result = {
        let manager = manager(_app)?;
        let result = if enabled {
            manager.enable()
        } else {
            manager.disable()
        };
        result.map_err(|error| error.to_string())
    };
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    let result: Result<(), String> = Err("当前系统不支持开机自启动。".into());
    result.map_err(|error| {
        format!(
            "无法{}开机自启动：{error}",
            if enabled { "启用" } else { "关闭" }
        )
    })
}

#[cfg(target_os = "windows")]
mod windows {
    use super::APP_ID;
    use windows_registry::{Value, CURRENT_USER};

    const RUN_KEY: &str = r"Software\Microsoft\Windows\CurrentVersion\Run";
    const APPROVAL_KEY: &str =
        r"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";

    // Always operate in HKCU. Startup settings must never affect other users,
    // even if the app happened to be launched with administrator privileges.
    pub fn enabled() -> Result<bool, String> {
        Registration::read()?.enabled()
    }

    // Keep raw values so a later settings/shortcut save failure restores even
    // a disabled Run entry and its original approval timestamp exactly.
    pub struct Registration {
        run: Option<Value>,
        approval: Option<Value>,
    }

    impl Registration {
        pub fn read() -> Result<Self, String> {
            Ok(Self { run: read_value(RUN_KEY)?, approval: read_value(APPROVAL_KEY)? })
        }

        pub fn enabled(&self) -> Result<bool, String> {
            let Some(run) = self.run.as_ref() else { return Ok(false) };
            let command = String::try_from(run.clone()).map_err(|error| error.to_string())?;
            if command.trim().is_empty() {
                return Ok(false);
            }
            if self.approval.as_ref().is_some_and(|value| value.ty() != windows_registry::Type::Bytes) {
                return Err("Windows 自启动批准状态不是二进制数据。".into());
            }
            crate::startup::windows_startup_approved(self.approval.as_deref())
        }

        pub fn restore(&self) -> Result<(), String> {
            // Attempt both even when the first restoration fails.
            let run = restore_value(RUN_KEY, self.run.as_ref());
            let approval = restore_value(APPROVAL_KEY, self.approval.as_ref());
            match (run, approval) {
                (Ok(()), Ok(())) => Ok(()),
                (Err(error), Ok(())) | (Ok(()), Err(error)) => Err(error),
                (Err(run), Err(approval)) => Err(format!("{run}；{approval}")),
            }
        }
    }

    fn read_value(path: &str) -> Result<Option<Value>, String> {
        match CURRENT_USER.open(path).and_then(|key| key.get_value(APP_ID)) {
            Ok(value) => Ok(Some(value)),
            Err(error) => {
                let error: std::io::Error = error.into();
                if error.kind() == std::io::ErrorKind::NotFound { Ok(None) } else { Err(error.to_string()) }
            }
        }
    }

    fn restore_value(path: &str, value: Option<&Value>) -> Result<(), String> {
        match value {
            Some(value) => CURRENT_USER.create(path).and_then(|key| key.set_value(APP_ID, value)).map_err(|error| error.to_string()),
            None => match CURRENT_USER.options().write().open(path).and_then(|key| key.remove_value(APP_ID)) {
                Ok(()) => Ok(()),
                Err(error) => missing_is_ok(error.into()),
            },
        }
    }

    pub fn set_enabled(enabled: bool) -> Result<(), String> {
        if enabled {
            let executable = std::env::current_exe().map_err(|error| error.to_string())?;
            let executable = executable.to_str().ok_or("应用路径不是有效的 Unicode。")?;
            let command = crate::startup::windows_startup_command(executable)?;
            CURRENT_USER
                .create(RUN_KEY)
                .and_then(|key| key.set_string(APP_ID, command))
                .map_err(|error| error.to_string())?;
            // Re-enabling in the app also clears Task Manager's disabled state.
            CURRENT_USER.create(APPROVAL_KEY)
                .and_then(|key| key.set_bytes(
                    APP_ID,
                    windows_registry::Type::Bytes,
                    &[2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
                ))
                .map_err(|error| error.to_string())
        } else {
            match CURRENT_USER
                .options()
                .write()
                .open(RUN_KEY)
                .and_then(|key| key.remove_value(APP_ID))
            {
                Ok(()) => Ok(()),
                Err(error) => missing_is_ok(error.into()),
            }
        }
    }

    fn missing_is_ok(error: std::io::Error) -> Result<(), String> {
        if error.kind() == std::io::ErrorKind::NotFound {
            Ok(())
        } else {
            Err(error.to_string())
        }
    }
}
