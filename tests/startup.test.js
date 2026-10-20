import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { app as domApp } from './dom-harness.js';
import { makeEmpty } from '../src/model.js';
const require = createRequire(import.meta.url);
const { createStartupManager, desktopArgument } = require('../electron/startup.js');
const { normalizeSettings } = require('../electron/reminder-sound.js');
const { trayHostAvailable } = require("../electron/tray-host.js");

function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shixu-startup-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test("Linux tray availability requires a real host and falls back conservatively when probing fails", () => {
  assert.equal(trayHostAvailable({ platform: "win32", run() { throw new Error("must not probe"); } }), true);
  assert.equal(trayHostAvailable({ platform: "linux", run: () => "(<true>,)" }), true);
  assert.equal(trayHostAvailable({ platform: "linux", run: () => "(<false>,)" }), false);
  const calls = [];
  assert.equal(trayHostAvailable({ platform: "linux", run(program, args, options) {
    calls.push(program); assert.equal(options.timeout, 1500);
    assert.ok(args.some(arg => arg.includes("IsStatusNotifierHostRegistered")));
    if (program === "gdbus") throw new Error("missing client");
    return "variant boolean true";
  } }), true);
  assert.deepEqual(calls, ["gdbus", "dbus-send"]);
  assert.equal(trayHostAvailable({ platform: "linux", run() { throw new Error("no session bus"); } }), false);
});

test('legacy settings gain disabled startup defaults and startup flags require booleans', () => {
  assert.equal(normalizeSettings({}).startAtLogin, false);
  assert.equal(normalizeSettings({}).silentStart, false);
  assert.equal(normalizeSettings({ startAtLogin: true, silentStart: true }).silentStart, true);
  for (const input of [{ silentStart: 'true' }, { silentStart: 1 }, { startAtLogin: null }]) {
    assert.throws(() => normalizeSettings(input), /布尔值/);
  }
});

test('Windows login settings use identical query arguments, quoted development paths, and current-user registration', () => {
  let state = { openAtLogin: false }, query, update;
  const app = { isPackaged: false, getAppPath: () => 'C:\\拾序 Test\\app',
    getLoginItemSettings(options) { query = options; return state; },
    setLoginItemSettings(options) { update = options; state = { openAtLogin: options.openAtLogin }; } };
  const startup = createStartupManager({ app, platform: 'win32', executable: 'C:\\Program Files\\Electron\\electron.exe' });
  const previous = startup.snapshot();
  startup.setEnabled(true);
  assert.equal(update.openAtLogin, true);
  assert.equal(update.enabled, true);
  assert.equal(update.name, 'com.shixu.todo');
  assert.equal(update.path, query.path);
  assert.deepEqual(update.args, query.args);
  assert.deepEqual(update.args, ['"C:\\拾序 Test\\app"', '--autostart']);
  startup.restore(previous);
  assert.equal(startup.snapshot().enabled, false);
  app.isPackaged = true;
  createStartupManager({ app, platform: 'win32' }).setEnabled(true);
  assert.deepEqual(update.args, ['--autostart']);
  state = { openAtLogin: true, launchItems: [{ name: 'com.shixu.todo', scope: 'user', enabled: false }] };
  assert.equal(startup.snapshot().enabled, false, 'honor Windows startup approval');
  state = { openAtLogin: false, launchItems: [{ name: "com.shixu.todo", scope: "user", enabled: true }] };
  assert.equal(startup.snapshot().enabled, true, "named login-item readback wins over Electron openAtLogin mismatch");
});

test('macOS uses native login registration and unavailable runtimes fail explicitly', () => {
  let value = false, written;
  const app = { isPackaged: true, getLoginItemSettings: () => ({ openAtLogin: value }),
    setLoginItemSettings(options) { written = options; value = options.openAtLogin; } };
  const startup = createStartupManager({ app, platform: 'darwin' });
  startup.setEnabled(true);
  assert.equal(startup.snapshot().enabled, true);
  assert.equal(Object.hasOwn(written, 'openAsHidden'), false, 'silent startup is controlled by the application');
  startup.setEnabled(false);
  assert.equal(startup.snapshot().enabled, false);
  const unsupported = createStartupManager({ app: {}, platform: 'unsupported' });
  assert.equal(unsupported.supported, false);
  assert.throws(() => unsupported.setEnabled(true), /不支持/);
  const denied = createStartupManager({ platform: 'win32', app: {
    getLoginItemSettings: () => ({ openAtLogin: false }), setLoginItemSettings() {} } });
  assert.throws(() => denied.setEnabled(true), /系统未应用/);
});

