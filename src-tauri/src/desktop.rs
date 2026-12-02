use crate::ai::{AiService, ChatResponse, ConfigInput, ConfigStatus, ConfigTestResult, Message};
use crate::autostart;
use crate::reminder_sound;
use crate::reminders::Scheduler;
use crate::startup::{apply_settings, show_initial_window, SettingsEffects};
use crate::storage::{AppState, Geometry, Settings, Storage};
use crate::window_state::{recover_geometry, MonitorBounds};
use serde::Serialize;
use std::{
    fs::File,
    io::{Read, Write},
    path::Path,
    str::FromStr,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, State, WebviewWindow, WindowEvent,
};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};
use tauri_plugin_notification::{NotificationExt, PermissionState};

const MAX_IMPORT_BYTES: u64 = 5 * 1024 * 1024;

struct ConfigSync {
    preferences: Mutex<Result<ai_config_sync::SyncHandle, String>>,
    ai: Mutex<Result<ai_config_sync::SyncHandle, String>>,
}
impl ConfigSync {
    fn handle(&self, config_id: &str) -> Result<ai_config_sync::SyncHandle, String> {
        let handle = match config_id {
            "preferences" => &self.preferences,
            "ai" => &self.ai,
            _ => return Err("SYNC_CONFIG".into()),
        };
        handle.lock().map_err(|_| "SYNC_BUSY".to_string())?.clone()
    }
    fn close(&self) {
        for handle in [&self.preferences, &self.ai] {
            if let Ok(mut handle) = handle.lock() {
                *handle = Err("AGENT_UNAVAILABLE".into());
            }
        }
    }
}
struct PreferencesAdapter(AppHandle);
impl ai_config_sync::ConfigAdapter for PreferencesAdapter {
    fn read(&self) -> Result<serde_json::Value, String> {
        let native = self.0.state::<NativeState>();
        let _guard = native
            .settings_transaction
            .lock()
            .map_err(|_| "SYNC_BUSY")?;
        let store = native.storage.lock().map_err(|_| "SYNC_BUSY")?;
        Ok(crate::config_sync::read(
            &store.as_ref().ok_or("SYNC_CONFIG")?.settings,
        ))
    }
    fn apply(&self, value: serde_json::Value, expected: &str) -> Result<(), String> {
        let native = self.0.state::<NativeState>();
        let _guard = native
            .settings_transaction
            .lock()
            .map_err(|_| "SYNC_BUSY")?;
        let current = native
            .storage
            .lock()
            .map_err(|_| "SYNC_BUSY")?
            .as_ref()
            .ok_or("SYNC_CONFIG")?
            .settings
            .clone();
        let next = crate::config_sync::merge(&current, value, expected)?;
        let saved = commit_settings(&self.0, next).map_err(|_| "SYNC_CONFIG")?;
        let _ = self.0.emit("settings-changed", saved);
        Ok(())
    }
}
struct AiAdapter(AppHandle);
impl ai_config_sync::ConfigAdapter for AiAdapter {
    fn read(&self) -> Result<serde_json::Value, String> { self.0.state::<AiService>().sync_read() }
    fn apply(&self, value: serde_json::Value, expected: &str) -> Result<(), String> {
        self.0.state::<AiService>().sync_apply(value, expected)
    }
}
#[tauri::command]
async fn config_sync(
    app: AppHandle,
    action: String,
    enabled: Option<bool>,
    config_id: Option<String>,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<ConfigSync>();
        let handle = state.handle(config_id.as_deref().unwrap_or("preferences"))?;
        match action.as_str() {
            "status" => handle.status(),
            "run" => handle.sync_now(),
            "enable" => handle.set_enabled(enabled.ok_or("SYNC_CONFIG")?),
            "auto" => handle.set_auto_sync(enabled.ok_or("SYNC_CONFIG")?),
            _ => Err("SYNC_CONFIG".into()),
        }
    })
    .await
    .map_err(|_| "SYNC_BUSY".to_string())?
}

