// Electron desktop host for TODO清单 (Shixu TODO), mirroring the Tauri backend.
// Loads the Vite dev server in development or dist/index.html in production.
const { app, BrowserWindow, Tray, Menu, dialog, ipcMain, globalShortcut, nativeImage, Notification, screen } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { createHash, randomUUID } = require("node:crypto");
const { pathToFileURL } = require("node:url");
const { decodeUtf8 } = require("./native-files.js");
const { createStateCodec } = require("./state-codec.js");
const { createAiService } = require("./ai.js");
const { createProposalValidator } = require("./ai-proposal.js");
const { createReminderScheduler } = require("./reminders.js");
const { createAutomationService, AutomationError } = require("./automation.js");
const { startLocalApi } = require("./local-api.js");
const { createStartupManager } = require("./startup.js");
const { createConfigSync, merge: mergeSyncSettings } = require("./config-sync.js");
const { trayHostAvailable } = require("./tray-host.js");
const { recoverGeometry } = require("./window-state.js");
const startup = createStartupManager({ app });
const { DEFAULT_SETTINGS, normalizeSettings, createReminderSound } = require("./reminder-sound.js");
const reminderSound = createReminderSound();
const { WINDOW_RADIUS, devMode, allowedRendererURL, assertTrustedSender, roundedShape } = require("./native-boundary.js");

const DEV_URL = process.env.VITE_DEV_SERVER_URL || "http://127.0.0.1:1420";
const isDev = devMode(app);
const RENDERER_PATH = path.join(__dirname, "..", "dist", "index.html");
const RENDERER_POLICY = { isDev, devUrl: DEV_URL, rendererPath: RENDERER_PATH };
let stateCodec;
let aiService;
let reminderScheduler;
let localApi;
let configSync;
let commitSettings;

const MAX_STATE_BYTES = 5 * 1024 * 1024;
const STATE_FILE = "state.json";
const BACKUP_FILE = "state.backup.json";
const SETTINGS_FILE = "settings.json";
const GEOMETRY_FILE = "geometry.json";

let mainWindow = null;
let tray = null;
let trayAvailable = false;
let shortcutAvailable = true;
let shortcutRegistered = false;
let activeShortcut = null;
let quitting = false;
let lastQuitRequest = 0;

const store = {
  dir: "",
  state: null, // parsed object or null
  stateRaw: null, // canonical JSON string on disk (for external-change detection)
  diskFingerprint: null,
  unsupportedVersion: false,
  revision: 0,
  settings: { ...DEFAULT_SETTINGS },
  geometry: null,
  warnings: [],
  writeBlocked: false,
};

function warn(message) {
  if (!store.warnings.includes(message)) store.warnings.push(message);
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("native-warning", message);
}

