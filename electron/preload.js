// Preload bridge: exposes a minimal, channel-allowlisted API to the renderer.
const { contextBridge, ipcRenderer } = require("electron");

const INVOKE_CHANNELS = new Set([
  "load_state",
  "save_state",
  "import_state",
  "export_state",
  "import_from_file",
  "export_to_file",
  "update_settings",
  "config_sync",
  "preview_reminder_sound",
  "show_main",
  "hide_main",
  "window_minimize",
  "window_toggle_maximize",
  "window_is_maximized",
  "window_toggle_devtools",
  "ai_get_config",
  "ai_save_config",
  "test_ai_config",
  "ai_chat",
  "window_close",
  "quit_app",
]);

const EVENT_CHANNELS = new Set(["new-task", "quit-requested", "native-warning", "reminder", "state-changed", "settings-changed"]);

contextBridge.exposeInMainWorld("electronAPI", {
  invoke: (command, args) => {
    if (!INVOKE_CHANNELS.has(command)) {
      return Promise.reject(new Error(`不支持的桌面调用：${command}`));
    }
    return ipcRenderer.invoke(command, args || {});
  },
  on: (event, callback) => {
    if (!EVENT_CHANNELS.has(event)) return () => {};
    const listener = (_e, payload) => {
      try {
        callback({ payload });
      } catch {}
    };
    ipcRenderer.on(event, listener);
    return () => ipcRenderer.removeListener(event, listener);
  },
});
