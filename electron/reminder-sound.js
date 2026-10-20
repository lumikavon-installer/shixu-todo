// Native, one-shot playback; all executable arguments come from fixed allowlists.
const { execFile } = require("node:child_process");
const path = require("node:path");
const SOUND_ERROR = "无法播放提醒声音，请检查系统音量与音频服务。";
const DEFAULT_SETTINGS = Object.freeze({ globalShortcut: "Alt+M", closeToTray: true, startAtLogin: false,
  reminderSoundEnabled: true, reminderSound: "system" });
function validateSound(sound) {
  if (!["system", "alarm", "gentle"].includes(sound)) throw new Error("提醒声音必须为 system、alarm 或 gentle。");
  return sound;
}
function normalizeSettings(input) {
  if (!input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some(key => !Object.hasOwn(DEFAULT_SETTINGS, key))) throw new Error("设置 JSON 格式无效");
  const next = { ...DEFAULT_SETTINGS, ...input };
  if (typeof next.globalShortcut !== "string" || !next.globalShortcut.trim() || next.globalShortcut.length > 64 || /[\u0000-\u001f\u007f]/.test(next.globalShortcut)) {
    throw new Error("全局快捷键不能为空，且不能超过 64 个字符");
  }
  for (const key of ["closeToTray", "startAtLogin", "reminderSoundEnabled"]) {
    if (typeof next[key] !== "boolean") throw new Error(`设置 JSON 格式无效：${key} 必须为布尔值`);
  }
  if (next.startAtLogin) throw new Error("当前版本暂不支持开机启动");
  validateSound(next.reminderSound);
  return next;
}
function playbackPlan(platform, sound, env = process.env) {
  validateSound(sound);
  if (platform === "win32") {
    const alias = { system: "SystemDefault", alarm: "SystemHand", gentle: "SystemAsterisk" }[sound];
    const script = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class ReminderAudio { [DllImport("winmm.dll", CharSet=CharSet.Unicode)] public static extern bool PlaySound(string sound, IntPtr module, uint flags); }'; if (-not [ReminderAudio]::PlaySound('${alias}', [IntPtr]::Zero, 65538)) { exit 1 }`;
    return [[path.win32.join(env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script]]];
  }
  if (platform === "darwin") return [["/usr/bin/afplay", [`/System/Library/Sounds/${{ system: "Glass", alarm: "Basso", gentle: "Ping" }[sound]}.aiff`]], ["/usr/bin/osascript", ["-e", "beep 1"]]];
  if (platform === "linux") {
    const event = { system: "bell", alarm: "alarm-clock-elapsed", gentle: "message-new-instant" }[sound];
    const file = `/usr/share/sounds/freedesktop/stereo/${event}.oga`;
    return [["canberra-gtk-play", ["--id", event]], ["paplay", [file]], ["pw-play", [file]]];
  }
  return [];
}
function createReminderSound({ platform = process.platform, run = execFile, env = process.env } = {}) {
  async function play(sound) {
    const plan = playbackPlan(platform, sound, env);
    for (const [program, args] of plan) {
      const result = await new Promise(resolve => {
        try { run(program, args, { windowsHide: true, timeout: 8000, maxBuffer: 4096 }, error => resolve(error)); }
        catch (error) { resolve(error); }
      });
      if (!result) return true; // Stop after first successful playback; no looping.
      if (result.killed || result.signal) break; // May have sounded before timeout; never replay.
    }
    throw new Error(SOUND_ERROR); // Never expose command output or environment paths.
  }
  async function forReminder(reminder, settings) {
    if (reminder.kind !== "schedule" || !settings.reminderSoundEnabled) return false;
    return play(settings.reminderSound);
  }
  return { play, forReminder };
}
module.exports = { DEFAULT_SETTINGS, SOUND_ERROR, validateSound, normalizeSettings, playbackPlan, createReminderSound };
