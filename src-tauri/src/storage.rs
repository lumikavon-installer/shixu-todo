//! Validated, versioned local persistence. No user-controlled string becomes a path.
//!
//! Imports commit immediately. Ordinary saves never replace unreadable data, and
//! recovery keeps original corrupt bytes before replacing a primary file.

use chrono::{DateTime, Local, NaiveDate, NaiveDateTime, TimeZone};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use tempfile::NamedTempFile;

pub const MAX_STATE_BYTES: usize = 5 * 1024 * 1024;
const MAX_PREFERENCES_BYTES: usize = 64 * 1024;
const CURRENT_VERSION: u32 = 2;
const MAX_CREATED_MS: u64 = 9_007_199_254_740_991;
const STATE_FILE: &str = "state.json";
const BACKUP_FILE: &str = "state.backup.json";
const MIGRATION_BACKUP_FILE: &str = "state.migration-v1.backup.json";
const SETTINGS_FILE: &str = "settings.json";
const GEOMETRY_FILE: &str = "geometry.json";

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ProjectColor {
    Blue,
    Green,
    Ochre,
    Gray,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Priority {
    Normal,
    High,
    Low,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Project {
    pub id: String,
    pub name: String,
    pub color: ProjectColor,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Task {
    pub id: String,
    pub title: String,
    pub project: String,
    pub priority: Priority,
    pub date: String,
    pub time: String,
    pub notes: String,
    pub done: bool,
    pub created: u64,
    #[serde(default)]
    pub completed_at: Option<String>,
    #[serde(default)]
    pub reminder_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Schedule {
    pub id: String,
    pub title: String,
    pub start: String,
    pub end: String,
    pub notes: String,
    #[serde(default)]
    pub reminder_minutes: Option<i64>,
    pub done: bool,
    pub created: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AppState {
    pub version: u32,
    pub projects: Vec<Project>,
    pub tasks: Vec<Task>,
    #[serde(default)]
    pub sample: bool,
    #[serde(default)]
    pub schedules: Vec<Schedule>,
}

// Separate v1 shapes reject v2 fields rather than silently discarding metadata.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyTask {
    id: String,
    title: String,
    project: String,
    priority: Priority,
    date: String,
    time: String,
    notes: String,
    done: bool,
    created: u64,
    #[serde(default)]
    completed_at: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LegacyState {
    version: u32,
    projects: Vec<Project>,
    tasks: Vec<LegacyTask>,
    #[serde(default)]
    sample: bool,
}

impl From<LegacyState> for AppState {
    fn from(state: LegacyState) -> Self {
        debug_assert_eq!(state.version, 1);
        Self {
            version: CURRENT_VERSION,
            projects: state.projects,
            tasks: state
                .tasks
                .into_iter()
                .map(|t| Task {
                    id: t.id,
                    title: t.title,
                    project: t.project,
                    priority: t.priority,
                    date: t.date,
                    time: t.time,
                    notes: t.notes,
                    done: t.done,
                    created: t.created,
                    completed_at: t.completed_at,
                    reminder_at: None,
                })
                .collect(),
            sample: state.sample,
            schedules: vec![],
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields, default)]
pub struct Settings {
    pub global_shortcut: String,
    pub close_to_tray: bool,
    pub start_at_login: bool,
    pub silent_start: bool,
    pub reminder_sound_enabled: bool,
    pub reminder_sound: String,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            global_shortcut: "Alt+M".to_owned(),
            close_to_tray: true,
            start_at_login: false,
            silent_start: false,
            reminder_sound_enabled: true,
            reminder_sound: "system".into(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Geometry {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

pub struct Storage {
    dir: PathBuf,
    pub state: Option<AppState>,
    pub settings: Settings,
    pub geometry: Option<Geometry>,
    pub warnings: Vec<String>,
    pub write_blocked: bool,
}

impl Storage {
    pub fn open(dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&dir).map_err(|e| format!("无法创建应用数据目录：{e}"))?;
        if !dir.is_dir() {
            return Err("应用数据路径不是文件夹".into());
        }
        let mut storage = Self {
            dir,
            state: None,
            settings: Settings::default(),
            geometry: None,
            warnings: Vec::new(),
            write_blocked: false,
        };
        storage.load_state();
        storage.load_preferences();
        Ok(storage)
    }

    fn path(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    fn load_state(&mut self) {
        let primary = read_state(&self.path(STATE_FILE));
        let backup = read_state(&self.path(BACKUP_FILE));
        match primary {
            Ok(Some((state, _))) => {
                self.state = Some(state);
                if let Err(error) = backup {
                    if error.starts_with("不支持的任务数据版本") {
                        self.write_blocked = true;
                    }
                    self.warnings.push(format!("无法读取任务备份：{error}"));
                }
            }
            Ok(None) => match backup {
                Ok(None) => {}
                Ok(Some((state, migrated))) => {
                    self.recover_backup(state, migrated, "任务主文件缺失")
                }
                Err(error) => {
                    self.write_blocked = true;
                    self.warnings.push(format!("任务主文件缺失，且备份无法读取。为保护数据，已暂停普通保存；请导入有效备份进行恢复。{error}"));
                }
            },
            Err(primary_error) if primary_error.starts_with("不支持的任务数据版本") => {
                self.write_blocked = true;
                self.warnings.push(format!(
                    "{primary_error}。该数据版本不受当前应用支持，未使用旧备份覆盖。"
                ));
            }
            Err(primary_error) => match backup {
                Ok(Some((state, migrated))) => self.recover_backup(
                    state,
                    migrated,
                    &format!("无法读取任务主文件：{primary_error}"),
                ),
                backup_result => {
                    self.write_blocked = true;
                    let detail = match backup_result {
                        Err(error) => format!("备份也无法读取：{error}"),
                        _ => "未找到有效备份。".to_owned(),
                    };
                    self.warnings.push(format!("无法载入任务数据：{primary_error}。{detail} 为保护数据，已暂停普通保存；请导入有效任务数据进行恢复。原始文件未被修改。"));
                }
            },
        }
    }

    fn recover_backup(&mut self, state: AppState, migrated: bool, reason: &str) {
        let result = (|| {
            preserve_existing(&self.path(STATE_FILE), &self.path("state.corrupt.json"))?;
            // Recovery of v1 copies its original bytes; migration still occurs
            // only in memory until the first explicit save.
            let bytes = if migrated {
                read_file(&self.path(BACKUP_FILE), MAX_STATE_BYTES)?.ok_or("任务备份已被删除")?
            } else {
                state_bytes(&state)?
            };
            atomic_write(&self.path(STATE_FILE), &bytes)
        })();
        self.state = Some(state);
        match result {
            Ok(()) => self.warnings.push(format!(
                "{reason}。已从有效备份恢复任务；无法读取的原始主文件已另行保留。"
            )),
            Err(error) => {
                self.write_blocked = true;
                self.warnings.push(format!("{reason}。已载入有效备份，但无法安全恢复主文件：{error}。恢复成功前，普通保存已暂停。"));
            }
        }
    }

    fn load_preferences(&mut self) {
        match read_file(&self.path(SETTINGS_FILE), MAX_PREFERENCES_BYTES) {
            Ok(Some(bytes)) => match parse_settings(&bytes) {
                Ok(settings) => self.settings = settings,
                Err(error) => self
                    .warnings
                    .push(format!("无法载入设置，已使用安全默认值。{error}")),
            },
            Ok(None) => {}
            Err(error) => self
                .warnings
                .push(format!("无法读取设置，已使用安全默认值。{error}")),
        }
        match read_file(&self.path(GEOMETRY_FILE), MAX_PREFERENCES_BYTES) {
            Ok(Some(bytes)) => match parse_geometry(&bytes) {
                Ok(geometry) => self.geometry = Some(geometry),
                Err(error) => self.warnings.push(format!("已忽略无效的窗口位置。{error}")),
            },
            Ok(None) => {}
            Err(error) => self
                .warnings
                .push(format!("无法读取保存的窗口位置。{error}")),
        }
    }

    pub fn save_state(&mut self, state: AppState) -> Result<(), String> {
        if self.write_blocked {
            return Err("为保护无法读取的数据，已暂停任务保存。请导入有效备份进行恢复。".into());
        }
        let bytes = state_bytes(&state)?;
        // Detect corruption or another writer after startup rather than clobbering it.
        let on_disk = read_state(&self.path(STATE_FILE))?;
        if on_disk.as_ref().map(|(state, _)| state) != self.state.as_ref() {
            return Err("任务数据已被其他程序修改。请重新打开应用后再保存。".into());
        }
        if let Err(error) = read_state(&self.path(BACKUP_FILE)) {
            if error.starts_with("不支持的任务数据版本") {
                return Err(error);
            }
        }
        if on_disk.as_ref().is_some_and(|(_, migrated)| *migrated) {
            preserve_existing(&self.path(STATE_FILE), &self.path(MIGRATION_BACKUP_FILE))?;
        }
        if let Some(previous) = &self.state {
            let previous_bytes = state_bytes(previous)?;
            atomic_write(&self.path(BACKUP_FILE), &previous_bytes)?;
        }
        atomic_write(&self.path(STATE_FILE), &bytes)?;
        self.state = Some(state);
        Ok(())
    }

    /// Parse and validate completely before touching disk. A successful import
    /// is already saved; callers must not perform a second ordinary save.
    pub fn import_json(&mut self, json: &str) -> Result<AppState, String> {
        let (state, _) = parse_state(json.as_bytes())?;
        let bytes = state_bytes(&state)?;
        let backup = read_state(&self.path(BACKUP_FILE));
        if let Err(error) = &backup {
            if error.starts_with("不支持的任务数据版本") {
                return Err(error.clone());
            }
        }
        let previous = match read_state(&self.path(STATE_FILE)) {
            Ok(Some((previous, migrated))) => {
                if migrated {
                    preserve_existing(&self.path(STATE_FILE), &self.path(MIGRATION_BACKUP_FILE))?;
                }
                Some(previous)
            }
            Ok(None) => None,
            Err(error) if error.starts_with("不支持的任务数据版本") => return Err(error),
            Err(_) => {
                preserve_existing(&self.path(STATE_FILE), &self.path("state.corrupt.json"))?;
                None
            }
        };
        if backup.is_err() {
            preserve_existing(
                &self.path(BACKUP_FILE),
                &self.path("state.backup.corrupt.json"),
            )?;
        }
        if let Some(previous) = previous {
            atomic_write(&self.path(BACKUP_FILE), &state_bytes(&previous)?)?;
        }
        atomic_write(&self.path(STATE_FILE), &bytes)?;
        self.state = Some(state.clone());
        self.write_blocked = false;
        Ok(state)
    }

    pub fn export_json(&self) -> Result<String, String> {
        let empty;
        let state = match self.state.as_ref() {
            Some(state) => state,
            None if !self.write_blocked => {
                empty = AppState {
                    version: CURRENT_VERSION,
                    projects: vec![
                        Project {
                            id: "design".into(),
                            name: "产品设计".into(),
                            color: ProjectColor::Blue,
                        },
                        Project {
                            id: "work".into(),
                            name: "工作计划".into(),
                            color: ProjectColor::Green,
                        },
                        Project {
                            id: "life".into(),
                            name: "日常生活".into(),
                            color: ProjectColor::Ochre,
                        },
                    ],
                    tasks: vec![],
                    schedules: vec![],
                    sample: false,
                };
                &empty
            }
            None => return Err("任务数据尚未恢复，无法导出".into()),
        };
        String::from_utf8(state_bytes(state)?).map_err(|e| format!("无法编码任务数据：{e}"))
    }

    pub fn save_settings(&mut self, settings: &Settings) -> Result<(), String> {
        validate_settings(settings)?;
        let path = self.path(SETTINGS_FILE);
        match read_file(&path, MAX_PREFERENCES_BYTES) {
            Ok(Some(bytes)) if parse_settings(&bytes).is_err() => {
                preserve_existing(&path, &self.path("settings.corrupt.json"))?;
            }
            Err(_) => preserve_existing(&path, &self.path("settings.corrupt.json"))?,
            _ => {}
        }
        let bytes =
            serde_json::to_vec_pretty(settings).map_err(|e| format!("无法序列化设置：{e}"))?;
        atomic_write(&path, &bytes)?;
        self.settings = settings.clone();
        Ok(())
    }

    pub fn save_geometry(&mut self, geometry: &Geometry) -> Result<(), String> {
        validate_geometry(geometry)?;
        let path = self.path(GEOMETRY_FILE);
        match read_file(&path, MAX_PREFERENCES_BYTES) {
            Ok(Some(bytes)) if parse_geometry(&bytes).is_err() => {
                preserve_existing(&path, &self.path("geometry.corrupt.json"))?;
            }
            Err(_) => preserve_existing(&path, &self.path("geometry.corrupt.json"))?,
            _ => {}
        }
        let bytes =
            serde_json::to_vec_pretty(geometry).map_err(|e| format!("无法序列化窗口位置：{e}"))?;
        atomic_write(&path, &bytes)?;
        self.geometry = Some(geometry.clone());
        Ok(())
    }
}

pub fn validate_state(state: &AppState) -> Result<(), String> {
    validate_state_fields(state)?;
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| format!("无法序列化任务数据：{e}"))?;
    if bytes.len() > MAX_STATE_BYTES {
        return Err("任务数据超过 5 MiB 大小限制".into());
    }
    Ok(())
}

fn validate_state_fields(state: &AppState) -> Result<(), String> {
    if state.version != CURRENT_VERSION {
        return Err(format!(
            "不支持的任务数据版本 {}，当前写入版本为 2",
            state.version
        ));
    }
    if state.projects.is_empty() || state.projects.len() > 100 {
        return Err("任务数据必须包含 1 至 100 个项目".into());
    }
    if state.tasks.len() > 10_000 {
        return Err("任务数量超过 10000 条限制".into());
    }
    if state.schedules.len() > 10_000 {
        return Err("日程数量超过 10000 条限制".into());
    }
    let mut projects = HashSet::with_capacity(state.projects.len());
    for project in &state.projects {
        validate_id(&project.id)?;
        if !projects.insert(project.id.as_str()) {
            return Err("项目 ID 重复".into());
        }
        validate_short_text(&project.name, 24, "项目名称")?;
    }
    let mut tasks = HashSet::with_capacity(state.tasks.len());
    for task in &state.tasks {
        validate_id(&task.id)?;
        if !tasks.insert(task.id.as_str()) {
            return Err("任务 ID 重复".into());
        }
        validate_short_text(&task.title, 120, "任务标题")?;
        if !projects.contains(task.project.as_str()) {
            return Err("任务引用的项目不存在".into());
        }
        if task.notes.encode_utf16().count() > 2000 {
            return Err("任务备注超过 2000 个字符".into());
        }
        if !task.date.is_empty() {
            validate_date(&task.date)?;
        }
        if !task.time.is_empty() {
            if task.date.is_empty() {
                return Err("设置任务时间前必须先设置日期".into());
            }
            validate_time(&task.time)?;
        }
        if task.created > MAX_CREATED_MS {
            return Err("任务创建时间超出支持范围".into());
        }
        if let Some(completed) = &task.completed_at {
            validate_timestamp(completed)?;
        }
        if let Some(reminder) = &task.reminder_at {
            validate_timestamp(reminder)
                .map_err(|_| "提醒时间必须为带时区的有效 RFC3339 时间戳".to_owned())?;
        }
    }
    let mut schedules = HashSet::with_capacity(state.schedules.len());
    for schedule in &state.schedules {
        validate_id(&schedule.id)?;
        if !schedules.insert(schedule.id.as_str()) {
            return Err("日程 ID 重复".into());
        }
        validate_short_text(&schedule.title, 120, "日程标题")?;
        validate_local_datetime(&schedule.start)?;
        validate_local_datetime(&schedule.end)?;
        if schedule.end <= schedule.start {
            return Err("日程结束时间必须晚于开始时间".into());
        }
        if schedule.notes.encode_utf16().count() > 2000 {
            return Err("日程备注超过 2000 个字符".into());
        }
        if schedule.created > MAX_CREATED_MS {
            return Err("日程创建时间超出支持范围".into());
        }
        if schedule
            .reminder_minutes
            .is_some_and(|m| !(0..=10080).contains(&m))
        {
            return Err("日程提醒分钟数必须为 0 至 10080 的整数或 null".into());
        }
    }
    Ok(())
}

fn validate_id(id: &str) -> Result<(), String> {
    if trim_js(id).is_empty() || id.encode_utf16().count() > 128 || id.chars().any(char::is_control)
    {
        return Err("ID 不能为空、不能超过 128 个字符，也不能包含控制字符".into());
    }
    Ok(())
}

fn validate_short_text(value: &str, max: usize, label: &str) -> Result<(), String> {
    let length = value.encode_utf16().count();
    if trim_js(value).is_empty() || length > max {
        return Err(format!("{label}不能为空白，且不能超过 {max} 个字符"));
    }
    Ok(())
}

// Match ECMAScript String.trim(), including BOM but excluding U+0085.
fn trim_js(value: &str) -> &str {
    value.trim_matches(|c: char| matches!(c, '\u{0009}'..='\u{000d}' | '\u{0020}' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}'))
}

fn validate_date(value: &str) -> Result<(), String> {
    let b = value.as_bytes();
    if b.len() != 10
        || b[4] != b'-'
        || b[7] != b'-'
        || !b
            .iter()
            .enumerate()
            .all(|(i, b)| i == 4 || i == 7 || b.is_ascii_digit())
        || &value[..4] < "1000"
        || NaiveDate::parse_from_str(value, "%Y-%m-%d").is_err()
    {
        return Err("任务日期必须为有效的 YYYY-MM-DD 格式，年份范围为 1000 至 9999".into());
    }
    Ok(())
}

fn validate_time(value: &str) -> Result<(), String> {
    let b = value.as_bytes();
    if b.len() != 5
        || b[2] != b':'
        || ![0, 1, 3, 4].iter().all(|&i| b[i].is_ascii_digit())
        || &value[..2] > "23"
        || &value[3..] > "59"
    {
        return Err("任务时间必须为 HH:mm 格式，范围为 00:00 至 23:59".into());
    }
    Ok(())
}

fn validate_timestamp(value: &str) -> Result<(), String> {
    let b = value.as_bytes();
    let invalid = || "完成时间必须为有效的 RFC3339 时间戳".to_owned();
    if b.len() < 20 || b.len() > 64 || !b.is_ascii() {
        return Err(invalid());
    }
    if validate_date(&value[..10]).is_err()
        || !matches!(b[10], b'T' | b't')
        || validate_time(&value[11..16]).is_err()
        || b[16] != b':'
        || !b[17].is_ascii_digit()
        || !b[18].is_ascii_digit()
        || &value[17..19] > "59"
    {
        return Err(invalid());
    }
    let mut offset = 19;
    if b.get(offset) == Some(&b'.') {
        offset += 1;
        let fraction_start = offset;
        while b.get(offset).is_some_and(u8::is_ascii_digit) {
            offset += 1;
        }
        if fraction_start == offset {
            return Err(invalid());
        }
    }
    let suffix = &b[offset..];
    let valid_suffix = matches!(suffix, [b'Z'] | [b'z'])
        || (suffix.len() == 6
            && matches!(suffix[0], b'+' | b'-')
            && suffix[3] == b':'
            && [1, 2, 4, 5].iter().all(|&i| suffix[i].is_ascii_digit()));
    if !valid_suffix || DateTime::parse_from_rfc3339(value).is_err() {
        return Err(invalid());
    }
    Ok(())
}

fn validate_local_datetime(value: &str) -> Result<(), String> {
    let b = value.as_bytes();
    if b.len() != 16
        || !b.is_ascii()
        || b[10] != b'T'
        || validate_date(&value[..10]).is_err()
        || validate_time(&value[11..]).is_err()
    {
        return Err("日程时间必须为有效的本地 YYYY-MM-DDTHH:mm".into());
    }
    let local = NaiveDateTime::parse_from_str(value, "%Y-%m-%dT%H:%M")
        .map_err(|_| "日程时间必须为有效的本地 YYYY-MM-DDTHH:mm".to_owned())?;
    if Local.from_local_datetime(&local).earliest().is_none() {
        return Err("该本地时间因夏令时切换不存在，请选择其他时间".into());
    }
    Ok(())
}

pub fn validate_settings(settings: &Settings) -> Result<(), String> {
    crate::reminder_sound::validate_sound(&settings.reminder_sound)?;
    if trim_js(&settings.global_shortcut).is_empty()
        || settings.global_shortcut.encode_utf16().count() > 64
        || settings.global_shortcut.chars().any(char::is_control)
    {
        return Err("全局快捷键不能为空，且不能超过 64 个字符".into());
    }
    Ok(())
}

fn validate_geometry(geometry: &Geometry) -> Result<(), String> {
    if !(320..=16_384).contains(&geometry.width) || !(240..=16_384).contains(&geometry.height) {
        return Err("保存的窗口尺寸超出支持范围".into());
    }
    Ok(())
}

fn state_bytes(state: &AppState) -> Result<Vec<u8>, String> {
    validate_state_fields(state)?;
    let bytes = serde_json::to_vec_pretty(state).map_err(|e| format!("无法序列化任务数据：{e}"))?;
    if bytes.len() > MAX_STATE_BYTES {
        return Err("任务数据超过 5 MiB 大小限制".into());
    }
    Ok(bytes)
}

fn parse_state(bytes: &[u8]) -> Result<(AppState, bool), String> {
    if bytes.len() > MAX_STATE_BYTES {
        return Err("任务数据超过 5 MiB 大小限制".into());
    }
    // Inspect version before rejecting unknown future fields, so startup never
    // mistakes a newer format for corruption and rolls it back automatically.
    #[derive(Deserialize)]
    struct VersionHeader {
        version: u64,
    }
    let header: VersionHeader =
        serde_json::from_slice(bytes).map_err(|e| format!("任务 JSON 格式无效：{e}"))?;
    if header.version != 1 && header.version != u64::from(CURRENT_VERSION) {
        return Err(format!(
            "不支持的任务数据版本 {}，当前支持版本 1 和 2",
            header.version
        ));
    }
    let migrated = header.version == 1;
    let state: AppState = if migrated {
        let legacy: LegacyState =
            serde_json::from_slice(bytes).map_err(|e| format!("任务 JSON 格式无效：{e}"))?;
        legacy.into()
    } else {
        serde_json::from_slice(bytes).map_err(|e| format!("任务 JSON 格式无效：{e}"))?
    };
    validate_state(&state)?;
    Ok((state, migrated))
}

fn parse_settings(bytes: &[u8]) -> Result<Settings, String> {
    let settings = serde_json::from_slice(bytes).map_err(|e| format!("设置 JSON 格式无效：{e}"))?;
    validate_settings(&settings)?;
    Ok(settings)
}

fn parse_geometry(bytes: &[u8]) -> Result<Geometry, String> {
    let geometry =
        serde_json::from_slice(bytes).map_err(|e| format!("窗口位置 JSON 格式无效：{e}"))?;
    validate_geometry(&geometry)?;
    Ok(geometry)
}

fn read_state(path: &Path) -> Result<Option<(AppState, bool)>, String> {
    read_file(path, MAX_STATE_BYTES)?
        .map(|bytes| parse_state(&bytes))
        .transpose()
}

fn read_file(path: &Path, limit: usize) -> Result<Option<Vec<u8>>, String> {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("无法检查 {}：{e}", display_name(path))),
    };
    if !metadata.file_type().is_file() {
        return Err(format!(
            "{} 必须为普通文件，不能是链接或文件夹",
            display_name(path)
        ));
    }
    if metadata.len() > limit as u64 {
        return Err(format!("{} 超过文件大小限制", display_name(path)));
    }
    let file = File::open(path).map_err(|e| format!("无法打开 {}：{e}", display_name(path)))?;
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("无法读取 {}：{e}", display_name(path)))?;
    if bytes.len() > limit {
        return Err(format!("{} 超过文件大小限制", display_name(path)));
    }
    Ok(Some(bytes))
}

fn display_name(path: &Path) -> String {
    path.file_name()
        .unwrap_or_default()
        .to_string_lossy()
        .into_owned()
}

fn atomic_write(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let dir = path.parent().ok_or("存储文件缺少上级文件夹")?;
    match fs::symlink_metadata(path) {
        Ok(metadata) if !metadata.file_type().is_file() => {
            return Err(format!(
                "为保护数据，不能替换非普通文件 {}",
                display_name(path)
            ));
        }
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("无法检查 {}：{e}", display_name(path))),
    }
    let mut temp = NamedTempFile::new_in(dir).map_err(|e| format!("无法创建临时存储文件：{e}"))?;
    temp.write_all(bytes)
        .map_err(|e| format!("无法写入临时存储文件：{e}"))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| format!("无法将临时存储文件同步到磁盘：{e}"))?;
    temp.persist(path)
        .map_err(|e| format!("无法原子替换 {}：{}", display_name(path), e.error))?;
    sync_directory(dir)
}

/// Preserve raw bytes without a size-dependent allocation. An existing different
/// quarantine is never overwritten: the user must archive it before retrying.
fn preserve_existing(source: &Path, quarantine: &Path) -> Result<(), String> {
    let metadata = match fs::symlink_metadata(source) {
        Ok(metadata) => metadata,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("无法检查损坏的数据：{e}")),
    };
    if !metadata.file_type().is_file() {
        return Err("无法保留不是普通文件的数据路径".into());
    }
    match fs::symlink_metadata(quarantine) {
        Ok(metadata) => {
            if !metadata.file_type().is_file() {
                return Err("恢复存档不是普通文件".into());
            }
            if files_equal(source, quarantine)? {
                return Ok(());
            }
            return Err(format!(
                "{} 已保留另一份数据。请先手动归档该文件，再重新导入。",
                display_name(quarantine)
            ));
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("无法检查恢复存档：{e}")),
    }
    let dir = source.parent().ok_or("存储文件缺少上级文件夹")?;
    let mut temp = NamedTempFile::new_in(dir).map_err(|e| format!("无法创建恢复存档：{e}"))?;
    let mut original =
        File::open(source).map_err(|e| format!("无法读取需要保留的损坏数据：{e}"))?;
    std::io::copy(&mut original, &mut temp).map_err(|e| format!("无法保留损坏数据：{e}"))?;
    temp.as_file()
        .sync_all()
        .map_err(|e| format!("无法将恢复存档同步到磁盘：{e}"))?;
    temp.persist_noclobber(quarantine)
        .map_err(|e| format!("无法保留恢复存档：{}", e.error))?;
    sync_directory(dir)
}

fn files_equal(a: &Path, b: &Path) -> Result<bool, String> {
    let mut a = File::open(a).map_err(|e| format!("无法比较恢复存档：{e}"))?;
    let mut b = File::open(b).map_err(|e| format!("无法比较恢复存档：{e}"))?;
    if a.metadata()
        .map_err(|e| format!("无法比较恢复存档：{e}"))?
        .len()
        != b.metadata()
            .map_err(|e| format!("无法比较恢复存档：{e}"))?
            .len()
    {
        return Ok(false);
    }
    let mut left = [0u8; 8192];
    let mut right = [0u8; 8192];
    loop {
        let count = a
            .read(&mut left)
            .map_err(|e| format!("无法比较恢复存档：{e}"))?;
        if count == 0 {
            return Ok(true);
        }
        b.read_exact(&mut right[..count])
            .map_err(|e| format!("无法比较恢复存档：{e}"))?;
        if left[..count] != right[..count] {
            return Ok(false);
        }
    }
}

#[cfg(unix)]
fn sync_directory(dir: &Path) -> Result<(), String> {
    File::open(dir)
        .and_then(|file| file.sync_all())
        .map_err(|e| format!("无法将存储目录同步到磁盘：{e}"))
}

#[cfg(not(unix))]
fn sync_directory(_dir: &Path) -> Result<(), String> {
    // File contents are synced before the platform's atomic replacement. Opening
    // directories as ordinary files is unsupported on Windows.
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use tempfile::tempdir;

    fn valid() -> AppState {
        AppState {
            version: CURRENT_VERSION,
            projects: vec![Project {
                id: "inbox".into(),
                name: "收件箱".into(),
                color: ProjectColor::Blue,
            }],
            tasks: vec![Task {
                id: "task-1".into(),
                title: "第一件事".into(),
                project: "inbox".into(),
                priority: Priority::Normal,
                date: "2024-02-29".into(),
                time: "09:05".into(),
                notes: "正文\n第二行".into(),
                done: false,
                created: 1_700_000_000_000,
                completed_at: None,
                reminder_at: None,
            }],
            sample: false,
            schedules: vec![],
        }
    }
    fn value() -> Value {
        serde_json::to_value(valid()).unwrap()
    }
    fn legacy_value() -> Value {
        let mut input = value();
        input["version"] = json!(1);
        input.as_object_mut().unwrap().remove("schedules");
        input["tasks"][0]
            .as_object_mut()
            .unwrap()
            .remove("reminderAt");
        input
    }
    fn valid_schedule() -> Schedule {
        Schedule {
            id: "schedule-1".into(),
            title: "讨论设计".into(),
            start: "2026-10-14T09:00".into(),
            end: "2026-10-14T10:00".into(),
            notes: "保留备注\n第二行".into(),
            reminder_minutes: Some(15),
            done: false,
            created: 1234,
        }
    }
    fn encoded(state: &AppState) -> String {
        serde_json::to_string(state).unwrap()
    }
    fn rejects(mutator: impl FnOnce(&mut Value)) {
        let mut input = value();
        mutator(&mut input);
        assert!(
            parse_state(input.to_string().as_bytes()).is_err(),
            "unexpectedly accepted {input}"
        );
    }

    #[test]
    fn fresh_directory_round_trip_and_previous_backup() {
        let dir = tempdir().unwrap();
        let mut storage = Storage::open(dir.path().join("nested/data")).unwrap();
        assert!(storage.state.is_none());
        assert!(!storage.write_blocked);
        assert!(storage.warnings.is_empty());
        let empty = parse_state(storage.export_json().unwrap().as_bytes())
            .unwrap()
            .0;
        assert_eq!(empty.projects.len(), 3);
        assert!(empty.tasks.is_empty());
        assert!(storage.state.is_none());
        assert_eq!(fs::read_dir(&storage.dir).unwrap().count(), 0);
        let first = valid();
        storage.save_state(first.clone()).unwrap();
        let mut second = first.clone();
        second.tasks[0].title = "更新".into();
        storage.save_state(second.clone()).unwrap();
        assert_eq!(
            read_state(&storage.path(BACKUP_FILE)).unwrap().unwrap().0,
            first
        );
        let reopened = Storage::open(storage.dir.clone()).unwrap();
        assert_eq!(reopened.state, Some(second.clone()));
        assert_eq!(
            parse_state(reopened.export_json().unwrap().as_bytes())
                .unwrap()
                .0,
            second
        );
    }

    #[test]
    fn original_reference_v1_import_preserves_all_metadata_and_outputs_v2() {
        let original = include_str!("../../tests/fixtures/reference-seed-v1.json");
        let (migrated, did_migrate) = parse_state(original.as_bytes()).unwrap();
        assert!(did_migrate);
        assert_eq!(migrated.version, 2);
        assert_eq!(migrated.tasks.len(), 12);
        assert!(migrated.schedules.is_empty());
        let mut result = serde_json::to_value(&migrated).unwrap();
        result["version"] = json!(1);
        result.as_object_mut().unwrap().remove("schedules");
        for task in result["tasks"].as_array_mut().unwrap() {
            assert_eq!(task["reminderAt"], Value::Null);
            task.as_object_mut().unwrap().remove("reminderAt");
        }
        assert_eq!(result, serde_json::from_str::<Value>(original).unwrap());
        let dir = tempdir().unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert_eq!(storage.import_json(original).unwrap(), migrated);
        assert_eq!(
            parse_state(storage.export_json().unwrap().as_bytes()).unwrap(),
            (migrated, false)
        );
    }

    #[test]
    fn v1_load_is_memory_only_and_first_save_preserves_original_raw_forever() {
        let dir = tempdir().unwrap();
        let original = serde_json::to_vec_pretty(&legacy_value()).unwrap();
        fs::write(dir.path().join(STATE_FILE), &original).unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert_eq!(storage.state, Some(valid()));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        assert_eq!(fs::read(dir.path().join(STATE_FILE)).unwrap(), original);
        let mut changed = valid();
        changed.tasks[0].reminder_at = Some("2026-10-14T08:00:00+08:00".into());
        changed.schedules.push(valid_schedule());
        storage.save_state(changed.clone()).unwrap();
        assert_eq!(
            fs::read(dir.path().join(MIGRATION_BACKUP_FILE)).unwrap(),
            original
        );
        assert_eq!(
            Storage::open(dir.path().to_owned()).unwrap().state,
            Some(changed.clone())
        );
        storage.save_state(valid()).unwrap();
        storage.import_json(&encoded(&changed)).unwrap();
        assert_eq!(
            fs::read(dir.path().join(MIGRATION_BACKUP_FILE)).unwrap(),
            original
        );
    }

    #[test]
    fn v1_import_replacement_also_preserves_original_raw() {
        let dir = tempdir().unwrap();
        let original = serde_json::to_vec_pretty(&legacy_value()).unwrap();
        fs::write(dir.path().join(STATE_FILE), &original).unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        let mut changed = valid();
        changed.tasks[0].title = "导入的新任务".into();
        storage.import_json(&encoded(&changed)).unwrap();
        assert_eq!(
            fs::read(dir.path().join(MIGRATION_BACKUP_FILE)).unwrap(),
            original
        );
    }

    #[test]
    fn migration_backup_failure_and_save_failure_do_not_replace_v1_and_retry_succeeds() {
        for blocked_file in [MIGRATION_BACKUP_FILE, BACKUP_FILE] {
            let dir = tempdir().unwrap();
            let original = serde_json::to_vec_pretty(&legacy_value()).unwrap();
            fs::write(dir.path().join(STATE_FILE), &original).unwrap();
            let mut storage = Storage::open(dir.path().to_owned()).unwrap();
            fs::create_dir(dir.path().join(blocked_file)).unwrap();
            assert!(storage.save_state(valid()).is_err());
            assert_eq!(fs::read(dir.path().join(STATE_FILE)).unwrap(), original);
            assert_eq!(storage.state, Some(valid()));
            fs::remove_dir(dir.path().join(blocked_file)).unwrap();
            storage.save_state(valid()).unwrap();
            assert_eq!(
                fs::read(dir.path().join(MIGRATION_BACKUP_FILE)).unwrap(),
                original
            );
        }
    }

    #[test]
    fn migration_backup_never_clobbers_different_original() {
        let dir = tempdir().unwrap();
        let original = legacy_value().to_string();
        fs::write(dir.path().join(STATE_FILE), original.as_bytes()).unwrap();
        fs::write(dir.path().join(MIGRATION_BACKUP_FILE), b"older original").unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert!(storage.save_state(valid()).is_err());
        assert!(storage.import_json(&encoded(&valid())).is_err());
        assert_eq!(
            fs::read(dir.path().join(STATE_FILE)).unwrap(),
            original.as_bytes()
        );
        assert_eq!(
            fs::read(dir.path().join(MIGRATION_BACKUP_FILE)).unwrap(),
            b"older original"
        );
    }

    #[test]
    fn recovered_v1_backup_keeps_raw_format_until_first_save() {
        let dir = tempdir().unwrap();
        let original = serde_json::to_vec_pretty(&legacy_value()).unwrap();
        fs::write(dir.path().join(BACKUP_FILE), &original).unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert_eq!(storage.state, Some(valid()));
        assert_eq!(fs::read(dir.path().join(STATE_FILE)).unwrap(), original);
        assert!(!dir.path().join(MIGRATION_BACKUP_FILE).exists());
        storage.save_state(valid()).unwrap();
        assert_eq!(
            fs::read(dir.path().join(MIGRATION_BACKUP_FILE)).unwrap(),
            original
        );
    }

    #[test]
    fn v2_schedule_and_task_reminder_round_trip_and_duplicates_are_strict() {
        let mut state = valid();
        state.tasks[0].reminder_at = Some("2026-10-14T08:00:00Z".into());
        state.schedules.push(valid_schedule());
        assert_eq!(
            parse_state(encoded(&state).as_bytes()).unwrap(),
            (state.clone(), false)
        );
        for original in [
            "\"reminderAt\":\"2026-10-14T08:00:00Z\"",
            "\"reminderMinutes\":15",
        ] {
            let duplicate =
                encoded(&state).replacen(original, &format!("{original},{original}"), 1);
            assert!(parse_state(duplicate.as_bytes()).is_err());
        }
        let duplicate_null = encoded(&valid()).replacen(
            "\"reminderAt\":null",
            "\"reminderAt\":null,\"reminderAt\":null",
            1,
        );
        assert!(parse_state(duplicate_null.as_bytes()).is_err());
        state.schedules[0].reminder_minutes = None;
        let duplicate_null = encoded(&state).replacen(
            "\"reminderMinutes\":null",
            "\"reminderMinutes\":null,\"reminder\\u004dinutes\":null",
            1,
        );
        assert!(parse_state(duplicate_null.as_bytes()).is_err());
        let mut input = legacy_value();
        input["schedules"] = json!([]);
        assert!(parse_state(input.to_string().as_bytes()).is_err());
        let mut input = legacy_value();
        input["tasks"][0]["reminderAt"] = Value::Null;
        assert!(parse_state(input.to_string().as_bytes()).is_err());
    }

    #[test]
    fn schedule_count_utf16_and_byte_limits_are_preserved() {
        let mut state = valid();
        state.schedules = (0..10001)
            .map(|i| Schedule {
                id: format!("s{i}"),
                ..valid_schedule()
            })
            .collect();
        assert!(validate_state(&state).is_err());
        state.schedules = vec![valid_schedule()];
        state.schedules[0].title = "🙂".repeat(60);
        state.schedules[0].notes = "🙂".repeat(1000);
        assert!(validate_state(&state).is_ok());
        state.schedules[0].title.push('🙂');
        assert!(validate_state(&state).is_err());
        state.schedules[0].title = "日程".into();
        state.schedules[0].notes.push('🙂');
        assert!(validate_state(&state).is_err());
        state.schedules = (0..1000)
            .map(|i| Schedule {
                id: format!("s{i}"),
                notes: "中".repeat(2000),
                ..valid_schedule()
            })
            .collect();
        assert!(validate_state(&state).is_err());
    }

    #[test]
    fn future_primary_and_backup_cannot_be_overwritten_even_by_import() {
        let future = br#"{"version":3,"newStructure":{"important":"keep me"}}"#;
        for future_file in [STATE_FILE, BACKUP_FILE] {
            let dir = tempdir().unwrap();
            fs::write(dir.path().join(STATE_FILE), encoded(&valid())).unwrap();
            fs::write(dir.path().join(future_file), future).unwrap();
            let mut storage = Storage::open(dir.path().to_owned()).unwrap();
            assert!(storage.save_state(valid()).is_err());
            assert!(storage.import_json(&encoded(&valid())).is_err());
            assert_eq!(fs::read(dir.path().join(future_file)).unwrap(), future);
        }
    }

    #[test]
    fn future_version_larger_than_u32_never_triggers_backup_recovery() {
        let dir = tempdir().unwrap();
        let future = br#"{"version":4294967296,"future":true}"#;
        fs::write(dir.path().join(STATE_FILE), future).unwrap();
        fs::write(dir.path().join(BACKUP_FILE), encoded(&valid())).unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert!(storage.write_blocked);
        assert!(storage.state.is_none());
        assert!(storage.import_json(&encoded(&valid())).is_err());
        assert_eq!(fs::read(dir.path().join(STATE_FILE)).unwrap(), future);
    }

    #[test]
    fn unknown_unversioned_and_v0_schemas_are_rejected() {
        for explicit in [false, true] {
            let mut input = value();
            if explicit {
                input["version"] = json!(0);
            } else {
                input.as_object_mut().unwrap().remove("version");
            }
            assert!(parse_state(input.to_string().as_bytes()).is_err());
        }
    }

    #[test]
    fn shared_browser_and_native_validator_fixtures() {
        let fixtures: Value =
            serde_json::from_str(include_str!("../../tests/fixtures/validator-parity.json"))
                .unwrap();
        for case in fixtures["cases"].as_array().unwrap() {
            let outcome = parse_state(case["state"].to_string().as_bytes());
            assert_eq!(
                outcome.is_ok(),
                case["valid"].as_bool().unwrap(),
                "fixture {}: {:?}",
                case["name"],
                outcome
            );
        }
    }

    #[test]
    fn shared_browser_and_native_raw_json_fixtures() {
        let fixtures: Value = serde_json::from_str(include_str!(
            "../../tests/fixtures/validator-raw-parity.json"
        ))
        .unwrap();
        for case in fixtures["cases"].as_array().unwrap() {
            let outcome = parse_state(case["text"].as_str().unwrap().as_bytes());
            assert_eq!(
                outcome.is_ok(),
                case["valid"].as_bool().unwrap(),
                "raw JSON fixture {}: {:?}",
                case["name"],
                outcome
            );
        }
    }

    #[test]
    fn compatible_optional_fields_default_without_erasing_other_fields() {
        let mut input = value();
        input.as_object_mut().unwrap().remove("sample");
        input["tasks"][0]
            .as_object_mut()
            .unwrap()
            .remove("completedAt");
        assert_eq!(
            parse_state(input.to_string().as_bytes()).unwrap().0,
            valid()
        );
    }

    #[test]
    fn rejects_future_schema_unknown_fields_duplicates_and_wrong_types() {
        rejects(|v| v["version"] = json!(3));
        rejects(|v| v["version"] = json!(-1));
        rejects(|v| v["unexpected"] = json!(true));
        rejects(|v| v["projects"][0]["unexpected"] = json!(true));
        rejects(|v| v["tasks"][0]["unexpected"] = json!(true));
        rejects(|v| v["tasks"][0]["done"] = json!("false"));
        rejects(|v| v["tasks"][0]["created"] = json!(-1));
        rejects(|v| v["tasks"][0]["created"] = json!(0.5));
        rejects(|v| v["projects"][0]["color"] = json!("red"));
        rejects(|v| v["tasks"][0]["priority"] = json!("urgent"));
        let duplicate =
            encoded(&valid()).replacen("\"version\":2", "\"version\":2,\"version\":2", 1);
        assert!(parse_state(duplicate.as_bytes()).is_err());
    }

    #[test]
    fn rejects_invalid_ids_references_and_text_bounds() {
        rejects(|v| v["projects"] = json!([]));
        rejects(|v| {
            let item = v["projects"][0].clone();
            v["projects"].as_array_mut().unwrap().push(item);
        });
        rejects(|v| {
            let item = v["tasks"][0].clone();
            v["tasks"].as_array_mut().unwrap().push(item);
        });
        rejects(|v| v["tasks"][0]["project"] = json!("missing"));
        rejects(|v| v["tasks"][0]["project"] = json!(""));
        rejects(|v| v["tasks"][0]["id"] = json!(""));
        rejects(|v| v["tasks"][0]["id"] = json!("x".repeat(129)));
        rejects(|v| v["tasks"][0]["title"] = json!(" \n "));
        rejects(|v| v["tasks"][0]["title"] = json!("字".repeat(121)));
        rejects(|v| v["projects"][0]["name"] = json!("字".repeat(25)));
        rejects(|v| v["tasks"][0]["notes"] = json!("字".repeat(2001)));
        rejects(|v| v["tasks"][0]["created"] = json!(MAX_CREATED_MS + 1));
    }

    #[test]
    fn length_bounds_match_javascript_utf16_units() {
        let mut state = valid();
        state.tasks[0].title = "🙂".repeat(60);
        state.tasks[0].notes = "🙂".repeat(1000);
        state.projects[0].name = "🙂".repeat(12);
        assert!(validate_state(&state).is_ok());
        state.tasks[0].title.push('🙂');
        assert!(validate_state(&state).is_err());
        state.tasks[0].title = "普通标题".into();
        state.tasks[0].notes.push('🙂');
        assert!(validate_state(&state).is_err());
    }

    #[test]
    fn validates_calendar_dates_and_clock_values_exactly() {
        for date in [
            "2023-02-29",
            "1900-02-29",
            "2024-04-31",
            "2024-00-01",
            "2024-13-01",
            "2024-1-01",
            "0999-01-01",
            "2024-01-01T00:00:00Z",
            "２０２４-01-01",
        ] {
            rejects(|v| v["tasks"][0]["date"] = json!(date));
        }
        for time in ["24:00", "23:60", "9:00", "09:0", "09:00:00", "ab:cd"] {
            rejects(|v| v["tasks"][0]["time"] = json!(time));
        }
        rejects(|v| v["tasks"][0]["date"] = json!(""));
        for date in ["1000-01-01", "2000-02-29", "9999-12-31"] {
            assert!(validate_date(date).is_ok());
        }
        for time in ["00:00", "23:59"] {
            assert!(validate_time(time).is_ok());
        }
    }

    #[test]
    fn completion_timestamps_are_strict_and_not_just_date_prefixes() {
        for stamp in [
            "2024-02-29T23:59:59Z",
            "2024-02-29T23:59:59.123Z",
            "2024-02-29T23:59:59+08:00",
        ] {
            assert!(validate_timestamp(stamp).is_ok(), "{stamp}");
        }
        for stamp in [
            "",
            "2024-02-29",
            "2024-02-29 23:59:59Z",
            "2023-02-29T23:59:59Z",
            "2024-02-29T24:00:00Z",
            "2024-02-29T23:59:59",
            "2024-02-29T23:59:59.Z",
            "2024-02-29T23:59:59+0800",
            "2024-02-29T23:59:59Zjunk",
        ] {
            assert!(validate_timestamp(stamp).is_err(), "{stamp}");
        }
    }

    #[test]
    fn strings_remain_data_and_cannot_control_storage_paths() {
        let dir = tempdir().unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        let mut state = valid();
        state.tasks[0].id = "../../elsewhere".into();
        state.tasks[0].title = "<script>alert('x')</script>".into();
        state.tasks[0].notes = "${HOME}; rm -rf /; ../settings.json".into();
        storage.save_state(state.clone()).unwrap();
        assert_eq!(
            Storage::open(dir.path().to_owned()).unwrap().state,
            Some(state)
        );
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn corrupt_primary_recovers_backup_and_preserves_raw_original() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(STATE_FILE), b"broken primary").unwrap();
        fs::write(dir.path().join(BACKUP_FILE), encoded(&valid())).unwrap();
        let storage = Storage::open(dir.path().to_owned()).unwrap();
        assert_eq!(storage.state, Some(valid()));
        assert!(!storage.write_blocked);
        assert!(!storage.warnings.is_empty());
        assert_eq!(
            fs::read(dir.path().join("state.corrupt.json")).unwrap(),
            b"broken primary"
        );
        assert_eq!(
            read_state(&dir.path().join(STATE_FILE)).unwrap().unwrap().0,
            valid()
        );
    }

    #[test]
    fn future_primary_is_never_automatically_rolled_back() {
        let dir = tempdir().unwrap();
        let future = br#"{"version":3,"newStructure":{"important":"keep me"}}"#;
        fs::write(dir.path().join(STATE_FILE), future).unwrap();
        fs::write(dir.path().join(BACKUP_FILE), encoded(&valid())).unwrap();
        let storage = Storage::open(dir.path().to_owned()).unwrap();
        assert!(storage.write_blocked);
        assert!(storage.state.is_none());
        assert_eq!(fs::read(dir.path().join(STATE_FILE)).unwrap(), future);
    }

    #[test]
    fn missing_primary_recovers_backup() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(BACKUP_FILE), encoded(&valid())).unwrap();
        let storage = Storage::open(dir.path().to_owned()).unwrap();
        assert_eq!(storage.state, Some(valid()));
        assert!(!storage.write_blocked);
        assert!(dir.path().join(STATE_FILE).is_file());
    }

    #[test]
    fn both_corrupt_are_protected_until_explicit_valid_import() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(STATE_FILE), b"bad primary").unwrap();
        fs::write(dir.path().join(BACKUP_FILE), b"bad backup").unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert!(storage.write_blocked);
        assert!(storage.state.is_none());
        assert!(storage.export_json().is_err());
        assert!(storage.save_state(valid()).is_err());
        assert!(storage.import_json("{}").is_err());
        assert_eq!(
            fs::read(dir.path().join(STATE_FILE)).unwrap(),
            b"bad primary"
        );
        assert_eq!(storage.import_json(&encoded(&valid())).unwrap(), valid());
        assert!(!storage.write_blocked);
        assert_eq!(storage.state, Some(valid()));
        assert_eq!(
            fs::read(dir.path().join("state.corrupt.json")).unwrap(),
            b"bad primary"
        );
        assert_eq!(
            fs::read(dir.path().join("state.backup.corrupt.json")).unwrap(),
            b"bad backup"
        );
        storage.save_state(valid()).unwrap();
        assert_eq!(
            read_state(&dir.path().join(BACKUP_FILE))
                .unwrap()
                .unwrap()
                .0,
            valid()
        );
    }

    #[test]
    fn failed_save_and_invalid_import_do_not_change_cached_or_primary_state() {
        let dir = tempdir().unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        storage.save_state(valid()).unwrap();
        let original = fs::read(dir.path().join(STATE_FILE)).unwrap();
        let mut changed = valid();
        changed.tasks[0].title = "different".into();
        fs::create_dir(dir.path().join(BACKUP_FILE)).unwrap();
        assert!(storage.save_state(changed).is_err());
        assert_eq!(storage.state, Some(valid()));
        assert_eq!(fs::read(dir.path().join(STATE_FILE)).unwrap(), original);
        assert!(storage.import_json("not json").is_err());
        assert_eq!(storage.state, Some(valid()));
    }

    #[test]
    fn detects_external_changes_and_does_not_replace_them() {
        let dir = tempdir().unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        storage.save_state(valid()).unwrap();
        fs::write(dir.path().join(STATE_FILE), b"new corruption").unwrap();
        assert!(storage.save_state(valid()).is_err());
        assert_eq!(storage.state, Some(valid()));
        assert_eq!(
            fs::read(dir.path().join(STATE_FILE)).unwrap(),
            b"new corruption"
        );
    }

    #[test]
    fn recovery_never_clobbers_an_existing_different_quarantine() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(STATE_FILE), b"new broken data").unwrap();
        fs::write(dir.path().join("state.corrupt.json"), b"older broken data").unwrap();
        fs::write(dir.path().join(BACKUP_FILE), encoded(&valid())).unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert!(storage.write_blocked);
        assert_eq!(storage.state, Some(valid()));
        assert!(storage.import_json(&encoded(&valid())).is_err());
        assert_eq!(
            fs::read(dir.path().join("state.corrupt.json")).unwrap(),
            b"older broken data"
        );
        assert_eq!(
            fs::read(dir.path().join(STATE_FILE)).unwrap(),
            b"new broken data"
        );
    }

    #[test]
    fn task_project_counts_and_serialized_size_are_bounded() {
        let mut state = valid();
        let project = state.projects[0].clone();
        state.projects = (0..101)
            .map(|i| Project {
                id: format!("p{i}"),
                ..project.clone()
            })
            .collect();
        assert!(validate_state(&state).is_err());
        let mut state = valid();
        let task = state.tasks[0].clone();
        state.tasks = (0..10001)
            .map(|i| Task {
                id: format!("t{i}"),
                ..task.clone()
            })
            .collect();
        assert!(validate_state(&state).is_err());
        state.tasks.truncate(10000);
        for task in &mut state.tasks {
            task.notes = "字".repeat(2000);
        }
        assert!(validate_state(&state).is_err());
        assert!(parse_state(&vec![b' '; MAX_STATE_BYTES + 1]).is_err());
    }

    #[test]
    fn settings_and_geometry_validate_round_trip_and_preserve_invalid_files() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join(SETTINGS_FILE), b"broken settings").unwrap();
        fs::write(dir.path().join(GEOMETRY_FILE), b"broken geometry").unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert_eq!(storage.settings, Settings::default());
        assert!(storage.geometry.is_none());
        assert_eq!(storage.warnings.len(), 2);
        let settings = Settings {
            global_shortcut: "Control+Shift+M".into(),
            close_to_tray: false,
            ..Settings::default()
        };
        let geometry = Geometry {
            x: -1200,
            y: 40,
            width: 1200,
            height: 800,
            maximized: true,
        };
        storage.save_settings(&settings).unwrap();
        storage.save_geometry(&geometry).unwrap();
        let reopened = Storage::open(dir.path().to_owned()).unwrap();
        assert_eq!(reopened.settings, settings);
        assert_eq!(reopened.geometry, Some(geometry));
        assert_eq!(
            fs::read(dir.path().join("settings.corrupt.json")).unwrap(),
            b"broken settings"
        );
        let startup_settings = Settings {
            start_at_login: true,
            silent_start: true,
            ..settings.clone()
        };
        storage.save_settings(&startup_settings).unwrap();
        assert_eq!(Storage::open(dir.path().to_owned()).unwrap().settings, startup_settings);
        assert!(parse_settings(br#"{"globalShortcut":"Alt+M","unexpected":true}"#).is_err());
        assert!(
            parse_geometry(br#"{"x":0,"y":0,"width":0,"height":800,"maximized":false}"#).is_err()
        );
    }

    #[test]
    fn startup_settings_default_for_legacy_files_and_require_booleans() {
        for raw in [br#"{}"#.as_slice(), br#"{"globalShortcut":"Alt+M","closeToTray":true,"startAtLogin":false}"#] {
            let settings = parse_settings(raw).unwrap();
            assert!(!settings.start_at_login);
            assert!(!settings.silent_start);
        }
        for raw in [
            br#"{"startAtLogin":"true"}"#.as_slice(),
            br#"{"silentStart":1}"#,
            br#"{"silentStart":null}"#,
        ] {
            assert!(parse_settings(raw).is_err());
        }
        let settings = parse_settings(br#"{"startAtLogin":true,"silentStart":true}"#).unwrap();
        let json = serde_json::to_value(&settings).unwrap();
        assert_eq!(json["startAtLogin"], true);
        assert_eq!(json["silentStart"], true);
    }

    #[test]
    fn reminder_sound_settings_defaults_validation_and_atomic_commit() {
        let legacy = br#"{"globalShortcut":"Alt+M","closeToTray":false,"startAtLogin":false}"#;
        let settings = parse_settings(legacy).unwrap();
        assert!(settings.reminder_sound_enabled);
        assert_eq!(settings.reminder_sound, "system");
        assert!(!settings.close_to_tray);
        let dir = tempdir().unwrap();
        let mut storage = Storage::open(dir.path().into()).unwrap();
        for sound in ["system", "alarm", "gentle"] {
            let next = Settings { reminder_sound_enabled: false, reminder_sound: sound.into(), ..settings.clone() };
            storage.save_settings(&next).unwrap();
            assert_eq!(Storage::open(dir.path().into()).unwrap().settings, next);
        }
        let previous = storage.settings.clone();
        let bytes = fs::read(dir.path().join(SETTINGS_FILE)).unwrap();
        assert!(storage.save_settings(&Settings { reminder_sound: "../../bad".into(), ..previous.clone() }).is_err());
        assert_eq!(storage.settings, previous);
        assert_eq!(fs::read(dir.path().join(SETTINGS_FILE)).unwrap(), bytes);
        for raw in [br#"{"reminderSound":null}"#.as_slice(), br#"{"reminderSoundEnabled":"true"}"#, br#"{"reminderSound":"unknown"}"#] {
            assert!(parse_settings(raw).is_err());
        }
        fs::remove_file(dir.path().join(SETTINGS_FILE)).unwrap();
        fs::create_dir(dir.path().join(SETTINGS_FILE)).unwrap();
        assert!(storage.save_settings(&Settings::default()).is_err());
        assert_eq!(storage.settings, previous);
    }

    #[test]
    fn directory_creation_failure_is_fatal() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("not-a-directory"), b"x").unwrap();
        assert!(Storage::open(dir.path().join("not-a-directory/child")).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlink_storage_files_without_touching_target() {
        use std::os::unix::fs::symlink;
        let dir = tempdir().unwrap();
        let target = dir.path().join("outside.json");
        fs::write(&target, b"outside data").unwrap();
        symlink(&target, dir.path().join(STATE_FILE)).unwrap();
        let mut storage = Storage::open(dir.path().to_owned()).unwrap();
        assert!(storage.write_blocked);
        assert!(storage.import_json(&encoded(&valid())).is_err());
        assert_eq!(fs::read(target).unwrap(), b"outside data");
    }
}
