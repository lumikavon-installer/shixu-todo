import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createRequire, Module } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import * as model from "../src/model.js";
import { aiContext, prepareAiActions } from "../src/ai-actions.js";

const require = createRequire(import.meta.url);
const { createAiService, validateActions, validateChatInput, RESPONSE_LIMIT } = require("../electron/ai.js");
const { createProposalValidator } = require("../electron/ai-proposal.js");
const { createReminderScheduler, dueReminders, CATCHUP_MS } = require("../electron/reminders.js");
const { createStateCodec, MAX_STATE_BYTES } = require("../electron/state-codec.js");
const { assertTrustedSender, allowedRendererURL, devMode, roundedShape } = require("../electron/native-boundary.js");
const projectRoot = fileURLToPath(new URL("../", import.meta.url));

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "shixu-electron-test-"));
  t.after(() => {
    // Delete only this test's freshly created directory, never a live config.
    assert.equal(path.dirname(directory), path.resolve(os.tmpdir()));
    assert.ok(path.basename(directory).startsWith("shixu-electron-test-"));
    fs.rmSync(directory, { recursive: true, force: true });
  });
  return directory;
}
function task(id = "t1", extra = {}) {
  return { id, title: "测试待办", project: "work", priority: "normal", date: "", time: "",
    notes: "", done: false, created: 1, completedAt: null, reminderAt: null, ...extra };
}
function state() { return { ...model.makeEmpty(), tasks: [task()] }; }
function legacy() {
  const data = state();
  data.version = 1;
  delete data.schedules;
  for (const item of data.tasks) delete item.reminderAt;
  return data;
}
function localTimestamp(time) {
  const d = new Date(time), pad = value => String(value).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function configured(t, options = {}) {
  const home = temporary(t);
  const service = createAiService({ home, ...options });
  service.saveConfig({ baseUrl: "https://provider.invalid/v1", apiKey: "test-secret-never-leak", model: "test-model" });
  return { service, home, file: path.join(home, ".config", "ai.yml") };
}
const input = (context = aiContext(state())) => ({ messages: [{ role: "user", content: "帮我整理安排" }], context });
const providerResponse = (result) => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));

// Executes the real CJS host with a fake Electron runtime and temporary userData.
// No BrowserWindow, home config read, notification or network request is real.
async function host(t, { initial, backup, packaged = false, argv = ["node", "main", "--dev"], settings, geometry, trayFailure = false, trayHost = true, startupEnabled = false, startupFailure = false, syncClose = async () => {} } = {}) {
  const directory = temporary(t);
  if (initial !== undefined) fs.writeFileSync(path.join(directory, "state.json"), initial);
  if (backup !== undefined) fs.writeFileSync(path.join(directory, "state.backup.json"), backup);
  if (settings) fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify(settings));
  if (geometry) fs.writeFileSync(path.join(directory, "geometry.json"), JSON.stringify(geometry));
  const startupCalls = [];
  let loginEnabled = startupEnabled;
  const handlers = new Map();
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: packaged, requestSingleInstanceLock: () => true,
    whenReady: () => Promise.resolve(), getPath: () => directory,
    setAppUserModelId: () => {}, exit: code => { app.exitCode = code; }, quit: () => {} });
  let window;
  const notifications = [];
  class Window extends EventEmitter {
    constructor(options) {
      super(); window = this; this.options = options; this.bounds = { x: 50, y: 50, width: options.width, height: options.height };
      this.visible = false; this.minimized = false; this.maximized = false; this.devTools = false;
      const webContents = new EventEmitter();
      Object.assign(webContents, { mainFrame: { url: "" }, sent: [],
        send: (name, payload) => webContents.sent.push({ name, payload }),
        setWindowOpenHandler: fn => { webContents.windowOpenHandler = fn; },
        isDevToolsOpened: () => this.devTools, openDevTools: () => { this.devTools = true; },
        closeDevTools: () => { this.devTools = false; } });
      this.webContents = webContents;
    }
    isDestroyed() { return false; }
    isMinimized() { return this.minimized; }
    isMaximized() { return this.maximized; }
    isFullScreen() { return false; }
    isVisible() { return this.visible; }
    loadURL(url) { this.webContents.mainFrame.url = url; return Promise.resolve(); }
    loadFile(file) { return this.loadURL(pathToFileURL(file).href); }
    getBounds() { return this.bounds; }
    getNormalBounds() { return { ...this.bounds }; }
    setBounds(bounds) { this.bounds = { ...bounds }; }
    setMinimumSize() {}
    getPosition() { return [this.bounds.x, this.bounds.y]; }
    getSize() { return [this.bounds.width, this.bounds.height]; }
    setSize(width, height) { Object.assign(this.bounds, { width, height }); }
    setPosition(x, y) { Object.assign(this.bounds, { x, y }); }
    center() {}
    setIcon() {}
    setShape(shape) { this.shape = shape; }
    show() { this.visible = true; }
    hide() { this.visible = false; }
    focus() {}
    minimize() { this.minimized = true; }
    restore() { this.minimized = false; }
    maximize() { this.maximized = true; this.emit("maximize"); }
    unmaximize() { this.maximized = false; this.emit("unmaximize"); }
  }
  class Tray extends EventEmitter {
    constructor() { super(); if (trayFailure) throw new Error("QA tray unavailable"); }
    setToolTip() {} setContextMenu() {}
  }
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; }
    show() { notifications.push(this); }
  }
  const screen = new EventEmitter();
  screen.getAllDisplays = () => [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
  const image = { resize() { return this; } };
  const dialog = { openResult: { canceled: true, filePaths: [] },
    showOpenDialog: async () => dialog.openResult, showSaveDialog: async () => ({ canceled: true }) };
  const fake = { app, BrowserWindow: Window, Tray, Notification, screen, dialog,
    Menu: { buildFromTemplate: value => value }, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    globalShortcut: { register: () => true, unregister() {}, unregisterAll() {} },
    nativeImage: { createFromPath: () => image, createEmpty: () => image } };
  const startup = { supported: true, snapshot: () => ({ enabled: loginEnabled }),
    setEnabled(enabled) { startupCalls.push(enabled); loginEnabled = enabled; if (startupFailure) throw new Error("QA startup permission denied"); },
    restore(previous) { startupCalls.push(previous.enabled); loginEnabled = previous.enabled; } };
  const mainPath = path.join(projectRoot, "electron", "main.js");
  const loaded = new Module(mainPath);
  loaded.filename = mainPath;
  loaded.paths = Module._nodeModulePaths(path.dirname(mainPath));
  const originalRequire = loaded.require.bind(loaded);
  loaded.require = name => name === "electron" ? fake : name === "./tray-host.js" ? { trayHostAvailable: () => trayHost } : name === "./startup.js" ? { createStartupManager: () => startup } : name === "./config-sync.js" ? { createConfigSync: () => ({ close: syncClose, localChanged: async () => {} }), merge: (_current, value) => value } : name === "./local-api.js" ? { startLocalApi: async () => ({ closeSync() {} }) } : originalRequire(name);
  const previousArgv = process.argv;
  process.argv = argv;
  try { loaded._compile(fs.readFileSync(mainPath, "utf8"), mainPath); }
  finally { process.argv = previousArgv; }
  for (let count = 0; count < 50 && !window && app.exitCode === undefined; count++) {
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.ok(window, `Host initialization failed: ${app.exitCode}`);
  const event = () => ({ sender: window.webContents, senderFrame: window.webContents.mainFrame });
  const invoke = (name, args = {}, sender = event()) => handlers.get(name)(sender, args);
  t.after(() => invoke("quit_app"));
  return { directory, window, app, handlers, event, invoke, screen, notifications, dialog, startupCalls, fake, setTrayHost: available => { trayHost = available; }, setSystemStartup: enabled => { loginEnabled = enabled; } };
}

test("closing to an unavailable tray minimizes for both close paths", async t => {
  const h = await host(t, { settings: { closeToTray: true } });
  h.window.emit("ready-to-show");
  h.setTrayHost(false);
  const event = { preventDefault() { this.prevented = true; } };
  h.window.emit("close", event);
  assert.equal(event.prevented, true);
  assert.equal(h.window.minimized, true);
  assert.equal(h.window.webContents.sent.some(e => e.name === "quit-requested"), false);
  h.window.restore();
  h.invoke("window_close");
  assert.equal(h.window.minimized, true);
});

test("window recovery clamps to the current display and preserves an unsaved move", async t => {
  const h = await host(t, { geometry: { x: 1800, y: 900, width: 1400, height: 900, maximized: false } });
  h.window.emit("ready-to-show");
  assert.deepEqual(h.window.bounds, { x: 520, y: 180, width: 1400, height: 900 });
  h.window.bounds = { x: 200, y: 100, width: 1000, height: 700 };
  h.window.emit("move");
  h.invoke("show_main");
  assert.deepEqual(h.window.bounds, { x: 200, y: 100, width: 1000, height: 700 });
  h.screen.getAllDisplays = () => [{ workArea: { x: 0, y: 0, width: 800, height: 600 } }];
  h.invoke("show_main");
  assert.deepEqual(h.window.bounds, { x: 0, y: 0, width: 800, height: 600 });
});

test("quitting waits for the configuration sync process to close", async t => {
  let finish;
  const closed = new Promise(resolve => { finish = resolve; });
  const h = await host(t, { syncClose: () => closed });
  const quitting = h.invoke("quit_app");
  assert.equal(h.app.exitCode, undefined);
  finish();
  await quitting;
  assert.equal(h.app.exitCode, 0);
});

test("first maximize saves the normal window bounds", async t => {
  const h = await host(t);
  h.window.emit("ready-to-show");
  h.window.bounds = { x: 120, y: 80, width: 900, height: 700 };
  h.invoke("window_toggle_maximize");
  await h.invoke("quit_app");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.directory, "geometry.json"))),
    { x: 120, y: 80, width: 900, height: 700, maximized: true });
});