test('Linux registration uses persistent AppImage path, escaped Exec, XDG location, and exact rollback bytes', t => {
  const directory = temporary(t);
  const config = path.join(directory, 'config');
  const file = path.join(config, 'autostart', 'com.shixu.todo.desktop');
  const startup = createStartupManager({ app: { isPackaged: true }, platform: 'linux', home: directory,
    executable: '/tmp/.mount_shixu/shixu-todo', env: { XDG_CONFIG_HOME: config, APPIMAGE: '/opt/拾序 App 100%.AppImage' } });
  const empty = startup.snapshot();
  assert.equal(empty.enabled, false);
  startup.setEnabled(true);
  const text = fs.readFileSync(file, 'utf8');
  assert.match(text, /Exec="\/opt\/拾序 App 100%%\.AppImage" "--autostart"/);
  assert.equal(startup.snapshot().enabled, true);
  startup.restore(empty);
  assert.equal(fs.existsSync(file), false);
  fs.writeFileSync(file, '[Desktop Entry]\nType=Application\nExec="/old app"\nHidden=true\n# preserve this\n');
  const disabled = startup.snapshot();
  assert.equal(disabled.enabled, false);
  startup.setEnabled(true);
  startup.restore(disabled);
  assert.deepEqual(fs.readFileSync(file), disabled.contents);
  startup.setEnabled(false);
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => desktopArgument('/tmp/app\nExec=evil'), /不支持/);
  assert.equal(desktopArgument('/tmp/$HOME`x"\\'), '"/tmp/\\\\$HOME\\\\`x\\\\"\\\\\\\\"');
});

test('Linux development registration passes the app directory and ignores relative XDG_CONFIG_HOME', t => {
  const directory = temporary(t);
  const startup = createStartupManager({ app: { isPackaged: false, getAppPath: () => '/source/拾序 app' },
    platform: 'linux', home: directory, executable: '/opt/electron', env: { XDG_CONFIG_HOME: 'relative' } });
  startup.setEnabled(true);
  const file = path.join(directory, '.config', 'autostart', 'com.shixu.todo.desktop');
  assert.match(fs.readFileSync(file, 'utf8'), /Exec="\/opt\/electron" "\/source\/拾序 app" "--autostart"/);
  startup.setEnabled(false);
  fs.mkdirSync(file);
  assert.throws(() => startup.setEnabled(true), /普通文件/);
});

async function nativeUi(t, { fail = false, available = true } = {}) {
  let settings = normalizeSettings({});
  const ui = await domApp({ native: async (command, args) => {
    if (command === 'load_state') return { state: makeEmpty(), settings, runtime: { storageWritable: true,
      trayAvailable: true, startAtLoginAvailable: available, warnings: [] } };
    if (command === 'update_settings') {
      if (fail) throw new Error('系统未应用开机自启动设置');
      settings = args.settings; return settings;
    }
    if (command === 'window_is_maximized') return false;
    if (command === 'ai_get_config') return { configured: false, hasApiKey: false, baseUrl: '', model: '' };
  } });
  t.after(() => ui.close());
  return ui;
}

test('settings switches save independently, reopen with saved values, and participate in draft confirmation', async t => {
  const ui = await nativeUi(t);
  await ui.click('#settingsButton');
  await ui.click('#silentStart');
  await ui.click('#saveSettings');
  let saved = ui.nativeCalls.filter(call => call.command === 'update_settings').at(-1).args.settings;
  assert.equal(saved.silentStart, true);
  assert.equal(saved.startAtLogin, false);
  await ui.click('#settingsButton');
  assert.equal(ui.get('#silentStart').checked, true);
  await ui.click('#startAtLogin');
  await ui.cancel('#settingsDialog');
  assert.equal(ui.open('#confirmDialog'), true);
  await ui.click('#confirmCancel');
  await ui.click('#saveSettings');
  saved = ui.nativeCalls.filter(call => call.command === 'update_settings').at(-1).args.settings;
  assert.equal(saved.startAtLogin, true);
  assert.equal(saved.silentStart, true);
  await ui.click('#settingsButton');
  assert.equal(ui.get('#startAtLogin').checked, true);
});

test('failed startup save retains the draft and reports failure; preview disables desktop-only switches', async t => {
  const ui = await nativeUi(t, { fail: true });
  await ui.click('#settingsButton'); await ui.click('#startAtLogin'); await ui.click('#saveSettings');
  assert.equal(ui.open('#settingsDialog'), true);
  assert.equal(ui.get('#startAtLogin').checked, true);
  assert.match(ui.text('#settingsError'), /未能保存.*系统未应用/);
  assert.doesNotMatch(ui.text('#toastMessage'), /设置已保存/);
  const preview = await domApp(); t.after(() => preview.close());
  await preview.click('#settingsButton');
  assert.equal(preview.get('#startAtLogin').disabled, true);
  assert.equal(preview.get('#silentStart').disabled, true);
  const unsupported = await nativeUi(t, { available: false });
  await unsupported.click('#settingsButton');
  assert.equal(unsupported.get('#startAtLogin').disabled, true);
  assert.equal(unsupported.get('#silentStart').disabled, false);
});