struct NativeState {
    storage: Mutex<Option<Storage>>,
    warnings: Mutex<Vec<String>>,
    tray_available: AtomicBool,
    shortcut_available: AtomicBool,
    shortcut_registered: AtomicBool,
    startup_initialized: AtomicBool,
    start_at_login_available: AtomicBool,
    start_at_login_enabled: AtomicBool,
    active_shortcut: Mutex<Option<Shortcut>>,
    settings_transaction: Mutex<()>,
    geometry_initialized: AtomicBool,
    normal_geometry: Mutex<Option<Geometry>>,
    geometry_revision: AtomicU64,
    geometry_timer: AtomicBool,
    quit_requested: Mutex<Option<Instant>>,
    quitting: AtomicBool,
    notification_available: AtomicBool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RuntimeStatus {
    tray_available: bool,
    shortcut_registered: bool,
    start_at_login_available: bool,
    storage_writable: bool,
    notification_available: bool,
    notification_status: String,
    dev_mode: bool,
    warnings: Vec<String>,
}
#[derive(Serialize)]
struct LoadResponse {
    state: Option<AppState>,
    settings: Settings,
    runtime: RuntimeStatus,
}
#[derive(Serialize)]
struct ExportResult {
    path: String,
}

fn lock_error() -> String {
    "本地状态暂时不可用，请重新启动TODO清单。".into()
}
fn storage_error() -> String {
    "无法打开本地数据目录，修改尚未保存。请检查磁盘空间与目录权限。".into()
}
fn warn(app: &AppHandle, message: String) {
    if let Some(state) = app.try_state::<NativeState>() {
        if let Ok(mut messages) = state.warnings.lock() {
            if !messages.contains(&message) {
                messages.push(message.clone());
            }
        }
    }
    let _ = app.emit("native-warning", message);
}

// Queries only: neither startup nor loading settings may recreate or reenable
// an entry disabled externally. The OS value is reflected in memory, not saved.
fn refresh_startup(app: &AppHandle, native: &NativeState) -> Option<bool> {
    if !native.startup_initialized.load(Ordering::Relaxed) {
        return None;
    }
    match autostart::enabled(app) {
        Ok(enabled) => {
            native.start_at_login_available.store(true, Ordering::Relaxed);
            native.start_at_login_enabled.store(enabled, Ordering::Relaxed);
            if let Ok(mut storage) = native.storage.lock() {
                if let Some(storage) = storage.as_mut() {
                    storage.settings.start_at_login = enabled;
                }
            }
            Some(enabled)
        }
        Err(error) => {
            native.start_at_login_available.store(false, Ordering::Relaxed);
            warn(app, error);
            None
        }
    }
}

#[tauri::command]
async fn load_state(app: AppHandle, native: State<'_, NativeState>) -> Result<LoadResponse, String> {
    // This command runs off the UI thread: a settings transaction can wait for
    // shortcut registration on that thread while holding this mutex.
    let _transaction = native.settings_transaction.lock().map_err(|_| lock_error())?;
    refresh_startup(&app, &native);
    let store = native.storage.lock().map_err(|_| lock_error())?;
    let mut warnings = native.warnings.lock().map_err(|_| lock_error())?.clone();
    let (state, settings, writable) = match store.as_ref() {
        Some(s) => {
            warnings.extend(s.warnings.clone());
            (s.state.clone(), s.settings.clone(), !s.write_blocked)
        }
        None => (None, Settings {
            start_at_login: native.start_at_login_enabled.load(Ordering::Relaxed),
            ..Settings::default()
        }, false),
    };
    warnings.sort();
    warnings.dedup();
    Ok(LoadResponse {
        state,
        settings,
        runtime: RuntimeStatus {
            tray_available: native.tray_available.load(Ordering::Relaxed),
            shortcut_registered: native.shortcut_registered.load(Ordering::Relaxed),
            start_at_login_available: native.start_at_login_available.load(Ordering::Relaxed),
            storage_writable: writable,
            notification_available: native.notification_available.load(Ordering::Relaxed),
            notification_status: if native.notification_available.load(Ordering::Relaxed) {
                "系统通知接口已启用，实际展示取决于系统通知设置；退出TODO清单后不提醒。"
            } else {
                "系统通知暂不可用，仍会发送应用内提醒；退出TODO清单后不提醒。"
            }
            .into(),
            dev_mode: cfg!(debug_assertions),
            warnings,
        },
    })
}

#[tauri::command]
async fn save_state(state: AppState, native: State<'_, NativeState>) -> Result<(), String> {
    native
        .storage
        .lock()
        .map_err(|_| lock_error())?
        .as_mut()
        .ok_or_else(storage_error)?
        .save_state(state)
}
#[tauri::command]
async fn import_state(json: String, native: State<'_, NativeState>) -> Result<AppState, String> {
    native
        .storage
        .lock()
        .map_err(|_| lock_error())?
        .as_mut()
        .ok_or_else(storage_error)?
        .import_json(&json)
}
#[tauri::command]
fn export_state(native: State<'_, NativeState>) -> Result<String, String> {
    native
        .storage
        .lock()
        .map_err(|_| lock_error())?
        .as_ref()
        .ok_or_else(storage_error)?
        .export_json()
}

// The frontend supplies data, never a filesystem path. Only the OS picker chooses
// an external destination. Dialogs run off the UI thread.
#[tauri::command]
async fn import_from_file(app: AppHandle) -> Result<Option<String>, String> {
    let picked = app
        .dialog()
        .file()
        .set_title("导入TODO清单备份")
        .add_filter("TODO清单 JSON 备份", &["json"])
        .blocking_pick_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|_| "请选择本机 JSON 文件。".to_string())?;
    let file = File::open(path).map_err(|e| format!("无法读取所选文件：{e}"))?;
    if file
        .metadata()
        .map_err(|e| format!("无法检查所选文件：{e}"))?
        .len()
        > MAX_IMPORT_BYTES
    {
        return Err("备份超过 5 MiB，请选择较小的文件。".into());
    }
    let mut text = String::new();
    file.take(MAX_IMPORT_BYTES + 1)
        .read_to_string(&mut text)
        .map_err(|e| format!("文件必须是 UTF-8 JSON：{e}"))?;
    if text.len() as u64 > MAX_IMPORT_BYTES {
        return Err("备份超过 5 MiB。".into());
    }
    Ok(Some(text))
}
#[tauri::command]
async fn export_to_file(app: AppHandle) -> Result<Option<ExportResult>, String> {
    let json = export_state(app.state::<NativeState>())?;
    let picked = app
        .dialog()
        .file()
        .set_title("导出TODO清单备份")
        .set_file_name("TODO清单备份.json")
        .add_filter("TODO清单 JSON 备份", &["json"])
        .blocking_save_file();
    let Some(picked) = picked else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|_| "请选择本机文件夹。".to_string())?;
    atomic_export(&path, json.as_bytes())?;
    Ok(Some(ExportResult {
        path: path.to_string_lossy().into_owned(),
    }))
}
fn atomic_export(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path.parent().ok_or_else(|| "导出路径无效。".to_string())?;
    let mut temp =
        tempfile::NamedTempFile::new_in(parent).map_err(|e| format!("无法创建导出文件：{e}"))?;
    temp.write_all(bytes)
        .and_then(|_| temp.as_file().sync_all())
        .map_err(|e| format!("导出未完成：{e}"))?;
    temp.persist(path).map_err(|e| format!("导出未完成：{e}"))?;
    #[cfg(unix)]
    File::open(parent)
        .and_then(|f| f.sync_all())
        .map_err(|e| format!("导出已写入，但无法确认磁盘同步：{e}"))?;
    Ok(())
}