test("window shape updates once when applying it emits a resize", async t => {
  const h = await host(t);
  if (!["win32", "linux"].includes(process.platform)) return;
  if (process.platform === "win32") assert.equal(h.window.options.transparent, false);
  h.window.emit("ready-to-show");
  let calls = 0;
  h.window.setShape = () => { calls++; h.window.emit("resize"); };
  h.window.bounds.width++;
  h.window.emit("resize");
  assert.equal(calls, 1);
  h.screen.emit("display-metrics-changed");
  assert.equal(calls, 2);
});

test("startup settings default safely, persist both switches, and reflect OS changes without re-enabling them", async t => {
  const h = await host(t);
  const initial = h.invoke("load_state").settings;
  assert.equal(initial.startAtLogin, false);
  assert.equal(initial.silentStart, false);
  assert.deepEqual(h.startupCalls, []);
  const settings = h.invoke("update_settings", { settings: { ...initial, startAtLogin: true, silentStart: true } });
  assert.deepEqual(h.startupCalls, [true]);
  assert.equal(settings.startAtLogin, true);
  assert.equal(settings.silentStart, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.directory, "settings.json"))), settings);
  assert.equal(h.window.visible, false, "saving a startup preference must not reveal or hide the current window");
  h.setSystemStartup(false);
  const unrelated = h.invoke("update_settings", { settings: { ...settings, reminderSound: "gentle" } });
  assert.equal(unrelated.startAtLogin, false);
  assert.deepEqual(h.startupCalls, [true], "unrelated settings must preserve external startup changes");
  assert.equal(h.invoke("load_state").settings.startAtLogin, false);
  assert.deepEqual(h.startupCalls, [true], "reading status must not overwrite system settings");
  h.invoke("update_settings", { settings: { ...settings, startAtLogin: true } });
  h.invoke("update_settings", { settings: { ...settings, startAtLogin: false, silentStart: false } });
  assert.deepEqual(h.startupCalls, [true, true, false]);
});

test("silent startup never shows/maximizes the initial window and preserves geometry until explicitly revealed", async t => {
  const geometry = { x: 50, y: 50, width: 1000, height: 800, maximized: true };
  const h = await host(t, { settings: { silentStart: true }, geometry });
  h.window.emit("ready-to-show");
  assert.equal(h.window.visible, false);
  assert.equal(h.window.maximized, false);
  assert.equal(h.invoke("load_state").runtime.trayAvailable, true);
  h.invoke("quit_app");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(h.directory, "geometry.json"))), geometry);
  h.app.emit("second-instance");
  assert.equal(h.window.visible, true);
  assert.equal(h.window.maximized, true);
});

test("normal and tray-unavailable launches remain visible, including when silent startup was enabled", async t => {
  for (const options of [{}, { settings: { silentStart: true }, trayFailure: true }, { settings: { silentStart: true }, trayHost: false }]) {
    const h = await host(t, options);
    h.window.emit("ready-to-show");
    assert.equal(h.window.visible, true);
    if (options.trayFailure) assert.match(h.invoke("load_state").runtime.warnings.join(" "), /托盘不可用/);
  }
});