function dir() {
  return store.dir;
}
function p(name) {
  return path.join(dir(), name);
}
function isFile(pth) {
  try {
    return fs.statSync(pth).isFile();
  } catch {
    return false;
  }
}
function readFileGuarded(pth, limit) {
  let st;
  try {
    st = fs.lstatSync(pth);
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw new Error(`无法检查 ${path.basename(pth)}：${e.message}`);
  }
  if (!st.isFile()) throw new Error(`${path.basename(pth)} 必须为普通文件，不能是链接或文件夹`);
  if (st.size > limit) throw new Error(`${path.basename(pth)} 超过文件大小限制`);
  const buf = fs.readFileSync(pth);
  if (buf.length > limit) throw new Error(`${path.basename(pth)} 超过文件大小限制`);
  return buf;
}
// The ESM shared model is initialized before any disk loading or IPC handlers.
function parseStateBuffer(buf) {
  return stateCodec.parseBuffer(buf);
}
function canonical(obj) {
  return JSON.stringify(obj);
}
function diskFingerprint() {
  let st;
  try { st = fs.lstatSync(p(STATE_FILE)); }
  catch (e) { if (e.code === "ENOENT") return null; throw e; }
  // Keep a bounded fingerprint even for corrupt/oversize paths so imports
  // cannot silently replace a file that changed after the initial read.
  if (!st.isFile() || st.size > MAX_STATE_BYTES) {
    return `${st.mode}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;
  }
  return createHash("sha256").update(readFileGuarded(p(STATE_FILE), MAX_STATE_BYTES)).digest("hex");
}
function assertDiskUnchanged() {
  if (diskFingerprint() !== store.diskFingerprint) {
    throw new Error("任务数据已被其他程序修改。请重新打开应用后再保存。");
  }
}
function assertRevision(args) {
  for (const name of ["expectedRevision", "baseRevision"]) {
    if (args?.[name] !== undefined && (!Number.isSafeInteger(args[name]) || args[name] !== store.revision)) {
      throw new Error("任务记录版本已更新，请刷新后重试。");
    }
  }
}
function preserveV1Original(buffer, source = STATE_FILE) {
  if (!buffer || JSON.parse(decodeUtf8(buffer)).version !== 1) return;
  parseStateBuffer(buffer);
  if (source === STATE_FILE) preserveExisting(p(STATE_FILE), p("state.v1.original.json"));
  else atomicWrite(p(`state.import-v1-${Date.now()}-${randomUUID()}.original.json`), buffer);
}
function assertBackupSupported() {
  const buffer = readFileGuarded(p(BACKUP_FILE), MAX_STATE_BYTES);
  if (buffer === null) return;
  try { parseStateBuffer(buffer); }
  catch (e) {
    // Corrupt backups can still be quarantined by import; unsupported versions
    // must remain untouched, including backups created after startup.
    if (!/不支持的任务数据版本/.test(e.message)) return;
    store.writeBlocked = true;
    store.unsupportedVersion = true;
    const message = "不支持的任务备份版本，保存与导入已暂停，不能覆盖未来版本数据。";
    warn(message);
    throw new Error(message);
  }
}
function blockUnsupportedVersion(error) {
  if (!/不支持的任务数据版本/.test(String(error?.message || error))) return;
  store.writeBlocked = true;
  store.unsupportedVersion = true;
  throw error;
}
function atomicWrite(pth, data) {
  const st = (() => {
    try {
      return fs.lstatSync(pth);
    } catch (e) {
      if (e && e.code === "ENOENT") return null;
      throw e;
    }
  })();
  if (st && !st.isFile()) throw new Error(`为保护数据，不能替换非普通文件 ${path.basename(pth)}`);
  const tmp = path.join(path.dirname(pth), `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  fs.writeFileSync(tmp, data);
  try {
    if (pth === p(STATE_FILE) || pth === p(BACKUP_FILE)) assertBackupSupported();
    fs.renameSync(tmp, pth);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {}
    throw new Error(`无法原子替换 ${path.basename(pth)}：${e.message}`);
  }
}
function preserveExisting(src, quarantine) {
  let sst;
  try {
    sst = fs.lstatSync(src);
  } catch (e) {
    if (e && e.code === "ENOENT") return;
    throw new Error(`无法检查损坏的数据：${e.message}`);
  }
  if (!sst.isFile()) throw new Error("无法保留不是普通文件的数据路径");
  try {
    const qst = fs.lstatSync(quarantine);
    if (!qst.isFile()) throw new Error("恢复存档不是普通文件");
    const a = fs.readFileSync(src);
    const b = fs.readFileSync(quarantine);
    if (a.equals(b)) return;
    throw new Error(`${path.basename(quarantine)} 已保留另一份数据。请先手动归档该文件，再重新导入。`);
  } catch (e) {
    if (!(e && e.code === "ENOENT")) throw e;
  }
  const a = fs.readFileSync(src);
  atomicWrite(quarantine, a);
}

function loadFromDisk() {
  fs.mkdirSync(dir(), { recursive: true });
  // --- state ---
  let primary = null;
  let primaryError = null;
  try {
    const buf = readFileGuarded(p(STATE_FILE), MAX_STATE_BYTES);
    primary = buf === null ? { missing: true } : { state: parseStateBuffer(buf), buffer: buf };
  } catch (e) {
    primaryError = e.message;
  }
  let backup = null;
  let backupError = null;
  try {
    const buf = readFileGuarded(p(BACKUP_FILE), MAX_STATE_BYTES);
    backup = buf === null ? { missing: true } : { state: parseStateBuffer(buf), buffer: buf };
  } catch (e) {
    backupError = e.message;
  }
  const recover = (reason) => {
    try {
      try {
        preserveExisting(p(STATE_FILE), p("state.corrupt.json"));
      } catch (e) {
        if (/已保留另一份数据/.test(e.message)) {
          store.writeBlocked = true;
          store.warnings.push(`${reason}。已载入有效备份，但保留原始文件失败：${e.message}`);
          store.state = backup.state;
          store.stateRaw = canonical(backup.state);
          return;
        }
        throw e;
      }
      // Restore original bytes; v1 migration stays in memory until a save.
      atomicWrite(p(STATE_FILE), backup.buffer);
      store.state = backup.state;
      store.stateRaw = canonical(backup.state);
      store.warnings.push(`${reason}。已从有效备份恢复任务；无法读取的原始主文件已另行保留。`);
    } catch (e) {
      store.state = backup.state;
      store.stateRaw = canonical(backup.state);
      store.writeBlocked = true;
      store.warnings.push(`${reason}。已载入有效备份，但无法安全恢复主文件：${e.message}。恢复成功前，普通保存已暂停。`);
    }
  };
  if (primary && primary.state) {
    store.state = primary.state;
    store.stateRaw = canonical(primary.state);
    if (backupError) store.warnings.push(`无法读取任务备份：${backupError}`);
  } else if (primary && primary.missing) {
    if (backup && backup.state) recover("任务主文件缺失");
    else if (backupError) {
      store.writeBlocked = true;
      store.warnings.push(`任务主文件缺失，且备份无法读取。为保护数据，已暂停普通保存；请导入有效备份进行恢复。${backupError}`);
    }
  } else if (/不支持的任务数据版本/.test(primaryError || "")) {
    store.writeBlocked = true;
    store.unsupportedVersion = true;
    store.warnings.push(`${primaryError}。该数据版本不受当前应用支持，未使用旧备份覆盖。`);
  } else {
    if (backup && backup.state) recover(`无法读取任务主文件：${primaryError}`);
    else {
      store.writeBlocked = true;
      const detail = backupError ? `备份也无法读取：${backupError}` : "未找到有效备份。";
      store.warnings.push(`无法载入任务数据：${primaryError}。${detail} 为保护数据，已暂停普通保存；请导入有效任务数据进行恢复。原始文件未被修改。`);
    }
  }
  if (/不支持的任务数据版本/.test(backupError || "")) {
    store.writeBlocked = true;
    store.unsupportedVersion = true;
    store.warnings.push("任务备份版本不受当前应用支持，保存与导入已暂停，原始主文件与备份未被修改。");
  }
  try { store.diskFingerprint = diskFingerprint(); }
  catch (e) {
    store.writeBlocked = true;
    store.warnings.push(`无法核对任务主文件，写入已暂停：${e.message}`);
  }
  // --- settings ---
  try {
    const buf = readFileGuarded(p(SETTINGS_FILE), 64 * 1024);
    if (buf !== null) {
      const s = JSON.parse(buf.toString("utf8"));
      store.settings = validateSettings(s);
    }
  } catch (e) {
    store.warnings.push(`无法载入设置，已使用安全默认值。${e.message}`);
  }
  // --- geometry ---
  try {
    const buf = readFileGuarded(p(GEOMETRY_FILE), 64 * 1024);
    if (buf !== null) {
      const g = JSON.parse(buf.toString("utf8"));
      validateGeometry(g);
      store.geometry = g;
    }
  } catch (e) {
    store.warnings.push(`已忽略无效的窗口位置。${e.message}`);
  }
}

function refreshStartupSetting() {
  if (!startup.supported) return;
  try { store.settings.startAtLogin = startup.snapshot().enabled; }
  catch (error) { warn(`无法读取系统自启动状态：${error.message}`); }
}

function validateSettings(s) {
  return normalizeSettings(s);
}
function validateGeometry(g) {
  if (!g || typeof g !== "object") throw new Error("窗口位置 JSON 格式无效");
  if (![g.x, g.y, g.width, g.height].every(Number.isSafeInteger)) throw new Error("窗口坐标无效");
  if (!(g.width >= 320 && g.width <= 16384 && g.height >= 240 && g.height <= 16384)) {
    throw new Error("保存的窗口尺寸超出支持范围");
  }
}
function defaultEmptyState() {
  return stateCodec.makeEmpty();
}

function runtimeStatus() {
  const warnings = [...store.warnings].sort();
  return {
    trayAvailable,
    shortcutRegistered,
    startAtLoginAvailable: startup.supported,
    storageWritable: !store.writeBlocked && store.state !== undefined,
    devMode: isDev,
    revision: store.revision,
    windowRadius: mainWindow?.isMaximized() || mainWindow?.isFullScreen() ? 0 : WINDOW_RADIUS,
    warnings: [...new Set(warnings)],
  };
}

// ---------- window / tray ----------

let windowRevealed = false;
let windowShapeKey = "";
function iconPath(name) {
  // dev: <root>/src-tauri/icons ; packaged: <resources>/icons (extraResources)
  const candidates = [
    path.join(__dirname, "..", "src-tauri", "icons", name),
    path.join(process.resourcesPath || "", "icons", name),
    path.join(__dirname, "icons", name),
  ];
  for (const c of candidates) if (isFile(c)) return c;
  return null;
}

function createWindow() {
  windowShapeKey = "";
  mainWindow = new BrowserWindow({
    title: "TODO清单",
    width: 1440,
    height: 960,
    minWidth: 360,
    minHeight: 450,
    center: true,
    show: false,
    frame: false,
    // Windows transparent windows cannot report/restore their native maximized state.
    transparent: process.platform !== "win32",
    backgroundColor: "#00000000",
    icon: process.platform === "linux" ? iconPath("icon.png") || undefined : undefined,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      devTools: isDev,
    },
  });
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!allowedRendererURL(url, RENDERER_POLICY)) event.preventDefault();
  });
  mainWindow.webContents.on("will-redirect", (event, url) => {
    if (!allowedRendererURL(url, RENDERER_POLICY)) event.preventDefault();
  });
  mainWindow.webContents.on("will-attach-webview", (event) => event.preventDefault());
  // Block Chromium's native menu only; DOM calendar contextmenu handlers still run.
  mainWindow.webContents.on("context-menu", event => event.preventDefault());
  const ico = iconPath("icon.ico") || iconPath("32x32.png");
  if (ico && process.platform === "win32") {
    try {
      mainWindow.setIcon(ico);
    } catch {}
  }

  if (isDev) {
    mainWindow.loadURL(DEV_URL).catch((e) => {
      console.error(`无法连接开发服务器 ${DEV_URL}：${e.message}`);
    });
  } else {
    mainWindow.loadFile(RENDERER_PATH);
  }

  restoreGeometry({ maximize: false });
  mainWindow.once("ready-to-show", () => {
    applyWindowShape();
    if (!store.settings.silentStart || !trayAvailable) reveal();
  });
  for (const event of ["resize", "maximize", "unmaximize", "enter-full-screen", "leave-full-screen", "show"]) {
    mainWindow.on(event, applyWindowShape);
  }
  screen.on("display-metrics-changed", () => { windowShapeKey = ""; applyWindowShape(); });

  let geoTimer = null;
  const deferGeo = () => {
    clearTimeout(geoTimer);
    geoTimer = setTimeout(persistGeometry, 650);
  };
  mainWindow.on("move", deferGeo);
  mainWindow.on("resize", deferGeo);
  mainWindow.on("maximize", deferGeo);
  mainWindow.on("unmaximize", deferGeo);

  mainWindow.on("close", (e) => {
    if (quitting) return;
    e.preventDefault();
    if (store.settings.closeToTray) conceal();
    else requestQuit();
  });
}

