import {
  STORAGE_KEY,
  SETTINGS_KEY,
  BACKUP_KEY,
  MIGRATION_BACKUP_KEY,
  CURRENT_VERSION,
  normalizeState,
  parseState,
  clone,
} from "./model.js";
export const DEFAULT_SETTINGS = {
  globalShortcut: "Alt+M",
  closeToTray: true,
  startAtLogin: false,
  silentStart: false,
  reminderSoundEnabled: true,
  reminderSound: "system",
};
export function isNative() {
  return (
    Boolean(window.__TAURI_INTERNALS__) ||
    Boolean(window.electronAPI && typeof window.electronAPI.invoke === "function")
  );
}
function isElectron() {
  return Boolean(window.electronAPI && typeof window.electronAPI.invoke === "function");
}
function isFutureVersion(raw) {
  if (raw === null) return false;
  try {
    return JSON.parse(raw)?.version > CURRENT_VERSION;
  } catch {
    return false;
  }
}
export class Persistence {
  constructor() {
    this.native = isNative();
    this.expectedRaw = null;
    this.writable = true;
    this.raw = null;
    this.nativeRevision = 0;
  }
  async invoke(command, args) {
    if (isElectron()) return window.electronAPI.invoke(command, args);
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke(command, args);
  }
  async load() {
    if (this.native) {
      const loaded = await this.invoke("load_state");
      const revision = loaded.revision ?? loaded.runtime.revision;
      return {
        ...loaded,
        revision: Number.isSafeInteger(revision) && revision >= 0 ? revision : this.nativeRevision,
        state: loaded.state ? normalizeState(loaded.state) : null,
      };
    }
    let state = null,
      warnings = [],
      settings = { ...DEFAULT_SETTINGS };
    try {
      this.expectedRaw = localStorage.getItem(STORAGE_KEY);
      this.raw = this.expectedRaw;
      if (this.raw !== null) state = parseState(this.raw);
    } catch (error) {
      this.writable = false;
      warnings.push(
        `本地记录无法读取。原始数据已保留，写入已暂停。${error.message}`,
      );
    }
    try {
      const stored = JSON.parse(localStorage.getItem(SETTINGS_KEY) || "null");
      if (
        stored &&
        typeof stored.globalShortcut === "string" &&
        typeof stored.closeToTray === "boolean"
      )
        settings = {
          ...DEFAULT_SETTINGS,
          globalShortcut: stored.globalShortcut,
          closeToTray: stored.closeToTray,
          reminderSoundEnabled: typeof stored.reminderSoundEnabled === "boolean" ? stored.reminderSoundEnabled : true,
          reminderSound: ["system", "alarm", "gentle"].includes(stored.reminderSound) ? stored.reminderSound : "system",
        };
    } catch {
      warnings.push("偏好设置无法读取，暂时使用默认设置。");
    }
    return {
      state,
      settings,
      runtime: {
        trayAvailable: false,
        shortcutRegistered: false,
        storageWritable: this.writable,
        warnings,
      },
    };
  }
  async save(state, { imported = false } = {}) {
    const candidate = normalizeState(state);
    if (!this.writable && !imported)
      throw new Error(
        "原始数据无法读取，已暂停写入。请先导出原始记录，再导入有效备份恢复。",
      );
    if (this.native) {
      const expectedRevision = this.nativeRevision;
      const result = imported
        ? await this.invoke("import_state", { json: JSON.stringify(candidate), expectedRevision })
        : await this.invoke("save_state", { state: candidate, expectedRevision });
      this.nativeRevision = Math.max(this.nativeRevision, Number.isSafeInteger(result?.revision) ? result.revision : expectedRevision + 1);
      this.writable = true;
      return candidate;
    }
    const current = localStorage.getItem(STORAGE_KEY);
    if (current !== this.expectedRaw)
      throw new Error(
        "另一个窗口已经更新了记录，请关闭编辑并刷新后重试，避免覆盖新内容。",
      );
    if (isFutureVersion(current))
      throw new Error("未知未来版本不会覆盖现有记录，请使用支持该版本的应用。");
    const raw = JSON.stringify(candidate);
    // Write the preserved copy first. If quota is insufficient, the current data
    // remains untouched. A storage set is atomic in a single browser context.
    if (imported && isFutureVersion(localStorage.getItem(BACKUP_KEY)))
      throw new Error("未知未来版本备份不会被覆盖。");
    if (current !== null && this.writable && JSON.parse(current).version === 1) {
      const preserved = localStorage.getItem(MIGRATION_BACKUP_KEY);
      if (preserved !== null && preserved !== current)
        throw new Error("迁移备份已保留另一份数据，请先归档后重试。");
      if (preserved === null) localStorage.setItem(MIGRATION_BACKUP_KEY, current);
    }
    if (imported && current !== null) {
      localStorage.setItem(BACKUP_KEY, current);
    }
    localStorage.setItem(STORAGE_KEY, raw);
    this.expectedRaw = raw;
    this.raw = raw;
    this.writable = true;
    return candidate;
  }
  acceptNative(loaded) {
    // Install only when the caller atomically accepts the matching state snapshot.
    if (Number.isSafeInteger(loaded.revision) && loaded.revision >= 0) this.nativeRevision = loaded.revision;
    this.writable = loaded.runtime.storageWritable !== false;
  }
  acceptExternal(raw) {
    const state = raw === null ? null : parseState(raw);
    this.expectedRaw = raw;
    this.raw = raw;
    this.writable = true;
    return state;
  }
  async saveSettings(settings) {
    if (this.native) return this.invoke("update_settings", { settings });
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
    return clone(settings);
  }
  async listen(name, callback) {
    if (!this.native) return () => {};
    if (isElectron()) return window.electronAPI.on(name, callback);
    const { listen } = await import("@tauri-apps/api/event");
    return listen(name, callback);
  }
}
export function downloadJSON(text, name) {
  const url = URL.createObjectURL(
    new Blob([text], { type: "application/json;charset=utf-8" }),
  );
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