test("startup errors and disk errors roll back OS registration and replacement shortcuts", async t => {
  for (const failure of ["startup", "disk"]) {
    const h = await host(t, { startupFailure: failure === "startup" });
    const before = h.invoke("load_state").settings;
    const bindings = new Set(["Alt+M"]);
    h.fake.globalShortcut.register = accelerator => { bindings.add(accelerator); return true; };
    h.fake.globalShortcut.unregister = accelerator => bindings.delete(accelerator);
    if (failure === "disk") fs.mkdirSync(path.join(h.directory, "settings.json"));
    assert.throws(() => h.invoke("update_settings", { settings: { ...before,
      globalShortcut: "Ctrl+Shift+Space", startAtLogin: true, silentStart: true } }), /无法保存设置/);
    assert.deepEqual(h.startupCalls, [true, false]);
    assert.deepEqual(h.invoke("load_state").settings, before);
    assert.deepEqual([...bindings], ["Alt+M"]);
    if (failure === "startup") assert.equal(fs.existsSync(path.join(h.directory, "settings.json")), false);
  }
});

test("CJS host/preload run beneath the ESM root and preload allowlists commands/events", async () => {
  assert.equal(JSON.parse(fs.readFileSync(path.join(projectRoot, "electron", "package.json"))).type, "commonjs");
  const ipcRenderer = new EventEmitter();
  ipcRenderer.invoke = async (name, args) => ({ name, args });
  let bridge;
  vm.runInNewContext(fs.readFileSync(path.join(projectRoot, "electron", "preload.js"), "utf8"), {
    require: () => ({ ipcRenderer, contextBridge: { exposeInMainWorld: (_name, value) => { bridge = value; } } }),
  });
  await assert.rejects(bridge.invoke("exec_script"));
  for (const name of ["ai_get_config", "ai_save_config", "ai_chat", "window_toggle_devtools"]) {
    assert.equal((await bridge.invoke(name)).name, name);
  }
  let calls = 0;
  const off = bridge.on("reminder", event => { assert.equal(event.payload.kind, "task"); calls++; });
  ipcRenderer.emit("reminder", {}, { kind: "task" }); off();
  ipcRenderer.emit("reminder", {}, { kind: "task" });
  assert.equal(calls, 1);
  bridge.on("arbitrary-event", () => calls++);
  ipcRenderer.emit("arbitrary-event", {}, {});
  assert.equal(calls, 1);
});

test("future backup appearing at quarantine read is rejected without relocation", async t => {
  const original = JSON.stringify(state());
  const h = await host(t, { initial: original, backup: original });
  const backup = path.join(h.directory, "state.backup.json");
  const future = JSON.stringify({ version: 99, privateFutureData: "must stay in place" });
  const read = fs.readFileSync; let backupReads = 0;
  fs.readFileSync = function(file, ...args) {
    if (String(file) === backup && ++backupReads === 2) fs.writeFileSync(backup, future);
    return read.call(this, file, ...args);
  };
  try { assert.throws(() => h.invoke("import_state", { json: JSON.stringify(model.makeEmpty()) }), /不支持.*版本/); }
  finally { fs.readFileSync = read; }
  assert.equal(fs.readFileSync(backup, "utf8"), future);
  assert.equal(fs.existsSync(path.join(h.directory, "state.backup.corrupt.json")), false);
  assert.equal(fs.readFileSync(path.join(h.directory, "state.json"), "utf8"), original);
  assert.equal(h.invoke("load_state").runtime.storageWritable, false);
});

test("IPC trusts only the actual main webContents/mainFrame and exact allowed origin", () => {
  const policy = { isDev: true, devUrl: "http://127.0.0.1:1420", rendererPath: path.join(projectRoot, "dist", "index.html") };
  const mainFrame = { url: "http://127.0.0.1:1420/" };
  const window = { isDestroyed: () => false, webContents: { mainFrame } };
  const event = { sender: window.webContents, senderFrame: mainFrame };
  assert.doesNotThrow(() => assertTrustedSender(event, window, policy));
  for (const bad of [{ ...event, sender: {} }, { ...event, senderFrame: { url: mainFrame.url } }]) {
    assert.throws(() => assertTrustedSender(bad, window, policy));
  }
  for (const url of ["https://evil.invalid", "http://127.0.0.1:1421", "http://127.0.0.1:1420.evil.invalid", "file:///tmp/index.html"]) {
    assert.equal(allowedRendererURL(url, policy), false);
  }
  const production = { ...policy, isDev: false };
  assert.equal(allowedRendererURL(pathToFileURL(policy.rendererPath).href, production), true);
  assert.equal(allowedRendererURL(pathToFileURL(path.join(projectRoot, "elsewhere.html")).href, production), false);
  assert.equal(devMode({ isPackaged: true }, ["--dev"]), false);
  assert.equal(devMode({ isPackaged: false }, []), false);
  assert.equal(devMode({ isPackaged: false }, ["--dev"]), true);
});

test("rounded window shape uses 22 logical pixels and retains usable middle edges", () => {
  const contains = (shape, x, y) => shape.some(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height);
  for (const [width, height] of [[360, 450], [1440, 960], [900, 700]]) {
    const shape = roundedShape(width, height);
    assert.equal(contains(shape, 0, 0), false);
    assert.equal(contains(shape, width / 2, 0), true);
    assert.equal(contains(shape, 0, height / 2), true);
    assert.equal(contains(shape, 22, 0), true);
    assert.equal(contains(shape, width - 1, height / 2), true);
    assert.ok(shape.every(r => r.x >= 0 && r.y >= 0 && r.x + r.width <= width && r.y + r.height <= height));
  }
  assert.deepEqual(roundedShape(900, 700, 0), [{ x: 0, y: 0, width: 900, height: 700 }]);
});

test("native state codec migrates v1 and rejects malformed UTF8, duplicates, unknown fields and versions", () => {
  const codec = createStateCodec(model);
  assert.equal(codec.parseBuffer(Buffer.from(JSON.stringify(legacy()))).version, 2);
  assert.deepEqual(codec.parseBuffer(Buffer.from(JSON.stringify(legacy()))).schedules, []);
  assert.throws(() => codec.parseBuffer(Buffer.from([0xff])), /UTF-8/);
  assert.throws(() => codec.parseBuffer(Buffer.from('{"version":2,"version":2,"projects":[],"tasks":[]}')), /重复/);
  assert.throws(() => codec.normalizeInput({ ...state(), unsafe: true }), /无法识别/);
  assert.throws(() => codec.parseBuffer(Buffer.from(JSON.stringify({ ...state(), version: 3 }))), /不支持/);
  assert.throws(() => codec.normalizeInput({ ...state(), tasks: [task("t", { project: "missing" })] }), /不存在/);
  assert.throws(() => codec.normalizeInput({ ...state(), tasks: [task("t", { reminderAt: "2026-10-14T09:00" })] }), /RFC3339/);
});