function applyWindowShape() {
  if (!mainWindow || mainWindow.isDestroyed() || !["win32", "linux"].includes(process.platform)) return;
  try {
    const full = mainWindow.isMaximized() || mainWindow.isFullScreen();
    const { width, height } = mainWindow.getBounds();
    const key = full ? "full" : `${width}x${height}`;
    if (key === windowShapeKey) return;
    windowShapeKey = key;
    mainWindow.setShape(full ? [] : roundedShape(width, height));
  } catch {
    windowShapeKey = "";
    warn("当前桌面环境无法应用原生圆角，页面圆角仍有效。");
  }
}

function currentMonitorBounds() {
  const { screen } = require("electron");
  return screen.getAllDisplays().map((d) => d.workArea);
}
function restoreGeometry({ maximize = true, current = false } = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const g = current ? mainWindow.getNormalBounds() : store.geometry || mainWindow.getNormalBounds();
  if (g) {
    const bounds = recoverGeometry(g, currentMonitorBounds());
    if (!bounds) return;
    try {
      const before = mainWindow.getNormalBounds();
      if (Object.keys(bounds).some(key => bounds[key] !== before[key])) {
        mainWindow.setMinimumSize(Math.min(360, bounds.width), Math.min(450, bounds.height));
        mainWindow.setBounds(bounds);
      }
      if (!current && maximize && g.maximized) mainWindow.maximize();
    } catch {}
    return;
  }
  mainWindow.center();
}
function persistGeometry() {
  if (!windowRevealed || !mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
  try {
    const maximized = mainWindow.isMaximized();
    const { x, y, width, height } = mainWindow.getNormalBounds();
    if (!width || !height) return;
    const g = { x, y, width, height, maximized };
    validateGeometry(g);
    atomicWrite(p(GEOMETRY_FILE), Buffer.from(JSON.stringify(g, null, 2), "utf8"));
    store.geometry = g;
  } catch (e) {
    warn(`窗口位置未能保存：${e.message}`);
  }
}

function reveal() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const firstReveal = !windowRevealed;
  windowRevealed = true;
  if (firstReveal) restoreGeometry();
  else if (!mainWindow.isMaximized() && !mainWindow.isFullScreen()) restoreGeometry({ current: true });
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}
function conceal() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  persistGeometry();
  if (trayAvailable && !trayHostAvailable()) {
    trayAvailable = false;
    warn("系统托盘宿主不可用，已保留任务栏窗口，避免隐藏后无法找回。");
  }
  if (trayAvailable) mainWindow.hide();
  else mainWindow.minimize();
}
function toggleWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible() && !mainWindow.isMinimized()) conceal();
  else reveal();
}
function requestQuit() {
  const now = Date.now();
  if (now - lastQuitRequest < 500) return;
  lastQuitRequest = now;
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("quit-requested");
}

