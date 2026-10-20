const { execFileSync } = require("node:child_process");

// Linux can create a Tray object without a desktop host displaying its icon.
// Fail open to a visible main window when the session cannot prove a tray exists.
function trayHostAvailable({ platform = process.platform, run = execFileSync } = {}) {
  if (platform !== "linux") return true;
  const probes = [
    ["gdbus", ["call", "--session", "--dest", "org.kde.StatusNotifierWatcher",
      "--object-path", "/StatusNotifierWatcher", "--method", "org.freedesktop.DBus.Properties.Get",
      "org.kde.StatusNotifierWatcher", "IsStatusNotifierHostRegistered"]],
    ["dbus-send", ["--session", "--print-reply", "--reply-timeout=1000", "--dest=org.kde.StatusNotifierWatcher",
      "/StatusNotifierWatcher", "org.freedesktop.DBus.Properties.Get",
      "string:org.kde.StatusNotifierWatcher", "string:IsStatusNotifierHostRegistered"]],
  ];
  for (const [program, args] of probes) {
    try {
      const result = run(program, args, { encoding: "utf8", timeout: 1500, maxBuffer: 8192,
        windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
      return /\btrue\b/.test(result);
    } catch { /* Try the other common D-Bus client when a probe is unavailable. */ }
  }
  return false;
}

module.exports = { trayHostAvailable };