test("5 MiB native state limit counts UTF8 bytes rather than JS characters", () => {
  const codec = createStateCodec(model);
  const value = { ...state(), padding: "中".repeat(1800000) };
  assert.ok(JSON.stringify(value).length < MAX_STATE_BYTES);
  assert.ok(Buffer.byteLength(JSON.stringify(value)) > MAX_STATE_BYTES);
  assert.throws(() => codec.normalizeInput(value), /5 MiB/);
  assert.throws(() => codec.parseBuffer(Buffer.from(JSON.stringify(value))), /5 MiB/);
});

test("real host initializes shared validation first, preserves v1 original bytes and revision conflicts", async t => {
  const original = JSON.stringify(legacy(), null, 2) + "\n";
  const h = await host(t, { initial: original });
  const file = path.join(h.directory, "state.json");
  const loaded = h.invoke("load_state");
  assert.equal(loaded.state.version, 2);
  assert.equal(loaded.runtime.devMode, true);
  assert.equal(fs.readFileSync(file, "utf8"), original);
  const next = { ...loaded.state, tasks: [...loaded.state.tasks, task("t2")] };
  assert.equal(h.invoke("save_state", { state: next, expectedRevision: 0 }).revision, 1);
  assert.equal(fs.readFileSync(path.join(h.directory, "state.v1.original.json"), "utf8"), original);
  assert.equal(fs.readFileSync(path.join(h.directory, "state.backup.json"), "utf8"), original);
  assert.throws(() => h.invoke("save_state", { state: next, baseRevision: 0 }), /版本已更新/);
  assert.throws(() => h.invoke("save_state", { state: { ...next, unsafe: true } }), /无法识别/);
  h.invoke("save_state", { state: next, baseRevision: 1 });
  assert.equal(fs.readFileSync(path.join(h.directory, "state.v1.original.json"), "utf8"), original);
  fs.appendFileSync(file, "\n");
  const externallyModified = fs.readFileSync(file, "utf8");
  assert.throws(() => h.invoke("save_state", { state: next }), /其他程序修改/);
  assert.throws(() => h.invoke("import_state", { json: JSON.stringify(next) }), /其他程序修改/);
  assert.equal(fs.readFileSync(file, "utf8"), externallyModified);
});

test("native host rejects every channel from child/foreign frames, and production disables DevTools", async t => {
  const h = await host(t, { packaged: true, argv: ["--dev"] });
  assert.equal(h.window.options.webPreferences.devTools, false);
  assert.equal(h.invoke("load_state").runtime.devMode, false);
  assert.throws(() => h.invoke("window_toggle_devtools"), /开发模式/);
  assert.equal(h.window.devTools, false);
  for (const name of h.handlers.keys()) {
    assert.throws(() => h.invoke(name, {}, { sender: h.window.webContents, senderFrame: { url: h.window.webContents.mainFrame.url } }), /非主窗口/);
  }
  assert.equal(h.window.webContents.windowOpenHandler().action, "deny");
  let prevented = false;
  h.window.webContents.emit("will-navigate", { preventDefault: () => { prevented = true; } }, "https://evil.invalid");
  assert.equal(prevented, true);
});

test("development toggle works; maximize and display changes refresh logical shape", async t => {
  const h = await host(t);
  assert.equal(h.invoke("window_toggle_devtools"), true);
  assert.equal(h.invoke("window_toggle_devtools"), false);
  h.window.emit("ready-to-show");
  if (["win32", "linux"].includes(process.platform)) {
    assert.ok(h.window.shape.length > 1);
    h.invoke("window_toggle_maximize");
    assert.deepEqual(h.window.shape, []);
    assert.equal(h.invoke("load_state").runtime.windowRadius, 0);
    h.invoke("window_toggle_maximize");
    h.screen.emit("display-metrics-changed", {}, { scaleFactor: 2 });
    assert.deepEqual(h.window.shape, roundedShape(h.window.bounds.width, h.window.bounds.height));
  }
});

test("future primary version blocks save/import even when a valid older backup exists", async t => {
  const future = JSON.stringify({ ...state(), version: 99 });
  const h = await host(t, { initial: future, backup: JSON.stringify(legacy()) });
  assert.equal(h.invoke("load_state").runtime.storageWritable, false);
  assert.throws(() => h.invoke("save_state", { state: state() }), /暂停/);
  assert.throws(() => h.invoke("import_state", { json: JSON.stringify(state()) }), /未来版本/);
  assert.equal(fs.readFileSync(path.join(h.directory, "state.json"), "utf8"), future);
});

test("future backup version blocks startup writes without replacing any primary or backup bytes", async t => {
  const future = JSON.stringify({ ...state(), version: 99 }, null, 2) + "\n";
  for (const initial of [JSON.stringify(state()), undefined, "corrupt-primary"]) {
    const h = await host(t, { initial, backup: future });
    const loaded = h.invoke("load_state");
    assert.equal(loaded.runtime.storageWritable, false);
    assert.ok(loaded.runtime.warnings.some(warning => /备份版本/.test(warning)));
    if (initial === JSON.stringify(state())) assert.deepEqual(loaded.state, state());
    const before = fs.readdirSync(h.directory);
    assert.throws(() => h.invoke("save_state", { state: state() }), /暂停/);
    assert.throws(() => h.invoke("import_state", { json: JSON.stringify(state()) }), /未来版本/);
    assert.equal(fs.readFileSync(path.join(h.directory, "state.backup.json"), "utf8"), future);
    if (initial === undefined) assert.equal(fs.existsSync(path.join(h.directory, "state.json")), false);
    else assert.equal(fs.readFileSync(path.join(h.directory, "state.json"), "utf8"), initial);
    assert.deepEqual(fs.readdirSync(h.directory), before);
    assert.equal(h.invoke("load_state").revision, 0);
  }
});

