//! One-shot native sound only. No renderer, data paths, shell input or looping.
use crate::storage::Settings;

pub const SOUND_ERROR: &str = "无法播放提醒声音，请检查系统音量与音频服务。";

pub fn validate_sound(sound: &str) -> Result<(), String> {
    if matches!(sound, "system" | "alarm" | "gentle") { Ok(()) }
    else { Err("提醒声音必须为 system、alarm 或 gentle。".into()) }
}

pub fn for_reminder(kind: &str, settings: &Settings, play: impl FnOnce(&str) -> Result<(), String>) -> Result<(), String> {
    if kind == "schedule" && settings.reminder_sound_enabled {
        validate_sound(&settings.reminder_sound)?;
        play(&settings.reminder_sound)?;
    }
    Ok(())
}

pub fn play(sound: &str) -> Result<(), String> {
    validate_sound(sound)?;
    platform_play(sound)
}

#[cfg(target_os = "windows")]
fn platform_play(sound: &str) -> Result<(), String> {
    #[link(name = "winmm")]
    unsafe extern "system" {
        fn PlaySoundW(sound: *const u16, module: *mut std::ffi::c_void, flags: u32) -> i32;
    }
    let alias = match sound { "alarm" => "SystemHand", "gentle" => "SystemAsterisk", _ => "SystemDefault" };
    let alias: Vec<u16> = alias.encode_utf16().chain(Some(0)).collect();
    // SND_ALIAS | SND_NODEFAULT, synchronous, exactly once (no SND_LOOP).
    // SAFETY: NUL-terminated fixed alias remains alive until playback returns.
    let ok = unsafe { PlaySoundW(alias.as_ptr(), std::ptr::null_mut(), 0x10000 | 0x0002) };
    if ok != 0 { Ok(()) } else { Err(SOUND_ERROR.into()) }
}

#[cfg(not(target_os = "windows"))]
fn run_once(program: &str, args: &[&str]) -> Result<bool, String> {
    use std::{process::{Command, Stdio}, time::{Duration, Instant}};
    let Ok(mut child) = Command::new(program).args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn() else { return Ok(false) };
    let start = Instant::now();
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status.success()),
            Ok(None) if start.elapsed() < Duration::from_secs(8) => std::thread::sleep(Duration::from_millis(25)),
            _ => {
                let _ = child.kill(); let _ = child.wait();
                // Do not retry after timeout: playback may already have occurred.
                return Err(SOUND_ERROR.into());
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn platform_play(sound: &str) -> Result<(), String> {
    let file = match sound { "alarm" => "/System/Library/Sounds/Basso.aiff", "gentle" => "/System/Library/Sounds/Ping.aiff", _ => "/System/Library/Sounds/Glass.aiff" };
    if run_once("/usr/bin/afplay", &[file])? || run_once("/usr/bin/osascript", &["-e", "beep 1"])? { Ok(()) }
    else { Err(SOUND_ERROR.into()) }
}

#[cfg(target_os = "linux")]
fn platform_play(sound: &str) -> Result<(), String> {
    let event = match sound { "alarm" => "alarm-clock-elapsed", "gentle" => "message-new-instant", _ => "bell" };
    if run_once("canberra-gtk-play", &["--id", event])? { return Ok(()) }
    // Common freedesktop theme; systems without libcanberra may have PulseAudio/PipeWire.
    let file = match sound {
        "alarm" => "/usr/share/sounds/freedesktop/stereo/alarm-clock-elapsed.oga",
        "gentle" => "/usr/share/sounds/freedesktop/stereo/message-new-instant.oga",
        _ => "/usr/share/sounds/freedesktop/stereo/bell.oga",
    };
    if run_once("paplay", &[file])? || run_once("pw-play", &[file])? { Ok(()) }
    else { Err(SOUND_ERROR.into()) }
}

#[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
fn platform_play(_sound: &str) -> Result<(), String> { Err(SOUND_ERROR.into()) }

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reminder_sound_uses_current_settings_once_and_only_for_schedules() {
        let mut settings = Settings::default();
        let mut played = Vec::new();
        for kind in ["task", "schedule", "other"] {
            for_reminder(kind, &settings, |s| { played.push(s.to_owned()); Ok(()) }).unwrap();
        }
        settings.reminder_sound = "gentle".into();
        for_reminder("schedule", &settings, |s| { played.push(s.to_owned()); Ok(()) }).unwrap();
        settings.reminder_sound_enabled = false;
        for_reminder("schedule", &settings, |_| panic!("muted")).unwrap();
        assert_eq!(played, ["system", "gentle"]);
    }
    #[test]
    fn invalid_preview_never_reaches_platform_and_failure_is_not_retried() {
        assert!(play("; bad/path").is_err());
        let mut calls = 0;
        assert!(for_reminder("schedule", &Settings::default(), |_| { calls += 1; Err(SOUND_ERROR.into()) }).is_err());
        assert_eq!(calls, 1);
    }
    #[test]
    fn durable_ledger_also_deduplicates_sound() {
        use chrono::{Local, TimeZone};
        let dir = tempfile::tempdir().unwrap();
        let state = serde_json::from_value(serde_json::json!({"version":2,"projects":[{"id":"p","name":"P","color":"blue"}],"tasks":[],"schedules":[{"id":"s","title":"S","start":"2026-10-14T11:00","end":"2026-10-14T12:00","notes":"","done":false,"created":1,"reminderMinutes":0}]})).unwrap();
        let now = Local.with_ymd_and_hms(2026, 10, 14, 11, 0, 0).earliest().unwrap().timestamp_millis();
        let mut calls = 0;
        for _ in 0..2 {
            let mut scheduler = crate::reminders::Scheduler::open(dir.path().into()).unwrap();
            scheduler.tick(&state, now, |r| for_reminder(&r.kind, &Settings::default(), |_| { calls += 1; Ok(()) })).unwrap();
        }
        assert_eq!(calls, 1);
    }
}