fn parse_shortcut(value: &str) -> Result<Shortcut, String> {
    if value.is_empty() || value.len() > 64 {
        return Err("快捷键长度应为 1–64 个字符，例如 Alt+M。".into());
    }
    let shortcut = Shortcut::from_str(value).map_err(|_| {
        "快捷键格式无效，请使用 Alt+M、Ctrl+Shift+M 或 Command+Shift+M。".to_string()
    })?;
    if !shortcut
        .mods
        .intersects(Modifiers::ALT | Modifiers::CONTROL | Modifiers::SUPER)
    {
        return Err("全局快捷键必须包含 Alt、Ctrl 或 Command，避免占用普通输入。".into());
    }
    Ok(shortcut)
}

struct DesktopSettingsEffects<'a> {
    app: &'a AppHandle,
    native: &'a NativeState,
    startup_snapshot: Mutex<Option<autostart::Snapshot>>,
}

impl SettingsEffects for DesktopSettingsEffects<'_> {
    type Shortcut = Shortcut;

    fn startup_enabled(&self) -> Result<bool, String> {
        if !self.native.startup_initialized.load(Ordering::Relaxed) {
            return Err("开机自启动接口不可用，请重新启动TODO清单后重试。".into());
        }
        let snapshot = autostart::snapshot(self.app)?;
        let enabled = snapshot.enabled;
        *self.startup_snapshot.lock().map_err(|_| lock_error())? = Some(snapshot);
        Ok(enabled)
    }
    fn set_startup_enabled(&self, enabled: bool) -> Result<(), String> {
        autostart::set_enabled(self.app, enabled)
    }
    fn restore_startup(&self, _enabled: bool) -> Result<(), String> {
        let snapshot = self.startup_snapshot.lock().map_err(|_| lock_error())?;
        autostart::restore(self.app, snapshot.as_ref().ok_or_else(lock_error)?)
    }
    fn register_shortcut(&self, shortcut: Shortcut) -> Result<(), String> {
        self.app
            .global_shortcut()
            .register(shortcut)
            .map_err(|e| format!("快捷键无法注册，可能已被其他应用占用：{e}"))
    }
    fn unregister_shortcut(&self, shortcut: Shortcut) -> Result<(), String> {
        self.app
            .global_shortcut()
            .unregister(shortcut)
            .map_err(|e| format!("快捷键无法注销：{e}"))
    }
    fn shortcut_registered(&self, shortcut: Shortcut) -> bool {
        self.app.global_shortcut().is_registered(shortcut)
    }
    fn save(&self, settings: &Settings) -> Result<(), String> {
        self.native
            .storage
            .lock()
            .map_err(|_| lock_error())?
            .as_mut()
            .ok_or_else(storage_error)?
            .save_settings(settings)
    }
    fn warn(&self, message: String) {
        warn(self.app, message);
    }
}

#[tauri::command]
async fn update_settings(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let saved = {
            let native = app.state::<NativeState>();
            let _guard = native
                .settings_transaction
                .lock()
                .map_err(|_| lock_error())?;
            commit_settings(&app, settings)?
        };
        if let Ok(handle) = app.state::<ConfigSync>().handle("preferences") {
            if let Err(code) = handle.local_changed() {
                warn(&app, code);
            }
        }
        let _ = app.emit("settings-changed", &saved);
        Ok(saved)
    })
    .await
    .map_err(|_| lock_error())?
}

fn commit_settings(app: &AppHandle, mut settings: Settings) -> Result<Settings, String> {
    let native = app.state::<NativeState>();
    settings.global_shortcut = settings.global_shortcut.trim().to_string();
    crate::storage::validate_settings(&settings)?;
    let previous = native
        .storage
        .lock()
        .map_err(|_| lock_error())?
        .as_ref()
        .ok_or_else(storage_error)?
        .settings
        .clone();
    let previous_active = *native.active_shortcut.lock().map_err(|_| lock_error())?;
    // An unavailable/conflicting unchanged shortcut must not block other settings.
    let next_active = if settings.global_shortcut == previous.global_shortcut {
        previous_active
    } else {
        let shortcut = parse_shortcut(&settings.global_shortcut)?;
        if !native.shortcut_available.load(Ordering::Relaxed) {
            return Err("当前桌面环境不支持全局快捷键，仍可从任务栏打开TODO清单。".into());
        }
        Some(shortcut)
    };
    let effects = DesktopSettingsEffects {
        app: &app,
        native: &native,
        startup_snapshot: Mutex::new(None),
    };
    // Shortcut operations dispatch to the UI thread. Do not hold active_shortcut
    // while waiting: the UI shortcut handler reads it to decide whether to reveal.
    let result = apply_settings(&effects, &previous, &settings, previous_active, next_active);
    if result.is_ok() {
        *native.active_shortcut.lock().map_err(|_| lock_error())? = next_active;
    }
    // Rollback can itself fail; expose the actual registration state in runtime.
    let active = if result.is_ok() {
        next_active
    } else {
        previous_active
    };
    let registered = active.is_some_and(|shortcut| effects.shortcut_registered(shortcut));
    native
        .shortcut_registered
        .store(registered, Ordering::Relaxed);
    // Query after success or rollback: a failed OS rollback can leave a different
    // actual value, and unrelated saves can race with external Startup Settings.
    let actual_startup = refresh_startup(&app, &native);
    let mut committed = result?;
    if let Some(enabled) = actual_startup {
        committed.start_at_login = enabled;
    }
    Ok(committed)
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "主窗口不可用，请重新启动TODO清单。".into())
}