test("save and import independently protect future backups created or replaced after startup", async t => {
  const initial = JSON.stringify(state()), future = JSON.stringify({ version: 99, futureData: "keep-original" });
  for (const command of ["save_state", "import_state"]) {
    for (const backup of [undefined, JSON.stringify(legacy())]) {
      const h = await host(t, { initial, backup });
      assert.equal(h.invoke("load_state").runtime.storageWritable, true);
      fs.writeFileSync(path.join(h.directory, "state.backup.json"), future);
      const before = fs.readdirSync(h.directory);
      const next = { ...state(), tasks: [task("changed")] };
      assert.throws(() => h.invoke(command, command === "save_state" ? { state: next } : { json: JSON.stringify(next) }), /未来版本/);
      assert.equal(fs.readFileSync(path.join(h.directory, "state.json"), "utf8"), initial);
      assert.equal(fs.readFileSync(path.join(h.directory, "state.backup.json"), "utf8"), future);
      assert.deepEqual(fs.readdirSync(h.directory), before);
      assert.equal(h.invoke("load_state").revision, 0);
      assert.equal(h.invoke("load_state").runtime.storageWritable, false);
    }
  }
});

test("future backup is rechecked immediately before both backup and primary replacement", async t => {
  const future = JSON.stringify({ version: 99, futureData: "arrived-during-write" });
  for (const command of ["save_state", "import_state"]) {
    for (const initial of [JSON.stringify(state()), undefined]) {
      const h = await host(t, { initial });
      const originalWrite = fs.writeFileSync;
      let inserted = false;
      // Simulate an external future backup arriving after validation, while the
      // actual atomic replacement is being prepared in this isolated userData.
      fs.writeFileSync = function(file, ...args) {
        const result = originalWrite.call(this, file, ...args);
        if (!inserted && path.dirname(String(file)) === h.directory && path.basename(String(file)).startsWith(".tmp-")) {
          inserted = true;
          originalWrite(path.join(h.directory, "state.backup.json"), future);
        }
        return result;
      };
      try {
        assert.throws(() => h.invoke(command, command === "save_state" ? { state: state() } : { json: JSON.stringify(state()) }), /未来版本/);
      } finally { fs.writeFileSync = originalWrite; }
      assert.equal(inserted, true);
      assert.equal(fs.readFileSync(path.join(h.directory, "state.backup.json"), "utf8"), future);
      if (initial === undefined) assert.equal(fs.existsSync(path.join(h.directory, "state.json")), false);
      else assert.equal(fs.readFileSync(path.join(h.directory, "state.json"), "utf8"), initial);
      assert.equal(fs.readdirSync(h.directory).some(name => /corrupt|^\.tmp-/.test(name)), false);
      assert.equal(h.invoke("load_state").revision, 0);
    }
  }
});

test("recovery retains corrupt primary and original backup; import preserves invalid backup", async t => {
  const original = JSON.stringify(legacy(), null, 2);
  const h = await host(t, { initial: "broken-primary", backup: original });
  assert.equal(h.invoke("load_state").state.version, 2);
  assert.equal(fs.readFileSync(path.join(h.directory, "state.corrupt.json"), "utf8"), "broken-primary");
  assert.equal(fs.readFileSync(path.join(h.directory, "state.json"), "utf8"), original);
  const broken = await host(t, { initial: "invalid", backup: "invalid-backup" });
  assert.equal(broken.invoke("load_state").runtime.storageWritable, false);
  assert.equal(broken.invoke("import_state", { json: JSON.stringify(legacy()) }).version, 2);
  assert.equal(fs.readFileSync(path.join(broken.directory, "state.corrupt.json"), "utf8"), "invalid");
  assert.equal(fs.readFileSync(path.join(broken.directory, "state.backup.corrupt.json"), "utf8"), "invalid-backup");
  assert.ok(fs.readdirSync(broken.directory).some(name => name.startsWith("state.import-v1-")));
});

test("initially absent primary is protected against external creation", async t => {
  const h = await host(t);
  const external = JSON.stringify(state());
  fs.writeFileSync(path.join(h.directory, "state.json"), external);
  assert.throws(() => h.invoke("save_state", { state: state() }), /其他程序修改/);
  assert.throws(() => h.invoke("import_state", { json: external }), /其他程序修改/);
  assert.equal(fs.readFileSync(path.join(h.directory, "state.json"), "utf8"), external);
});

test("native import picker performs strict schema and fatal UTF8 validation", async t => {
  const h = await host(t);
  const file = path.join(h.directory, "selected.json");
  h.dialog.openResult = { canceled: false, filePaths: [file] };
  fs.writeFileSync(file, Buffer.from([0xff]));
  await assert.rejects(h.invoke("import_from_file"), /UTF-8/);
  fs.writeFileSync(file, JSON.stringify({ ...state(), unknown: true }));
  await assert.rejects(h.invoke("import_from_file"), /无法识别/);
  fs.writeFileSync(file, JSON.stringify(state()));
  assert.equal(model.parseState(await h.invoke("import_from_file")).version, 2);
});

test("reminders select unfinished tasks/schedules with bounded 24 hour catchup", () => {
  const time = Date.parse("2026-10-14T12:00:00Z");
  const data = { ...state(), tasks: [
    task("due", { reminderAt: new Date(time).toISOString() }),
    task("edge", { reminderAt: new Date(time - CATCHUP_MS).toISOString() }),
    task("old", { reminderAt: new Date(time - CATCHUP_MS - 1).toISOString() }),
    task("future", { reminderAt: new Date(time + 1).toISOString() }),
    task("done", { done: true, reminderAt: new Date(time).toISOString() }),
  ], schedules: [{ id: "s", title: "日程", start: localTimestamp(time + 15 * 60000), reminderMinutes: 15, done: false }] };
  const found = dueReminders(data, time);
  assert.deepEqual(new Set(found.map(item => item.id)), new Set(["due", "edge", "s"]));
  assert.equal(found.find(item => item.id === "s").kind, "schedule");
});

