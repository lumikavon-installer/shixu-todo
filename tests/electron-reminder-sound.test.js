import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { createRequire, Module } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
const require = createRequire(import.meta.url);
const audio = require("../electron/reminder-sound.js");
const { createReminderScheduler } = require("../electron/reminders.js");
const root = fileURLToPath(new URL("../", import.meta.url));
const flush = () => new Promise(resolve => setImmediate(resolve));
function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "shixu-sound-stub-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("old settings gain enabled/system defaults; invalid types and sound/path input rejected", () => {
  assert.deepEqual(audio.normalizeSettings({ globalShortcut: "Alt+M", closeToTray: false, startAtLogin: false }), { ...audio.DEFAULT_SETTINGS, closeToTray: false });
  for (const input of [{ reminderSound: "unknown" }, { reminderSound: "../../x" }, { reminderSoundEnabled: "false" }, { reminderSound: null }, { startAtLogin: 0 }, { unexpected: true }]) {
    assert.throws(() => audio.normalizeSettings(input));
  }
});

test("fixed native plans play once, fall back only after failure, and redact errors", async () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    for (const sound of ["system", "alarm", "gentle"]) {
      const calls = [];
      const player = audio.createReminderSound({ platform, run: (...args) => { calls.push(args); args[3](null); } });
      assert.equal(await player.play(sound), true);
      assert.equal(calls.length, 1);
      assert.equal(calls[0][2].windowsHide, true);
      assert.ok(!calls[0][1].some(value => /SND_LOOP|--loop/.test(value)));
    }
  }
  let attempts = 0;
  const linux = audio.createReminderSound({ platform: "linux", run: (_p, _a, _o, done) => done(++attempts === 1 ? new Error("missing") : null) });
  await linux.play("gentle"); assert.equal(attempts, 2);
  attempts = 0;
  const timedOut = audio.createReminderSound({ platform: "linux", run: (_p, _a, _o, done) => { attempts++; done(Object.assign(new Error("SECRET /private/path"), { killed: true })); } });
  await assert.rejects(timedOut.play("alarm"), error => error.message === audio.SOUND_ERROR);
  assert.equal(attempts, 1);
  await assert.rejects(timedOut.play("system; injection")); assert.equal(attempts, 1);
  await assert.rejects(audio.createReminderSound({ platform: "unsupported" }).play("system"), { message: audio.SOUND_ERROR });
});

// Execute the real desktop host with Electron, AI and ALL audio stubbed. Only a
// fresh temporary userData directory is accessible; never start a real window.
async function host(t, packaged = false) {
  const directory = temporary(t), handlers = new Map(), calls = [], notifications = [];
  fs.writeFileSync(path.join(directory, "settings.json"), JSON.stringify({ globalShortcut: "Alt+M", closeToTray: true, startAtLogin: false }));
  const app = new EventEmitter();
  Object.assign(app, { isPackaged: packaged, requestSingleInstanceLock: () => true, whenReady: () => Promise.resolve(),
    getPath: () => directory, setAppUserModelId() {}, exit(code) { this.exitCode = code; }, quit() {} });
  let window, scheduler, clock = new Date(2026, 9, 14, 11).getTime(), tested;
  class Window extends EventEmitter {
    constructor(options) {
      super(); window = this; this.options = options;
      this.webContents = new EventEmitter();
      Object.assign(this.webContents, { mainFrame: { url: "" }, send() {}, setWindowOpenHandler() {},
        isDevToolsOpened: () => !!this.devtools, openDevTools: () => { this.devtools = true; }, closeDevTools: () => { this.devtools = false; } });
    }
    loadURL(url) { this.webContents.mainFrame.url = url; return Promise.resolve(); }
    loadFile(file) { return this.loadURL(pathToFileURL(file).href); }
    isDestroyed() { return false; } isMinimized() { return false; } isMaximized() { return false; } isFullScreen() { return false; }
    getBounds() { return { x: 0, y: 0, width: 1000, height: 800 }; } getNormalBounds() { return this.getBounds(); } getPosition() { return [0, 0]; } getSize() { return [1000, 800]; }
    center() {} show() {} hide() {} setShape() {} setIcon() {}
  }
  class Tray extends EventEmitter { setToolTip() {} setContextMenu() {} }
  class Notification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; } show() { notifications.push(this.options); }
  }
  const screen = new EventEmitter(); screen.getAllDisplays = () => [];
  const image = { resize() { return this; } };
  const fake = { app, BrowserWindow: Window, Tray, Notification, screen, dialog: {},
    Menu: { buildFromTemplate: value => value }, ipcMain: { handle: (name, fn) => handlers.set(name, fn) },
    globalShortcut: { register: () => true, unregister() {}, unregisterAll() {} },
    nativeImage: { createFromPath: () => image, createEmpty: () => image } };
  const mainPath = path.join(root, "electron", "main.js"), loaded = new Module(mainPath);
  loaded.filename = mainPath; loaded.paths = Module._nodeModulePaths(path.dirname(mainPath));
  const originalRequire = loaded.require.bind(loaded);
  loaded.require = name => {
    if (name === "electron") return fake;
    if (name === "./tray-host.js") return { trayHostAvailable: () => true };
    if (name === "./startup.js") return { createStartupManager: () => ({ supported: false }) };
    if (name === "./local-api.js") return { startLocalApi: async () => ({ closeSync() {} }) };
    if (name === "./config-sync.js") return { createConfigSync: () => ({ localChanged() {}, close: async () => {} }), merge() {} };
    if (name === "./ai.js") return { createAiService: () => ({ testConfig: config => { tested = config; return { model: config.model, elapsedMs: 4 }; } }) };
    if (name === "./reminder-sound.js") return { ...audio, createReminderSound: () => audio.createReminderSound({ platform: "win32", run: (program, args, _options, done) => { calls.push({ program, args }); done(null); } }) };
    if (name === "./reminders.js") return { createReminderScheduler: options => (scheduler = createReminderScheduler({ ...options, now: () => clock })) };
    return originalRequire(name);
  };
  const previous = process.argv; process.argv = ["electron", ".", "--dev"];
  try { loaded._compile(fs.readFileSync(mainPath, "utf8"), mainPath); } finally { process.argv = previous; }
  for (let n = 0; n < 100 && !window && app.exitCode === undefined; n++) await flush();
  assert.ok(window, `initialization failed: ${app.exitCode}`);
  const invoke = (name, args = {}) => handlers.get(name)({ sender: window.webContents, senderFrame: window.webContents.mainFrame }, args);
  t.after(() => invoke("quit_app"));
  return { directory, calls, notifications, window, invoke, tick: () => scheduler.tick(), advance: () => clock += 60000, get tested() { return tested; } };
}
function dueState(id = "s", time = "11:00") {
  return { version: 2, sample: false, projects: [{ id: "p", name: "P", color: "blue" }],
    tasks: [{ id: "t", title: "T", project: "p", priority: "normal", date: "", time: "", notes: "", done: false, created: 1, completedAt: null, reminderAt: new Date(2026, 9, 14, 11).toISOString() }],
    schedules: [{ id, title: "S", start: `2026-10-14T${time}`, end: "2026-10-14T12:00", notes: "", done: false, created: 1, reminderMinutes: 0 }] };
}