function setupTray() {
  try {
    const img = iconPath("32x32.png") || iconPath("icon.ico");
    const image = img ? nativeImage.createFromPath(img) : nativeImage.createEmpty();
    tray = new Tray(image.resize ? image.resize({ width: 16, height: 16 }) : image);
    tray.setToolTip("TODO清单");
    const menu = Menu.buildFromTemplate([
      { label: "显示TODO清单", click: () => reveal() },
      { label: "隐藏到托盘", click: () => conceal() },
      {
        label: "记一件事…",
        click: () => {
          reveal();
          if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("new-task");
        },
      },
      { type: "separator" },
      { label: "退出TODO清单", click: () => requestQuit() },
    ]);
    tray.setContextMenu(menu);
    tray.on("click", () => toggleWindow());
    trayAvailable = trayHostAvailable();
    if (!trayAvailable) warn("当前桌面未检测到可用托盘宿主，本次将显示主窗口，避免无法找回TODO清单。");
  } catch (e) {
    trayAvailable = false;
    warn(`托盘不可用，关闭窗口将改为最小化到任务栏，避免无法找回窗口。(${e.message})`);
  }
}

function normalizeAccelerator(value) {
  // Electron accepts "Alt+M" directly; trim and keep as-is after validation.
  return String(value || "").trim();
}
function acceleratorHasModifier(acc) {
  return /alt|ctrl|control|cmd|command|super|meta/i.test(acc);
}
function registerShortcut(acc) {
  if (!shortcutAvailable) throw new Error("当前桌面环境不支持全局快捷键，仍可从任务栏打开TODO清单。");
  if (!acceleratorHasModifier(acc)) {
    throw new Error("全局快捷键必须包含 Alt、Ctrl 或 Command，避免占用普通输入。");
  }
  let ok = false;
  try {
    ok = globalShortcut.register(acc, () => toggleWindow());
  } catch (e) {
    throw new Error(`快捷键 ${acc} 无法注册，可能已被其他应用占用；原快捷键保持不变。(${e.message})`);
  }
  if (!ok) throw new Error(`快捷键 ${acc} 无法注册，可能已被其他应用占用；原快捷键保持不变。`);
}