fn is_trusted_dev_url(window: &WebviewWindow) -> bool {
    if !cfg!(debug_assertions) {
        return false;
    }
    let Ok(url) = window.url() else {
        return false;
    };
    let Some(expected) = window.app_handle().config().build.dev_url.as_ref() else {
        return false;
    };
    let loopback = matches!(
        url.host_str(),
        Some("localhost" | "127.0.0.1" | "[::1]" | "::1")
    );
    loopback && matches!(url.scheme(), "http" | "https") && url.origin() == expected.origin()
}

fn verify_main_caller(window: &WebviewWindow) -> Result<(), String> {
    let url = window.url().map_err(|_| "无法验证主窗口来源。")?;
    let packaged = (url.scheme() == "tauri" && url.host_str() == Some("localhost"))
        || (matches!(url.scheme(), "http" | "https") && url.host_str() == Some("tauri.localhost"));
    if window.label() != "main" || !(packaged || is_trusted_dev_url(window)) {
        return Err("此操作仅允许TODO清单主窗口调用。".into());
    }
    Ok(())
}

#[tauri::command]
fn ai_get_config(window: WebviewWindow, ai: State<'_, AiService>) -> Result<ConfigStatus, String> {
    verify_main_caller(&window)?;
    ai.get_config()
}
#[tauri::command]
async fn ai_save_config(
    app: AppHandle,
    window: WebviewWindow,
    base_url: String,
    model: String,
    api_key: Option<String>,
    ai: State<'_, AiService>,
) -> Result<ConfigStatus, String> {
    verify_main_caller(&window)?;
    let saved = ai.save_config(ConfigInput {
        base_url,
        model,
        api_key: api_key.unwrap_or_default(),
    })?;
    if let Ok(handle) = app.state::<ConfigSync>().handle("ai") { let _ = handle.local_changed(); }
    Ok(saved)
}
#[tauri::command]
async fn test_ai_config(
    window: WebviewWindow,
    config: ConfigInput,
    ai: State<'_, AiService>,
) -> Result<ConfigTestResult, String> {
    verify_main_caller(&window)?;
    ai.test_config(config).await
}

#[tauri::command]
async fn preview_reminder_sound(window: WebviewWindow, sound: String) -> Result<bool, String> {
    verify_main_caller(&window)?;
    reminder_sound::validate_sound(&sound)?;
    tauri::async_runtime::spawn_blocking(move || reminder_sound::play(&sound))
        .await.map_err(|_| reminder_sound::SOUND_ERROR.to_string())??;
    Ok(true)
}

#[tauri::command]
async fn ai_chat(
    window: WebviewWindow,
    messages: Vec<Message>,
    context: String,
    ai: State<'_, AiService>,
) -> Result<ChatResponse, String> {
    verify_main_caller(&window)?;
    ai.chat(messages, context).await
}
#[tauri::command]
fn window_toggle_devtools(window: WebviewWindow) -> Result<bool, String> {
    verify_main_caller(&window)?;
    if !cfg!(debug_assertions) {
        return Err("开发工具仅在本地开发模式可用。".into());
    }
    #[cfg(debug_assertions)]
    {
        let open = !window.is_devtools_open();
        if open {
            window.open_devtools();
        } else {
            window.close_devtools();
        }
        Ok(window.is_devtools_open())
    }
    #[cfg(not(debug_assertions))]
    Err("生产版本不允许打开开发工具。".into())
}

