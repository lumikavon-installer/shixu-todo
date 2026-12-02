// System login registration stays in the main process; no renderer paths or commands.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const LOGIN_NAME = "com.shixu.todo";

function desktopArgument(value) {
  if (/[\u0000-\u001f\u007f]/.test(value)) throw new Error("启动路径包含不支持的字符");
  // Desktop-entry string escaping is applied before Exec's quoted-argument parsing.
  const quoted = value.replace(/["`$\\]/g, "\\$&").replace(/\\/g, "\\\\").replace(/%/g, "%%");
  return `"${quoted}"`;
}

function createStartupManager({ app, platform = process.platform, env = process.env,
  executable = process.execPath, home = os.homedir(), filesystem = fs } = {}) {
  const supported = platform === "linux" || (["win32", "darwin"].includes(platform) &&
    typeof app?.getLoginItemSettings === "function" && typeof app?.setLoginItemSettings === "function");
  // AppImage's mounted executable is temporary; register the persistent image instead.
  const program = platform === "linux" && env.APPIMAGE ? env.APPIMAGE : executable;
  const args = app?.isPackaged ? [] : [app?.getAppPath?.() || path.resolve(__dirname, "..")];
  const login = platform === "win32"
    ? { path: program, args: [...args.map(value => `"${value}"`), "--autostart"] }
    : {};
  const config = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME) ? env.XDG_CONFIG_HOME : path.join(home, ".config");
  const desktopFile = path.join(config, "autostart", `${LOGIN_NAME}.desktop`);

  function assertSupported() {
    if (!supported) throw new Error("当前桌面环境不支持开机自启动");
  }
  function readDesktop() {
    let stat;
    try { stat = filesystem.lstatSync(desktopFile); }
    catch (error) { if (error.code === "ENOENT") return null; throw error; }
    if (!stat.isFile() || stat.size > 64 * 1024) throw new Error("自启动配置必须为不超过 64 KiB 的普通文件");
    return filesystem.readFileSync(desktopFile);
  }
  function writeDesktop(contents) {
    // Refuse links/directories even when removing or restoring a registration.
    readDesktop();
    if (contents === null) {
      try { filesystem.unlinkSync(desktopFile); } catch (error) { if (error.code !== "ENOENT") throw error; }
      return;
    }
    filesystem.mkdirSync(path.dirname(desktopFile), { recursive: true });
    const temporary = path.join(path.dirname(desktopFile), `.shixu-${randomUUID()}.tmp`);
    try {
      filesystem.writeFileSync(temporary, contents, { flag: "wx", mode: 0o600 });
      filesystem.renameSync(temporary, desktopFile);
    } finally {
      try { filesystem.unlinkSync(temporary); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  }
  function snapshot() {
    assertSupported();
    if (platform === "linux") {
      const contents = readDesktop();
      const text = contents?.toString("utf8") || "";
      return { contents, enabled: /(?:^|\n)Type=Application\s*(?:\n|$)/.test(text) &&
        /(?:^|\n)Exec=\S/.test(text) && !/(?:^|\n)(?:Hidden=true|X-GNOME-Autostart-enabled=false)\s*(?:\n|$)/i.test(text) };
    }
    const state = app.getLoginItemSettings(login);
    const item = state.launchItems?.find(item => item.name === LOGIN_NAME && item.scope === "user");
    // Electron can report openAtLogin=false for a named entry with switches,
    // even while launchItems confirms it exists. Use our own current-user item.
    const registered = platform === "win32" && Array.isArray(state.launchItems) ? !!item : !!state.openAtLogin;
    return { openAtLogin: registered, approved: item?.enabled ?? true,
      enabled: registered && item?.enabled !== false };
  }
  function restore(state) {
    assertSupported();
    if (platform === "linux") writeDesktop(state.contents);
    else app.setLoginItemSettings({ ...login, name: LOGIN_NAME, openAtLogin: state.openAtLogin, enabled: state.approved });
  }
  function setEnabled(enabled) {
    assertSupported();
    if (platform === "linux") {
      if (enabled) {
        const exec = [program, ...args, "--autostart"].map(desktopArgument).join(" ");
        writeDesktop(Buffer.from(`[Desktop Entry]\nType=Application\nVersion=1.0\nName=TODO清单\nComment=TODO清单任务与日程提醒\nExec=${exec}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n`, "utf8"));
      } else writeDesktop(null);
    } else app.setLoginItemSettings({ ...login, name: LOGIN_NAME, openAtLogin: enabled, enabled });
    if (snapshot().enabled !== enabled) throw new Error("系统未应用开机自启动设置，请检查系统的启动项权限");
  }
  return { supported, snapshot, setEnabled, restore };
}

module.exports = { createStartupManager, desktopArgument };