test("reminders skip nonexistent LA local times and choose the earliest ambiguous instant in a scoped process", () => {
  const parentTZ = process.env.TZ;
  const script = `
    const assert = require('node:assert/strict');
    const { dueReminders } = require('./electron/reminders.js');
    assert.equal(new Date('2026-03-08T01:30').getTimezoneOffset(), 480);
    assert.equal(new Date('2026-03-08T03:30').getTimezoneOffset(), 420);
    const schedules = (start, reminderMinutes = 0) => ({ schedules: [{ id: 's', title: 'DST', start, reminderMinutes, done: false }] });
    const spring = Date.parse('2026-03-08T11:00:00Z');
    assert.deepEqual(dueReminders(schedules('2026-03-08T02:30'), spring), []);
    assert.deepEqual(dueReminders(schedules('2026-03-08T02:30', 30), spring), []);
    assert.equal(dueReminders(schedules('2026-03-08T03:30', 30), spring)[0].dueAt, '2026-03-08T10:00:00.000Z');
    assert.deepEqual(dueReminders(schedules('2026-02-30T12:00'), Date.parse('2026-03-02T22:00:00Z')), []);
    const repeated = schedules('2026-11-01T01:30');
    assert.deepEqual(dueReminders(repeated, Date.parse('2026-11-01T08:29:59Z')), []);
    for (const now of ['2026-11-01T08:45:00Z', '2026-11-01T09:45:00Z']) {
      assert.equal(dueReminders(repeated, Date.parse(now))[0].dueAt, '2026-11-01T08:30:00.000Z');
    }
    assert.equal(dueReminders(schedules('2026-11-02T01:30'), Date.parse('2026-11-02T10:00:00Z'))[0].dueAt, '2026-11-02T09:30:00.000Z');
  `;
  execFileSync(process.execPath, ["-e", script], { cwd: projectRoot, env: { ...process.env, TZ: "America/Los_Angeles" }, timeout: 10000 });
  assert.equal(process.env.TZ, parentTZ);
});

test("persistent reminder ledger deduplicates reentrant scans and restarts; changed reminder fires", t => {
  const directory = temporary(t);
  const time = Date.parse("2026-10-14T12:00:00Z");
  const data = { ...state(), tasks: [task("due", { reminderAt: new Date(time).toISOString() })] };
  const emitted = [], notified = [];
  let scheduler;
  scheduler = createReminderScheduler({ directory, getState: () => data, now: () => time,
    emit: item => { emitted.push(item); scheduler.tick(); }, notify: item => notified.push(item) });
  assert.equal(scheduler.tick().length, 1);
  assert.equal(scheduler.tick().length, 0);
  const restarted = createReminderScheduler({ directory, getState: () => data, now: () => time,
    emit: item => emitted.push(item), notify: item => notified.push(item) });
  assert.equal(restarted.tick().length, 0);
  data.tasks[0].reminderAt = new Date(time - 1000).toISOString();
  assert.equal(restarted.tick().length, 1);
  assert.equal(emitted.length, 2);
  assert.equal(notified.length, 2);
});

test("corrupt ledger is retained; ledger write failure prevents notification", t => {
  const directory = temporary(t), ledger = path.join(directory, "reminders.ledger.json");
  fs.writeFileSync(ledger, "invalid");
  let calls = 0;
  const data = { ...state(), tasks: [task("due", { reminderAt: new Date().toISOString() })] };
  const warnings = [];
  const blocked = createReminderScheduler({ directory, getState: () => data, emit: () => calls++, notify: () => calls++, warn: text => warnings.push(text) });
  assert.deepEqual(blocked.tick(), []);
  assert.equal(fs.readFileSync(ledger, "utf8"), "invalid");
  fs.unlinkSync(ledger);
  const failed = createReminderScheduler({ directory, getState: () => data, emit: () => calls++, notify: () => calls++, warn: text => warnings.push(text) });
  fs.mkdirSync(ledger);
  assert.deepEqual(failed.tick(), []);
  assert.equal(calls, 0);
  assert.equal(warnings.length, 2);
});

test("ledger can restart after more than 20000 reminder time changes within its byte limit", t => {
  const directory = temporary(t), ledger = path.join(directory, "reminders.ledger.json");
  const time = Date.now();
  const entries = Object.fromEntries(Array.from({ length: 20001 }, (_, i) => [
    createHash("sha256").update(`old-reminder-${i}`).digest("hex"), time,
  ]));
  fs.writeFileSync(ledger, JSON.stringify({ version: 1, entries }));
  const warnings = [], delivered = [];
  const scheduler = createReminderScheduler({ directory, now: () => time,
    getState: () => ({ ...state(), tasks: [task("due", { reminderAt: new Date(time).toISOString() })] }),
    emit: item => delivered.push(item), notify: () => {}, warn: value => warnings.push(value) });
  assert.equal(scheduler.tick().length, 1);
  assert.equal(delivered.length, 1);
  assert.deepEqual(warnings, []);
  assert.equal(Object.keys(JSON.parse(fs.readFileSync(ledger)).entries).length, 20002);
});

test("real host sends native reminder and event while window remains hidden to tray", async t => {
  const data = { ...state(), tasks: [task("due", { reminderAt: new Date().toISOString() })] };
  const h = await host(t, { initial: JSON.stringify(data) });
  assert.equal(h.window.visible, false);
  assert.equal(h.notifications.length, 1);
  assert.equal(h.window.webContents.sent.filter(item => item.name === "reminder").length, 1);
  h.invoke("hide_main");
  h.invoke("save_state", { state: data });
  assert.equal(h.notifications.length, 1);
  assert.equal(h.window.visible, false);
});

test("AI config status never returns key; missing config stays absent until explicit save", t => {
  const home = temporary(t);
  const service = createAiService({ home });
  const config = service.getConfig();
  assert.deepEqual(Object.keys(config).sort(), ["baseUrl", "configured", "hasApiKey", "model", "path"]);
  assert.equal(config.configured, false);
  assert.equal(fs.existsSync(path.join(home, ".config")), false);
  const saved = service.saveConfig({ baseUrl: "https://provider.invalid/v1", model: "test", apiKey: "secret-value" });
  assert.equal(saved.configured, true);
  assert.equal(JSON.stringify(saved).includes("secret-value"), false);
});

test("AI public fields hide embedded keys even when the credential contains quotes or backslashes", t => {
  const YAML = require("yaml");
  for (const apiKey of ["embedded-secret", 'quoted-"secret', "slash-\\secret", 'both-"\\secret']) {
    const home = temporary(t), service = createAiService({ home });
    const config = { baseUrl: `https://provider.invalid/v1/${apiKey}`, model: `model-${apiKey}`, apiKey };
    const saved = service.saveConfig(config);
    for (const status of [saved, service.getConfig()]) {
      assert.equal(status.baseUrl, "");
      assert.equal(status.model, "");
      assert.equal(status.hasApiKey, true);
      assert.equal(status.configured, true);
      assert.ok(Object.values(status).filter(value => typeof value === "string").every(value => !value.includes(apiKey)));
    }
    assert.deepEqual(YAML.parse(fs.readFileSync(path.join(home, ".config", "ai.yml"), "utf8")).ai.openai,
      { base_url: config.baseUrl, api_key: apiKey, model: config.model });
  }
});