// CSS owns the 22-logical-pixel clip (0 maximized). DWM must not introduce
// another radius or a visible border. No GDI region/handle is allocated here;
// these attributes remain valid at every DPI and are refreshed on scale changes.
fn refresh_window_boundary(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    {
        use std::ffi::c_void;
        #[link(name = "dwmapi")]
        unsafe extern "system" {
            fn DwmSetWindowAttribute(
                hwnd: *mut c_void,
                attribute: u32,
                value: *const c_void,
                size: u32,
            ) -> i32;
        }
        let Some(window) = app.get_webview_window("main") else {
            return;
        };
        let Ok(hwnd) = window.hwnd() else {
            return;
        };
        let corner: u32 = 1; // DWMWCP_DONOTROUND
        let border: u32 = 0xffff_fffe; // DWMWA_COLOR_NONE

        // SAFETY: live main HWND, stack values valid for the synchronous call,
        // and exact DWORD sizes. Unsupported pre-Windows-11 attributes are benign.
        unsafe {
            let _ = DwmSetWindowAttribute(hwnd.0 as _, 33, (&corner as *const u32).cast(), 4);
            let _ = DwmSetWindowAttribute(hwnd.0 as _, 34, (&border as *const u32).cast(), 4);
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app;
}

// WebView2's native menus/devtools bypass DOM contextmenu prevention, so set
// both flags natively. This does not consume DOM events used by the calendar menu.
fn configure_webview(app: &AppHandle) {
    #[cfg(target_os = "windows")]
    if let Some(window) = app.get_webview_window("main") {
        let handle = app.clone();
        let _ = window.with_webview(move |webview| {
            // SAFETY: Tauri runs this closure on the live WebView's owning thread.
            let result = unsafe {
                webview.controller().CoreWebView2().and_then(|view| view.Settings()).and_then(|settings| {
                    settings.SetAreDefaultContextMenusEnabled(false)?;
                    settings.SetAreDevToolsEnabled(cfg!(debug_assertions))
                })
            };
            if result.is_err() { warn(&handle, "无法禁用原生右键菜单，页面仍会阻止默认菜单。".into()); }
        });
    }
    #[cfg(not(target_os = "windows"))]
    let _ = app; // DOM prevention on WebKit; no additional native dependency.
}

fn show_reminder_notification(app: &AppHandle, reminder: &crate::reminders::Reminder) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    if reminder.kind == "schedule" {
        // The notification plugin's desktop implementation ignores .silent().
        // Use the existing D-Bus dependency to send the freedesktop suppression hint.
        use std::collections::HashMap;
        let send = || -> Result<(), zbus::Error> {
            let connection = zbus::blocking::connection::Builder::session()?.method_timeout(Duration::from_secs(2)).build()?;
            let proxy = zbus::blocking::Proxy::new(&connection, "org.freedesktop.Notifications", "/org/freedesktop/Notifications", "org.freedesktop.Notifications")?;
            let mut hints = HashMap::new();
            hints.insert("suppress-sound", zbus::zvariant::Value::from(true));
            let _: u32 = proxy.call("Notify", &("TODO清单", 0u32, "", "TODO清单提醒", &reminder.title, Vec::<&str>::new(), hints, -1i32))?;
            Ok(())
        };
        return send().map_err(|_| "系统通知发送失败。".into());
    }
    // No sound name => notify-rust emits <audio silent="true"/> on Windows,
    // and no notification sound on macOS. Do not request a default toast sound.
    app.notification().builder().title("TODO清单提醒").body(&reminder.title).silent().show()
        .map_err(|_| "系统通知发送失败。".into())
}

fn start_reminder_worker(app: &AppHandle) {
    let dir = match app.path().app_data_dir() {
        Ok(dir) => dir,
        Err(_) => {
            warn(app, "提醒数据目录不可用，已暂停提醒。".into());
            return;
        }
    };
    let mut scheduler = match Scheduler::open(dir) {
        Ok(scheduler) => scheduler,
        Err(error) => {
            warn(app, error);
            return;
        }
    };
    let app = app.clone();
    std::thread::spawn(move || loop {
        let Some(native) = app.try_state::<NativeState>() else {
            return;
        };
        if native.quitting.load(Ordering::Relaxed) {
            return;
        }
        // Keep the storage lock through calculation/dispatch: deletion or completion
        // cannot commit between the snapshot check and its reminder delivery.
        let result = (|| {
            // Also exclude the register/save/rollback settings transaction, so a
            // failed shortcut change cannot expose temporary sound preferences.
            let _transaction = native.settings_transaction.lock().map_err(|_| lock_error())?;
            match native.storage.lock() {
            Ok(storage) => match storage.as_ref().and_then(|s| s.state.as_ref().map(|state| (state, &s.settings))) {
                Some((state, settings)) => {
                    scheduler.tick(state, chrono::Utc::now().timestamp_millis(), |reminder| {
                        // Called only after the durable ledger claim. Settings are the
                        // latest committed snapshot under the same storage lock.
                        if let Err(error) = reminder_sound::for_reminder(&reminder.kind, settings, reminder_sound::play) {
                            warn(&app, error);
                        }
                        let event = app
                            .emit_to("main", "reminder", reminder)
                            .map_err(|_| "应用内提醒发送失败。".to_string());
                        if native.notification_available.load(Ordering::Relaxed) {
                            if show_reminder_notification(&app, reminder).is_err()
                            {
                                native
                                    .notification_available
                                    .store(false, Ordering::Relaxed);
                                warn(
                                    &app,
                                    "系统通知发送失败，请检查系统通知权限；退出TODO清单后不提醒。"
                                        .into(),
                                );
                            }
                        }
                        event
                    })
                }
                None => Ok(0),
            },
            Err(_) => Err(lock_error()),
            }
        })();
        if let Err(error) = result {
            warn(&app, error);
        }
        std::thread::sleep(Duration::from_secs(5));
    });
}
fn capture_geometry(app: &AppHandle) -> Option<Geometry> {
    // A silent launch has not restored its saved bounds/maximized state yet.
    // Ignore resize events and exit-time saves until the first reveal.
    if !app
        .try_state::<NativeState>()?
        .geometry_initialized
        .load(Ordering::Relaxed)
    {
        return None;
    }
    let window = app.get_webview_window("main")?;
    if window.is_minimized().ok()? {
        return None;
    }
    let maximized = window.is_maximized().ok()?;
    if maximized || window.is_fullscreen().unwrap_or(false) {
        let native = app.try_state::<NativeState>()?;
        let cached = native.normal_geometry.lock().ok()?.clone();
        let mut geometry = match cached {
            Some(geometry) => geometry,
            None => native.storage.lock().ok()?.as_ref()?.geometry.clone()?,
        };
        geometry.maximized = maximized;
        return Some(geometry);
    }
    let position = window.outer_position().ok()?;
    let size = window.inner_size().ok()?;
    if size.width == 0 || size.height == 0 {
        return None;
    }
    let geometry = Geometry {
        x: position.x,
        y: position.y,
        width: size.width,
        height: size.height,
        maximized,
    };
    if let Some(native) = app.try_state::<NativeState>() {
        if let Ok(mut normal) = native.normal_geometry.lock() {
            *normal = Some(geometry.clone());
        }
    }
    Some(geometry)
}
fn persist_geometry(app: &AppHandle) {
    if let Some(geometry) = capture_geometry(app) {
        if let Some(native) = app.try_state::<NativeState>() {
            let result = native
                .storage
                .lock()
                .map_err(|_| lock_error())
                .and_then(|mut s| {
                    s.as_mut()
                        .ok_or_else(storage_error)?
                        .save_geometry(&geometry)
                });
            if let Err(e) = result {
                warn(app, format!("窗口位置未能保存：{e}"));
            }
        }
    }
}
fn defer_geometry_save(app: &AppHandle) {
    let Some(native) = app.try_state::<NativeState>() else {
        return;
    };
    native.geometry_revision.fetch_add(1, Ordering::Relaxed);
    if native.geometry_timer.swap(true, Ordering::Relaxed) {
        return;
    }
    let app = app.clone();
    // At most one debounce worker, regardless of the number of resize events.
    std::thread::spawn(move || loop {
        let Some(native) = app.try_state::<NativeState>() else {
            return;
        };
        let revision = native.geometry_revision.load(Ordering::Relaxed);
        std::thread::sleep(Duration::from_millis(650));
        let Some(native) = app.try_state::<NativeState>() else {
            return;
        };
        if native.quitting.load(Ordering::Relaxed) {
            return;
        }
        if native.geometry_revision.load(Ordering::Relaxed) != revision {
            continue;
        }
        let handle = app.clone();
        let result = app.run_on_main_thread(move || {
            handle
                .state::<NativeState>()
                .geometry_timer
                .store(false, Ordering::Relaxed);
            persist_geometry(&handle);
        });
        if result.is_err() {
            native.geometry_timer.store(false, Ordering::Relaxed);
        }
        return;
    });
}
fn restore_geometry(app: &AppHandle) {
    let Ok(window) = main_window(app) else { return };
    let monitors = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let area = m.work_area();
            MonitorBounds {
                x: area.position.x,
                y: area.position.y,
                width: area.size.width,
                height: area.size.height,
            }
        })
        .collect::<Vec<_>>();
    let current = app.try_state::<NativeState>().and_then(|native| {
        if !native.geometry_initialized.load(Ordering::Relaxed) { return None; }
        capture_geometry(app).or_else(|| native.normal_geometry.lock().ok()?.clone())
    });
    let saved = current.or_else(|| app.try_state::<NativeState>().and_then(|native| {
        native
            .storage
            .lock()
            .ok()
            .and_then(|s| s.as_ref().and_then(|s| s.geometry.clone()))
    }));
    let initial = saved.unwrap_or_else(|| {
        let p = window
            .outer_position()
            .unwrap_or(PhysicalPosition::new(0, 0));
        Geometry {
            x: p.x,
            y: p.y,
            width: 1440,
            height: 960,
            maximized: false,
        }
    });
    if let Some(geometry) = recover_geometry(&initial, &monitors) {
        let _ = window.set_min_size(Some(PhysicalSize::new(
            360.min(geometry.width),
            450.min(geometry.height),
        )));
        let _ = window.set_size(PhysicalSize::new(geometry.width, geometry.height));
        let _ = window.set_position(PhysicalPosition::new(geometry.x, geometry.y));
        if let Some(native) = app.try_state::<NativeState>() {
            if let Ok(mut normal) = native.normal_geometry.lock() {
                *normal = Some(Geometry { maximized: false, ..geometry.clone() });
            }
        }
        if geometry.maximized {
            let _ = window.maximize();
        }
    } else if !app.state::<NativeState>().geometry_initialized.load(Ordering::Relaxed) {
        let _ = window.center();
    }
    if let Some(native) = app.try_state::<NativeState>() {
        native.geometry_initialized.store(true, Ordering::Relaxed);
    }
    capture_geometry(app);
}
fn reveal(app: &AppHandle) -> Result<(), String> {
    let window = main_window(app)?;
    // Check monitors each time: a display can disappear while the app is hidden.
    if !window.is_maximized().unwrap_or(false) {
        restore_geometry(app);
    }
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}
#[cfg(target_os = "linux")]
fn tray_host_available() -> bool {
    // A successful AppIndicator creation does not imply a visible tray host.
    // Fail closed: keep a taskbar window if GNOME/Wayland has no tray extension.
    let result = (|| -> Result<bool, zbus::Error> {
        let connection = zbus::blocking::connection::Builder::session()?
            .method_timeout(Duration::from_secs(2))
            .build()?;
        let proxy = zbus::blocking::Proxy::new(
            &connection,
            "org.kde.StatusNotifierWatcher",
            "/StatusNotifierWatcher",
            "org.kde.StatusNotifierWatcher",
        )?;
        proxy.get_property::<bool>("IsStatusNotifierHostRegistered")
    })();
    result.unwrap_or(false)
}
#[cfg(not(target_os = "linux"))]
fn tray_host_available() -> bool {
    true
}