test("real host: tray reminders use committed settings, silent schedule toast, durable sound dedup and preview IPC", async t => {
  const h = await host(t);
  assert.equal(h.invoke("load_state").settings.reminderSoundEnabled, true);
  assert.equal(h.invoke("load_state").runtime.devMode, true);
  assert.equal(h.invoke("window_toggle_devtools"), true);
  h.invoke("save_state", { state: dueState() }); await flush();
  assert.equal(h.calls.length, 1); // task and schedule due together: just schedule audio
  assert.deepEqual(h.notifications.map(item => item.silent), [false, true]);
  h.tick(); await flush(); assert.equal(h.calls.length, 1);
  let settings = h.invoke("load_state").settings;
  settings = h.invoke("update_settings", { settings: { ...settings, reminderSoundEnabled: false } });
  h.invoke("save_state", { state: dueState("muted") }); await flush(); assert.equal(h.calls.length, 1);
  const disk = fs.readFileSync(path.join(h.directory, "settings.json"), "utf8");
  assert.throws(() => h.invoke("update_settings", { settings: { ...settings, reminderSound: "bad" } }));
  assert.equal(fs.readFileSync(path.join(h.directory, "settings.json"), "utf8"), disk);
  assert.equal(h.invoke("load_state").settings.reminderSoundEnabled, false);
  h.invoke("update_settings", { settings: { ...settings, reminderSoundEnabled: true, reminderSound: "gentle" } });
  h.invoke("save_state", { state: dueState("latest", "11:01") }); await flush(); assert.equal(h.calls.length, 1);
  const settingsPath = path.join(h.directory, "settings.json"), savedPath = path.join(h.directory, "settings.saved.json");
  fs.renameSync(settingsPath, savedPath); fs.mkdirSync(settingsPath);
  assert.throws(() => h.invoke("update_settings", { settings: { ...settings, reminderSoundEnabled: true, reminderSound: "alarm" } }));
  assert.equal(h.invoke("load_state").settings.reminderSound, "gentle");
  fs.rmdirSync(settingsPath); fs.renameSync(savedPath, settingsPath);
  h.advance(); h.tick(); await flush(); assert.equal(h.calls.length, 2);
  assert.ok(h.calls[1].args.join(" ").includes("SystemAsterisk"));
  assert.equal(await h.invoke("preview_reminder_sound", { sound: "alarm" }), true); assert.equal(h.calls.length, 3);
  await assert.rejects(h.invoke("preview_reminder_sound", { sound: "bad" })); assert.equal(h.calls.length, 3);
  assert.deepEqual(h.invoke("test_ai_config", { config: { model: "stub-model" } }), { model: "stub-model", elapsedMs: 4 });
  assert.deepEqual(h.tested, { model: "stub-model" });
  let prevented = false;
  h.window.webContents.emit("context-menu", { preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
});

test("production denies devtools even with --dev; preload only exposes approved preview/config IPC", async t => {
  const h = await host(t, true);
  assert.equal(h.invoke("load_state").runtime.devMode, false);
  assert.equal(h.window.options.webPreferences.devTools, false);
  assert.throws(() => h.invoke("window_toggle_devtools"));
  let bridge;
  vm.runInNewContext(fs.readFileSync(path.join(root, "electron", "preload.js"), "utf8"), {
    require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => bridge = value }, ipcRenderer: { invoke: async (name, args) => ({ name, args }) } }),
  });
  for (const name of ["preview_reminder_sound", "test_ai_config"]) assert.equal((await bridge.invoke(name, { sound: "system" })).name, name);
  await assert.rejects(bridge.invoke("exec_script"));
});