test("AI endpoint rejects remote HTTP and URL credentials before save or request, and allows loopback HTTP", async t => {
  const YAML = require("yaml");
  let requests = 0;
  const { service, file } = configured(t, { fetchImpl: async (_url, options) => {
    requests++;
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer test-secret-never-leak");
    return providerResponse({ reply: "ok", actions: [] });
  } });
  const original = fs.readFileSync(file);
  const invalid = ["http://remote.invalid/v1", "http://192.168.1.2/v1", "http://localhost.evil.invalid/v1",
    "http://[::2]/v1", "https://user:credential-secret@provider.invalid/v1", "http://user@localhost/v1",
    "ftp://localhost/v1", "https://provider.invalid/v1?key=credential-secret", "https://provider.invalid/v1#credential-secret"];
  for (const baseUrl of invalid) {
    assert.throws(() => service.saveConfig({ baseUrl, model: "test", apiKey: "test-secret-never-leak" }), error => !/credential-secret|test-secret-never-leak/.test(error.message));
    assert.deepEqual(fs.readFileSync(file), original);
    fs.writeFileSync(file, YAML.stringify({ ai: { openai: { base_url: baseUrl, api_key: "test-secret-never-leak", model: "test" } } }));
    assert.throws(() => service.getConfig(), error => !/credential-secret|test-secret-never-leak/.test(error.message));
    await assert.rejects(service.chat(input()), error => !/credential-secret|test-secret-never-leak/.test(error.message));
    fs.writeFileSync(file, original);
  }
  assert.equal(requests, 0);
  for (const baseUrl of ["http://localhost:12345/v1", "http://127.0.0.1:12345/v1", "http://[::1]:12345/v1", "https://provider.invalid/v1"]) {
    assert.equal(service.saveConfig({ baseUrl, model: "test" }).baseUrl, baseUrl);
    assert.equal((await service.chat(input())).reply, "ok");
  }
  assert.equal(requests, 4);
});

test("AI YAML save backs up exact bytes, retains comments/unrelated keys, and blank key preserves", t => {
  const { service, file } = configured(t);
  const raw = `# global-comment\nother:\n  value: keep-me # other-comment\nai:\n  another: untouched\n  openai:\n    base_url: https://provider.invalid/v1 # base-comment\n    api_key: test-secret-never-leak # key-comment\n    model: old-model\n    extra: preserve-extra\n`;
  fs.writeFileSync(file, raw);
  const saved = service.saveConfig({ baseUrl: "https://provider.invalid/v2", model: "new-model", apiKey: "  " });
  assert.equal(saved.hasApiKey, true);
  const updated = fs.readFileSync(file, "utf8");
  for (const value of ["global-comment", "other-comment", "base-comment", "key-comment", "untouched", "keep-me", "preserve-extra", "test-secret-never-leak"]) assert.ok(updated.includes(value));
  assert.ok(fs.readdirSync(path.dirname(file)).filter(name => name.startsWith("ai.yml.backup-")).some(name => fs.readFileSync(path.join(path.dirname(file), name), "utf8") === raw));
});

test("AI YAML rejects shared scalar and container anchor edits while preserving unrelated effective values and bytes", t => {
  const YAML = require("yaml");
  const { service, file } = configured(t);
  const fixtures = [
    "ai:\n  openai:\n    base_url: &shared https://provider.invalid/v1\n    api_key: test-secret-never-leak\n    model: old\nother: *shared\n",
    "ai:\n  openai:\n    base_url: https://provider.invalid/v1\n    api_key: &shared test-secret-never-leak\n    model: old\nother: *shared\n",
    "ai:\n  openai:\n    base_url: https://provider.invalid/v1\n    api_key: test-secret-never-leak\n    model: &shared old\nother: *shared\n",
    "ai:\n  openai: &shared\n    base_url: https://provider.invalid/v1\n    api_key: test-secret-never-leak\n    model: old\nother: *shared\n",
    "ai: &shared\n  openai:\n    base_url: https://provider.invalid/v1\n    api_key: test-secret-never-leak\n    model: old\nother: *shared\n",
  ];
  for (const fixture of fixtures) {
    const raw = Buffer.from(`# untouched-comment\n${fixture}`), before = YAML.parse(raw.toString());
    fs.writeFileSync(file, raw);
    const backups = fs.readdirSync(path.dirname(file));
    assert.throws(() => service.saveConfig({ baseUrl: "https://provider.invalid/v2", model: "new", apiKey: "new-secret" }), error => /共享 YAML 锚点/.test(error.message) && !/new-secret|test-secret-never-leak/.test(error.message));
    assert.deepEqual(fs.readFileSync(file), raw);
    assert.deepEqual(YAML.parse(fs.readFileSync(file, "utf8")), before);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), backups);
  }
});

test("AI YAML allows unchanged shared targets and unshared anchors, backing up exact original bytes", t => {
  const YAML = require("yaml");
  const { service, file } = configured(t);
  const raw = "# retained\nai:\n  openai:\n    base_url: &unused https://provider.invalid/v1\n    api_key: test-secret-never-leak\n    model: &shared old\nother: *shared\n";
  fs.writeFileSync(file, raw);
  service.saveConfig({ baseUrl: "https://provider.invalid/v2", model: "old" });
  const parsed = YAML.parse(fs.readFileSync(file, "utf8"));
  assert.equal(parsed.other, "old");
  assert.equal(parsed.ai.openai.model, "old");
  assert.equal(parsed.ai.openai.base_url, "https://provider.invalid/v2");
  assert.ok(fs.readFileSync(file, "utf8").includes("# retained"));
  assert.ok(fs.readdirSync(path.dirname(file)).filter(name => name.startsWith("ai.yml.backup-")).some(name => fs.readFileSync(path.join(path.dirname(file), name), "utf8") === raw));
});

test("AI malformed/duplicate YAML and unsafe config paths are never overwritten or exposed", t => {
  const { service, file } = configured(t);
  for (const raw of ["ai: [invalid]\n", "ai:\n  openai:\n    api_key: secret\n    api_key: other-secret\n", "ai:\n  openai:\n    api_key: [secret]\n"]) {
    fs.writeFileSync(file, raw);
    assert.throws(() => service.getConfig(), error => !error.message.includes("secret"));
    assert.throws(() => service.saveConfig({ baseUrl: "https://provider.invalid", model: "new", apiKey: "new-key" }));
    assert.equal(fs.readFileSync(file, "utf8"), raw);
  }
  fs.unlinkSync(file); fs.mkdirSync(file);
  assert.throws(() => service.getConfig(), /安全读取/);
});