// Both renderer saves and automation commits share one synchronous storage transaction.
function saveCurrentState(input, expectedRevision, { external = false } = {}) {
  if (store.writeBlocked) throw new Error("为保护无法读取的数据，已暂停任务保存。请导入有效备份进行恢复。");
  assertBackupSupported();
  assertRevision({ expectedRevision });
  const next = stateCodec.normalizeInput(input);
  const nextRaw = canonical(next);
  assertDiskUnchanged();
  try {
    const original = readFileGuarded(p(STATE_FILE), MAX_STATE_BYTES);
    preserveV1Original(original);
    if (store.state) atomicWrite(p(BACKUP_FILE), original || Buffer.from(canonical(store.state), "utf8"));
    assertDiskUnchanged();
    atomicWrite(p(STATE_FILE), Buffer.from(nextRaw, "utf8"));
  } catch (error) { throw new Error(`无法写入任务数据：${error.message}`); }
  store.state = next;
  store.stateRaw = nextRaw;
  store.diskFingerprint = diskFingerprint();
  store.revision++;
  reminderScheduler?.tick();
  if (external && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("state-changed", { revision: store.revision });
  }
  return { revision: store.revision };
}

// ---------- IPC ----------

function setupIpc() {
  const handle = (command, listener) => ipcMain.handle(command, (event, ...args) => {
    assertTrustedSender(event, mainWindow, RENDERER_POLICY);
    return listener(event, ...args);
  });
  handle("load_state", () => {
    refreshStartupSetting();
    return {
      state: store.state,
      settings: { ...store.settings },
      runtime: runtimeStatus(),
      revision: store.revision,
    };
  });

  handle("save_state", (_e, args) => {
    assertRevision(args);
    return saveCurrentState(args?.state, args?.expectedRevision);
  });

  handle("import_state", (_e, args) => {
    if (store.unsupportedVersion) throw new Error("不支持的任务数据版本，导入不能覆盖未来版本数据。");
    assertBackupSupported();
    assertRevision(args);
    assertDiskUnchanged();
    const json = args && args.json;
    if (typeof json !== "string") throw new Error("备份数据无效");
    if (Buffer.byteLength(json, "utf8") > MAX_STATE_BYTES) throw new Error("任务数据超过 5 MiB 大小限制");
    let next;
    try {
      next = parseStateBuffer(Buffer.from(json, "utf8"));
    } catch (e) {
      throw new Error(e.message);
    }
    try {
      // Preserve malformed backups before any replacement, including links.
      try {
        const oldBackup = readFileGuarded(p(BACKUP_FILE), MAX_STATE_BYTES);
        if (oldBackup !== null) parseStateBuffer(oldBackup);
      } catch (error) {
        blockUnsupportedVersion(error);
        preserveExisting(p(BACKUP_FILE), p("state.backup.corrupt.json"));
      }
      try {
        const buf = readFileGuarded(p(STATE_FILE), MAX_STATE_BYTES);
        if (buf !== null) {
          let prev;
          try {
            prev = parseStateBuffer(buf);
          } catch (error) {
            blockUnsupportedVersion(error);
            preserveExisting(p(STATE_FILE), p("state.corrupt.json"));
          }
          if (prev) {
            preserveV1Original(buf);
            atomicWrite(p(BACKUP_FILE), buf);
          }
        }
      } catch (e) {
        if (store.unsupportedVersion || /已保留另一份数据/.test(e.message)) throw e;
        preserveExisting(p(STATE_FILE), p("state.corrupt.json"));
      }
      preserveV1Original(Buffer.from(json, "utf8"), "import");
      assertDiskUnchanged();
      atomicWrite(p(STATE_FILE), Buffer.from(canonical(next), "utf8"));
    } catch (e) {
      throw new Error(`导入失败：${e.message}`);
    }
    store.state = next;
    store.stateRaw = canonical(next);
    store.diskFingerprint = diskFingerprint();
    store.revision++;
    store.writeBlocked = false;
    reminderScheduler?.tick();
    return next;
  });

  handle("export_state", () => {
    if (store.state) return canonical(store.state);
    if (!store.writeBlocked) return canonical(defaultEmptyState());
    throw new Error("任务数据尚未恢复，无法导出");
  });

  handle("import_from_file", async () => {
    const picked = await dialog.showOpenDialog(mainWindow, {
      title: "导入TODO清单备份",
      filters: [{ name: "TODO清单 JSON 备份", extensions: ["json"] }],
      properties: ["openFile"],
    });
    if (picked.canceled || !picked.filePaths.length) return null;
    const file = picked.filePaths[0];
    try {
      const buffer = readFileGuarded(file, MAX_STATE_BYTES);
      if (buffer === null) throw new Error("所选文件不存在");
      parseStateBuffer(buffer);
      return decodeUtf8(buffer);
    } catch (e) {
      throw new Error(`文件必须是 UTF-8 JSON：${e.message}`);
    }
  });

  handle("export_to_file", async () => {
    const json = store.state ? canonical(store.state) : store.writeBlocked ? null : canonical(defaultEmptyState());
    if (json === null) throw new Error("任务数据尚未恢复，无法导出");
    const picked = await dialog.showSaveDialog(mainWindow, {
      title: "导出TODO清单备份",
      defaultPath: "TODO清单备份.json",
      filters: [{ name: "TODO清单 JSON 备份", extensions: ["json"] }],
    });
    if (picked.canceled || !picked.filePath) return null;
    const tmp = `${picked.filePath}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tmp, json, "utf8");
      fs.renameSync(tmp, picked.filePath);
    } catch (e) {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      throw new Error(`导出未完成：${e.message}`);
    }
    return { path: picked.filePath };
  });

  commitSettings = settings => {
    const next = validateSettings(settings);
    next.globalShortcut = next.globalShortcut.trim();
    const previous = { ...store.settings };
    const previousShortcut = activeShortcut;
    const acc = normalizeAccelerator(next.globalShortcut);
    const shortcutChanged = next.globalShortcut !== previous.globalShortcut;
    let shortcutAdded = false;
    let startupChanged = false;
    let previousStartup;
    try {
      if (!startup.supported && next.startAtLogin) throw new Error("当前桌面环境不支持开机自启动");
      previousStartup = startup.supported ? startup.snapshot() : null;
      // An unrelated preference save must not undo changes made in OS settings.
      if (previousStartup && next.startAtLogin === previous.startAtLogin) next.startAtLogin = previousStartup.enabled;
      if (shortcutChanged) {
        // Keep the old binding until registration and persistence both succeed.
        registerShortcut(acc);
        shortcutAdded = true;
      }
      if (previousStartup && previousStartup.enabled !== next.startAtLogin) {
        startupChanged = true; // A native API may change the OS before throwing.
        startup.setEnabled(next.startAtLogin);
      }
      atomicWrite(p(SETTINGS_FILE), Buffer.from(JSON.stringify(next, null, 2), "utf8"));
    } catch (error) {
      if (startupChanged) {
        try { startup.restore(previousStartup); }
        catch (rollbackError) { warn(`回滚开机自启动失败，请检查系统启动项：${rollbackError.message}`); }
      }
      if (shortcutAdded) {
        try { globalShortcut.unregister(acc); }
        catch (rollbackError) { warn(`新快捷键未能注销，请重新启动TODO清单：${rollbackError.message}`); }
      }
      throw new Error(`无法保存设置：${error.message}`);
    }
    if (shortcutChanged) {
      if (previousShortcut) {
        try { globalShortcut.unregister(previousShortcut); }
        catch (error) { warn(`旧快捷键未能注销，请重新启动TODO清单：${error.message}`); }
      }
      activeShortcut = acc;
      shortcutRegistered = true;
    }
    store.settings = next;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("settings-changed", { ...next });
    return { ...next };
  };
  handle("update_settings", (_e, args) => {
    const saved = commitSettings(args?.settings);
    void configSync?.localChanged();
    return saved;
  });
  handle("config_sync", (_e, args) => {
    if (!configSync) throw new Error("SYNC_BRIDGE_UNAVAILABLE");
    return configSync.invoke(args);
  });

  handle("show_main", () => reveal());
  handle("hide_main", () => conceal());
  handle("window_minimize", () => mainWindow && mainWindow.minimize());
  handle("window_toggle_maximize", () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMaximized()) mainWindow.unmaximize();
    else mainWindow.maximize();
  });
  handle("window_is_maximized", () => !!(mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()));
  handle("window_toggle_devtools", () => {
    if (!isDev) throw new Error("开发工具仅在开发模式可用");
    if (mainWindow.webContents.isDevToolsOpened()) mainWindow.webContents.closeDevTools();
    else mainWindow.webContents.openDevTools({ mode: "detach" });
    return mainWindow.webContents.isDevToolsOpened();
  });
  handle("ai_get_config", () => aiService.getConfig());
  handle("ai_save_config", (_e, args) => {
    const saved = aiService.saveConfig(args?.config ?? args);
    void configSync?.localChanged("ai");
    return saved;
  });
  handle("test_ai_config", (_e, args) => aiService.testConfig(args?.config));
  handle("preview_reminder_sound", (_e, args) => reminderSound.play(args?.sound));
  handle("ai_chat", (_e, args) => aiService.chat(args));
  handle("window_close", () => {
    if (store.settings.closeToTray) conceal();
    else requestQuit();
  });
  handle("quit_app", async () => {
    if (quitting) return;
    persistGeometry();
    reminderScheduler?.stop();
    localApi?.closeSync();
    quitting = true;
    try { await configSync?.close(); }
    finally { app.exit(0); }
  });
}

// ---------- app lifecycle ----------

// Keep release and source-run data in the same canonical directory; honor explicit test/profile overrides.
if (typeof app.setPath === "function" && !app.commandLine?.hasSwitch("user-data-dir")) {
  app.setPath("userData", path.join(app.getPath("appData"), "shixu-todo"));
}
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => reveal());
  app.whenReady().then(async () => {
    const dockIcon = process.platform === "darwin" && iconPath("icon.png");
    if (dockIcon) app.dock.setIcon(dockIcon);
    const model = await import(pathToFileURL(path.join(__dirname, "..", "src", "model.js")).href);
    const { prepareAiActions } = await import(pathToFileURL(path.join(__dirname, "..", "src", "ai-actions.js")).href);
    stateCodec = createStateCodec(model);
    aiService = createAiService({ validateProposal: createProposalValidator(model, prepareAiActions) });
    store.dir = app.getPath("userData");
    loadFromDisk();
    refreshStartupSetting();
    setupIpc();
    createWindow();
    setupTray();
    const notifications = new Set();
    reminderScheduler = createReminderScheduler({ directory: dir(), getState: () => store.state, warn,
      emit: (reminder) => {
        if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("reminder", reminder);
      },
      notify: (reminder) => {
        // This callback runs after the scheduler's durable dedup claim, even in
        // tray. Never read renderer drafts or depend on OS toast availability.
        reminderSound.forReminder(reminder, store.settings).catch(() => warn("无法播放提醒声音，请检查系统音量与音频服务。"));
        if (!Notification.isSupported()) throw new Error("系统通知不可用");
        const notification = new Notification({ title: reminder.kind === "task" ? "TODO清单 · 待办提醒" : "TODO清单 · 日程提醒", body: reminder.title,
          // Schedule audio belongs exclusively to our native player (also when muted).
          silent: reminder.kind === "schedule" });
        notifications.add(notification);
        notification.on("click", reveal);
        notification.on("close", () => notifications.delete(notification));
        notification.on("failed", () => { notifications.delete(notification); warn("系统通知未能显示，请留意应用中的提醒。"); });
        notification.show();
      } });
    if (process.platform === "win32") app.setAppUserModelId("com.shixu.todo");
    reminderScheduler.start();
    // Global shortcut
    try {
      const acc = normalizeAccelerator(store.settings.globalShortcut || "Alt+M");
      registerShortcut(acc);
      activeShortcut = acc;
      shortcutRegistered = true;
    } catch (e) {
      shortcutRegistered = false;
      warn(`全局快捷键 ${store.settings.globalShortcut} 未注册，可能已被占用。可在设置中更换，或从托盘与任务栏打开。(${e.message})`);
    }
    app.on("activate", () => reveal());
    const syncExecutable = `shixu-config-sync${process.platform === "win32" ? ".exe" : ""}`;
    configSync = createConfigSync({
      executable: app.isPackaged ? path.join(process.resourcesPath, "config-sync", syncExecutable) : path.join(__dirname, "native", syncExecutable),
      stateDir: path.join(dir(), "config-sync"), read: () => store.settings,
      apply: (value, expected) => { commitSettings(mergeSyncSettings(store.settings, value, expected)); },
      aiRead: () => aiService.syncRead(), aiApply: (value, expected) => aiService.syncApply(value, expected),
      onError: code => warn(code),
    });
    try {
      const { calendarCompletionStats } = await import(pathToFileURL(path.join(__dirname, "..", "src", "statistics.js")).href);
      if (quitting) return;
      const automation = createAutomationService({ model, getState: () => store.state,
        getRevision: () => store.revision, isWritable: () => !store.writeBlocked,
        statistics: calendarCompletionStats, version: app.getVersion?.() || "0.0.2",
        saveState: (next, expectedRevision) => {
          try { return saveCurrentState(next, expectedRevision, { external: true }); }
          catch (error) {
            if (expectedRevision !== store.revision) throw new AutomationError("CONFLICT", "记录已更新，请重新读取后再修改。");
            if (store.writeBlocked) throw new AutomationError("READ_ONLY", "记录不可写，请先在应用中恢复备份。");
            throw new AutomationError("STORAGE_ERROR", "记录未能保存，请检查应用中的存储状态，重新查询后再处理。");
          }
        } });
      localApi = await startLocalApi({ handle: automation.handle, getRevision: () => store.revision,
        version: app.getVersion?.() || "0.0.2", onError: warn });
    } catch (error) { warn(`本地自动化接口无法启动：${error.message}`); }
  }).catch((error) => {
    console.error(`桌面宿主初始化失败：${error.message}`);
    quitting = true;
    app.exit(1);
  });
  app.on("window-all-closed", () => {
    // Keep running in tray; explicit quit goes through quit_app.
    if (process.platform === "darwin" && !trayAvailable) app.quit();
  });
  app.on("before-quit", (e) => {
    if (!quitting) {
      e.preventDefault();
      requestQuit();
    }
  });
  app.on("will-quit", () => { reminderScheduler?.stop(); localApi?.closeSync(); configSync?.close(); globalShortcut.unregisterAll(); });
}