fn conceal(app: &AppHandle) -> Result<(), String> {
    persist_geometry(app);
    let window = main_window(app)?;
    let native = app.state::<NativeState>();
    if native.tray_available.load(Ordering::Relaxed) && !tray_host_available() {
        native.tray_available.store(false, Ordering::Relaxed);
        warn(
            app,
            "系统托盘宿主不可用，已保留任务栏窗口，避免隐藏后无法找回。".into(),
        );
    }
    if native.tray_available.load(Ordering::Relaxed) {
        window.hide().map_err(|e| e.to_string())
    } else {
        // Never hide the only way back into the app when tray initialization failed.
        window.minimize().map_err(|e| e.to_string())
    }
}
fn toggle(app: &AppHandle) -> Result<(), String> {
    let window = main_window(app)?;
    if window.is_visible().unwrap_or(false) && !window.is_minimized().unwrap_or(false) {
        conceal(app)
    } else {
        reveal(app)
    }
}
#[tauri::command]
fn show_main(app: AppHandle) -> Result<(), String> {
    reveal(&app)
}
#[tauri::command]
fn hide_main(app: AppHandle) -> Result<(), String> {
    conceal(&app)
}
#[tauri::command]
fn window_minimize(app: AppHandle) -> Result<(), String> {
    main_window(&app)?.minimize().map_err(|e| e.to_string())
}
#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> Result<(), String> {
    let window = main_window(&app)?;
    if window.is_maximized().map_err(|e| e.to_string())? {
        window.unmaximize().map_err(|e| e.to_string())
    } else {
        persist_geometry(&app);
        window.maximize().map_err(|e| e.to_string())
    }
}
#[tauri::command]
fn window_close(app: AppHandle) {
    let to_tray = app
        .state::<NativeState>()
        .storage
        .lock()
        .ok()
        .and_then(|s| s.as_ref().map(|s| s.settings.close_to_tray))
        .unwrap_or(false);
    if to_tray {
        if let Err(e) = conceal(&app) {
            warn(&app, format!("无法隐藏窗口：{e}"));
        }
    } else {
        request_quit(&app);
    }
}
#[tauri::command]
fn window_is_maximized(app: AppHandle) -> Result<bool, String> {
    main_window(&app)?.is_maximized().map_err(|e| e.to_string())
}
#[tauri::command]
fn quit_app(app: AppHandle) {
    persist_geometry(&app);
    app.state::<NativeState>()
        .quitting
        .store(true, Ordering::Relaxed);
    app.exit(0);
}
fn request_quit(app: &AppHandle) {
    let native = app.state::<NativeState>();
    if let Ok(mut last) = native.quit_requested.lock() {
        if last.is_some_and(|at| at.elapsed() < Duration::from_millis(500)) {
            return;
        }
        *last = Some(Instant::now());
    }
    // Only the frontend acknowledges exit after flushing pending saves and
    // resolving any unsaved-data confirmation. Repeated requests never force exit.
    if let Err(error) = app.emit("quit-requested", ()) {
        warn(app, format!("无法请求退出，请先确认修改已保存：{error}"));
    }
}

fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let show = MenuItem::with_id(app, "show", "显示TODO清单", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
    let add = MenuItem::with_id(app, "new", "记一件事…", true, None::<&str>)?;
    let separator = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, "quit", "退出TODO清单", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &hide, &add, &separator, &quit])?;
    let icon = tauri::image::Image::from_bytes(include_bytes!("../icons/32x32.png"))?;
    TrayIconBuilder::with_id("shixu-main")
        .tooltip("TODO清单 · 轻轻记下，慢慢完成")
        .icon(icon)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let result = match event.id.as_ref() {
                "show" => reveal(app),
                "hide" => conceal(app),
                "new" => reveal(app).and_then(|_| {
                    app.emit_to("main", "new-task", ())
                        .map_err(|e| e.to_string())
                }),
                "quit" => {
                    request_quit(app);
                    Ok(())
                }
                _ => Ok(()),
            };
            if let Err(e) = result {
                warn(app, format!("窗口操作失败：{e}"));
            }
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                if let Err(e) = toggle(tray.app_handle()) {
                    warn(tray.app_handle(), format!("窗口操作失败：{e}"));
                }
            }
        })
        .build(app)?;
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri::plugin::Builder::<tauri::Wry>::new("config-sync-lifecycle").on_event(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(sync) = app.try_state::<ConfigSync>() {
                    sync.close();
                }
            }
        }).build())
        .plugin(tauri_plugin_single_instance::init(|app, _, _| { if let Err(e) = reveal(app) { warn(app, e); } }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let mut warnings = Vec::new();
            let storage = match app.path().app_data_dir().map_err(|e| e.to_string()).and_then(Storage::open) {
                Ok(s) => Some(s),
                Err(e) => { warnings.push(format!("本地数据不可用，本次修改不会覆盖原文件：{e}")); None },
            };
            let initial_settings = storage.as_ref().map(|s| s.settings.clone()).unwrap_or_default();
            let initial_shortcut = initial_settings.global_shortcut.clone();
            app.manage(AiService::new(app.path().home_dir().map_err(|_| "无法定位 AI 配置的用户目录。")?));
            app.manage(NativeState { storage:Mutex::new(storage),warnings:Mutex::new(warnings),tray_available:AtomicBool::new(false),shortcut_available:AtomicBool::new(false),shortcut_registered:AtomicBool::new(false),startup_initialized:AtomicBool::new(false),start_at_login_available:AtomicBool::new(false),start_at_login_enabled:AtomicBool::new(false),active_shortcut:Mutex::new(None),settings_transaction:Mutex::new(()),geometry_initialized:AtomicBool::new(false),normal_geometry:Mutex::new(None),geometry_revision:AtomicU64::new(0),geometry_timer:AtomicBool::new(false),quit_requested:Mutex::new(None),quitting:AtomicBool::new(false),notification_available:AtomicBool::new(false) });
            let native = app.state::<NativeState>();
            match autostart::initialize(app.handle()) {
                Ok(()) => {
                    native.startup_initialized.store(true, Ordering::Relaxed);
                    refresh_startup(app.handle(), &native);
                },
                Err(error) => warn(app.handle(), format!("开机自启动接口不可用：{error}")),
            }
            if app.handle().plugin(tauri_plugin_notification::init()).is_ok() {
                let available = matches!(app.notification().permission_state(), Ok(PermissionState::Granted));
                native.notification_available.store(available, Ordering::Relaxed);
                if !available { warn(app.handle(), "系统通知权限不可用，仍会发送应用内提醒；退出TODO清单后不提醒。".into()); }
            } else { warn(app.handle(), "系统通知插件不可用，仍会发送应用内提醒；退出TODO清单后不提醒。".into()); }
            match app.handle().plugin(tauri_plugin_global_shortcut::Builder::new().with_handler(|app, shortcut, event| {
                if event.state() != ShortcutState::Pressed { return; }
                let active = app.state::<NativeState>().active_shortcut.lock().ok().and_then(|s| *s);
                if active.as_ref() == Some(shortcut) { if let Err(e) = toggle(app) { warn(app, format!("快捷键操作失败：{e}")); } }
            }).build()) {
                Ok(()) => {
                    native.shortcut_available.store(true,Ordering::Relaxed);
                    match parse_shortcut(&initial_shortcut).and_then(|s| app.global_shortcut().register(s).map(|_| s).map_err(|e| e.to_string())) {
                        Ok(shortcut) => { *native.active_shortcut.lock().map_err(|_| lock_error())? = Some(shortcut); native.shortcut_registered.store(true,Ordering::Relaxed); },
                        Err(e) => warn(app.handle(), format!("全局快捷键 {initial_shortcut} 未注册，可能已被占用。可在设置中更换，或从托盘与任务栏打开。({e})")),
                    }
                },
                Err(e) => warn(app.handle(), format!("当前桌面环境无法使用全局快捷键：{e}")),
            }
            match build_tray(app.handle()) {
                Ok(()) => {
                    let available = tray_host_available();
                    native.tray_available.store(available, Ordering::Relaxed);
                    if !available { warn(app.handle(), "当前桌面未检测到可用托盘宿主，关闭窗口将最小化到任务栏。".into()); }
                },
                Err(e) => warn(app.handle(), format!("托盘不可用，关闭窗口将改为最小化到任务栏，避免无法找回窗口。({e})")),
            }
            let show_initial = show_initial_window(initial_settings.silent_start, native.tray_available.load(Ordering::Relaxed));
            if initial_settings.silent_start && show_initial {
                warn(app.handle(), "静默启动需要可用的系统托盘；本次已显示主窗口，避免无法找回TODO清单。".into());
            }
            // maximize() can make a hidden native window visible. Defer all
            // geometry restoration until reveal when starting silently.
            if show_initial { restore_geometry(app.handle()); }
            refresh_window_boundary(app.handle());
            configure_webview(app.handle());
            start_reminder_worker(app.handle());
            let state_dir = app.path().app_data_dir().map(|dir| dir.join("config-sync")).map_err(|_| "SYNC_CONFIG".to_string());
            let sync = state_dir.clone().and_then(|dir| {
                ai_config_sync::start(ai_config_sync::SyncOptions {
                    app_id: "shixu-todo".into(), app_name: "TODO清单".into(), config_id: "preferences".into(),
                    label: "桌面偏好".into(), state_dir: dir, enabled_by_default: true,
                }, Arc::new(PreferencesAdapter(app.handle().clone())))
            });
            let ai_sync = state_dir.and_then(|dir| ai_config_sync::start(ai_config_sync::SyncOptions {
                app_id: "shixu-todo".into(), app_name: "TODO清单".into(), config_id: "ai".into(),
                label: "AI 服务配置（包含 API 密钥）".into(), state_dir: dir, enabled_by_default: false,
            }, Arc::new(AiAdapter(app.handle().clone()))));
            app.manage(ConfigSync { preferences: Mutex::new(sync), ai: Mutex::new(ai_sync) });
            if show_initial {
                if let Some(window) = app.get_webview_window("main") { window.show()?; }
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" { return; }
            let app = window.app_handle();
            let Some(native) = app.try_state::<NativeState>() else { return };
            match event {
                WindowEvent::CloseRequested { api, .. } if !native.quitting.load(Ordering::Relaxed) => {
                    api.prevent_close();
                    let to_tray = native.storage.lock().ok().and_then(|s| s.as_ref().map(|s| s.settings.close_to_tray)).unwrap_or(false);
                    if to_tray { if let Err(e) = conceal(app) { warn(app, format!("无法隐藏窗口：{e}")); } } else { request_quit(app); }
                },
                WindowEvent::Moved(_) => { capture_geometry(app); defer_geometry_save(app); },
                WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                    refresh_window_boundary(app);
                    capture_geometry(app);
                    defer_geometry_save(app);
                },
                _ => {},
            }
        })
        .invoke_handler(tauri::generate_handler![load_state,save_state,import_state,export_state,import_from_file,export_to_file,update_settings,config_sync,show_main,hide_main,window_minimize,window_toggle_maximize,window_close,window_is_maximized,quit_app,ai_get_config,ai_save_config,test_ai_config,ai_chat,preview_reminder_sound,window_toggle_devtools])
        .run(tauri::generate_context!())
        .expect("TODO清单启动失败：请检查系统 WebView 与桌面环境。");
}