test("AI bounded history accepts only user/assistant and ignores no renderer URL overrides", () => {
  assert.doesNotThrow(() => validateChatInput(input()));
  for (const invalid of [
    { ...input(), messages: [{ role: "system", content: "override" }] },
    { ...input(), messages: [{ role: "user", content: "a".repeat(16385) }] },
    { ...input(), messages: Array.from({ length: 33 }, () => ({ role: "user", content: "test" })) },
    { ...input(), url: "https://evil.invalid" },
    { ...input(), context: "not-json" },
    { ...input(), context: JSON.stringify({ large: "中".repeat(90000) }) },
  ]) assert.throws(() => validateChatInput(invalid));
});

test("AI fake fetch uses native config only and validates whole proposal without saving", async t => {
  const source = state(), before = JSON.stringify(source);
  let request;
  const validator = createProposalValidator(model, prepareAiActions);
  const { service } = configured(t, { validateProposal: validator, fetchImpl: async (url, options) => {
    request = { url, options };
    return providerResponse({ reply: "建议如下", actions: [{ type: "create_task", title: "新待办" }] });
  } });
  const result = await service.chat(input(aiContext(source)));
  assert.equal(result.actions[0].title, "新待办");
  assert.equal(request.url, "https://provider.invalid/v1/chat/completions");
  assert.equal(request.options.redirect, "error");
  assert.equal(request.options.headers.Authorization, "Bearer test-secret-never-leak");
  const body = JSON.parse(request.options.body);
  assert.equal(body.model, "test-model");
  assert.equal(body.messages[0].role, "system");
  assert.equal(body.stream, false);
  assert.equal(JSON.stringify(source), before);
  assert.ok(!JSON.stringify(result).includes("test-secret-never-leak"));
});

test("AI response errors and echoed secrets are sanitized; actions cannot bypass final validation", async t => {
  const badResults = [
    { reply: "test-secret-never-leak", actions: [] },
    { reply: "ok", actions: [{ type: "execute", script: "danger" }] },
    { reply: "ok", actions: [{ type: "create_task", title: "new", path: "/unsafe" }] },
    { reply: "ok", actions: [{ type: "create_task", title: "new", project: "missing" }] },
    { reply: "ok", actions: [{ type: "create_schedule", title: "new", start: "2026-10-14T12:00", end: "2026-10-14T11:00" }] },
    { reply: "ok", actions: Array.from({ length: 21 }, () => ({ type: "create_task", title: "new" })) },
  ];
  let result;
  const { service } = configured(t, { validateProposal: createProposalValidator(model, prepareAiActions), fetchImpl: async () => providerResponse(result) });
  for (result of badResults) await assert.rejects(service.chat(input()), error => !error.message.includes("test-secret-never-leak"));
  assert.throws(() => validateActions([{ type: "complete_task", id: "t1", done: "yes" }]));
  assert.throws(() => validateActions([{ type: "update_task", id: "t1", changes: { done: true } }]));
});

test("AI rejects decoded secret strings and keys in replies and nested actions, including JSON escapes", async t => {
  for (const apiKey of ["encoded-secret", 'quoted-"secret', "slash-\\secret", 'both-"\\secret']) {
    let result, encodeUnicode = false;
    const { service } = configured(t, { fetchImpl: async () => {
      const content = JSON.stringify(result);
      return new Response(JSON.stringify({ choices: [{ message: { content: encodeUnicode ? content.replaceAll("secret", "\\u0073ecret") : content } }] }));
    } });
    service.saveConfig({ baseUrl: "https://provider.invalid/v1", model: "test", apiKey });
    const cases = [
      { reply: `echo ${apiKey}`, actions: [] },
      { reply: "ok", actions: [{ type: "create_task", title: `echo ${apiKey}` }] },
      { reply: "ok", actions: [{ type: "update_task", id: "t1", changes: { notes: apiKey } }] },
      { reply: "ok", actions: [{ type: "delete_task", id: apiKey }] },
      { reply: "ok", actions: [{ type: "update_task", id: "t1", changes: { [apiKey]: "echo" } }] },
    ];
    for (encodeUnicode of [false, true]) {
      for (result of cases) {
        await assert.rejects(service.chat(input()), error => error.message === "AI 返回了无效的操作建议，请重试" && !error.message.includes(apiKey));
      }
    }
    result = { reply: '普通回复中的引号 " 与反斜杠 \\ 可以保留', actions: [{ type: "create_task", title: "正常建议" }] };
    assert.deepEqual(await service.chat(input()), result);
  }
});

test("AI HTTP/redirect/network failures never return provider details or credentials", async t => {
  for (const fetchImpl of [
    async () => new Response("test-secret-never-leak", { status: 401 }),
    async () => new Response("redirect-secret", { status: 302 }),
    async () => { throw new Error("Bearer test-secret-never-leak at https://private.invalid"); },
  ]) {
    const { service } = configured(t, { fetchImpl });
    await assert.rejects(service.chat(input()), error => !/secret|private/.test(error.message));
  }
});

test("AI streaming response and timeout are bounded even for a noncooperative fake provider", async t => {
  const oversized = configured(t, { fetchImpl: async () => new Response("x".repeat(RESPONSE_LIMIT + 1)) });
  await assert.rejects(oversized.service.chat(input()), /无效/);
  let signal;
  const timed = configured(t, { timeoutMs: 15, fetchImpl: async (_url, options) => {
    signal = options.signal;
    return new Promise(() => {});
  } });
  await assert.rejects(timed.service.chat(input()), /超时/);
  assert.equal(signal.aborted, true);
});

test("AI requests are serialized and unconfigured services never call fetch", async t => {
  let calls = 0, release;
  const pending = new Promise(resolve => { release = resolve; });
  const { service } = configured(t, { fetchImpl: async () => { calls++; return pending; } });
  const first = service.chat(input());
  await assert.rejects(service.chat(input()), /正在进行/);
  release(providerResponse({ reply: "ok", actions: [] }));
  await first;
  const empty = createAiService({ home: temporary(t), fetchImpl: async () => { calls++; } });
  await assert.rejects(empty.chat(input()), /先配置/);
  assert.equal(calls, 1);
});
