import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { app } from './dom-harness.js';
import { DEFAULT_SETTINGS } from '../src/storage.js';
const { createConfigSync, portable, digest, merge } = createRequire(import.meta.url)('../electron/config-sync.js');

test('Electron portable merge preserves local launch and rejects stale, untyped, and extra input', () => {
  const local = { ...DEFAULT_SETTINGS, startAtLogin: true };
  const expected = digest(portable(local));
  const incoming = { ...portable(local), silentStart: true };
  const saved = merge(local, incoming, expected);
  assert.equal(saved.startAtLogin, true);
  assert.equal(saved.silentStart, true);
  assert.equal(portable(local).startAtLogin, undefined);
  assert.throws(() => merge(saved, incoming, expected), /SYNC_LOCAL_CHANGED/);
  assert.throws(() => merge(local, { ...incoming, startAtLogin: false }, expected), /SYNC_CONFIG/);
  assert.throws(() => merge(local, { ...incoming, silentStart: 'yes' }, expected), /SYNC_CONFIG/);
  assert.equal(digest({ b: false, a: true }), digest({ a: true, b: false }));
});
test('Electron answers native callbacks while a manual sync request is waiting', { timeout: 15000 }, async t => {
  let settings = { ...DEFAULT_SETTINGS, startAtLogin: true };
  const errors = [];
  const bridge = createConfigSync({ executable: process.execPath,
    stateDir: fileURLToPath(new URL('./fixtures/config-sync-peer.cjs', import.meta.url)),
    read: () => settings, apply: (value, expected) => { settings = merge(settings, value, expected); },
    onError: code => errors.push(code) });
  t.after(() => bridge.close());
  const status = await bridge.invoke({ action: 'run' });
  assert.equal(status.registered, true);
  assert.equal(settings.silentStart, true);
  assert.equal(settings.startAtLogin, true);
  assert.deepEqual(errors, []);
  assert.deepEqual(await bridge.close(), { code: 0, signal: null });
});

test('Electron routes the AI adapter separately and only returns sanitized status', { timeout: 15000 }, async t => {
  let ai = { baseUrl: 'https://example.test', model: 'local-model', apiKey: 'synthetic-secret' };
  const bridge = createConfigSync({ executable: process.execPath,
    stateDir: fileURLToPath(new URL('./fixtures/config-sync-peer.cjs', import.meta.url)),
    read: () => { throw new Error('wrong adapter'); }, apply: () => { throw new Error('wrong adapter'); },
    aiRead: () => ai, aiApply: (value, expected) => { assert.equal(digest(ai), expected); ai = value; },
    onError: () => assert.fail('bridge error') });
  t.after(() => bridge.close());
  const view = await bridge.invoke({ action: 'run', configId: 'ai' });
  assert.equal(ai.model, 'remote-model');
  assert.equal(ai.apiKey, 'synthetic-secret');
  assert.doesNotMatch(JSON.stringify(view), /synthetic-secret/);
});

test('native sync refreshes clean settings, preserves dirty drafts and exposes scoped controls', async t => {
  let settings = { ...DEFAULT_SETTINGS };
  const operations = [];
  const ui = await app({ native: async (command, args) => {
    if (command === 'load_state') return { state: null, settings: { ...settings }, runtime: { trayAvailable: true, warnings: [], storageWritable: true } };
    if (command === 'config_sync') {
      operations.push(args);
      return { registered: true, enabled: true, auto_sync: false, manager_auto_sync: false, last_synced_at: null, error_code: 'AGENT_UNAVAILABLE' };
    }
    if (command === 'window_is_maximized') return false;
  } });
  t.after(() => ui.close());
  await ui.click('#settingsButton');
  assert.match(ui.text('#configSyncError'), /AGENT_UNAVAILABLE/);
  settings.reminderSound = 'gentle';
  await ui.emitNative('settings-changed', settings);
  assert.equal(ui.get('#reminderSound').value, 'gentle');
  await ui.fill('#globalShortcut', 'Ctrl+Shift+M');
  settings.globalShortcut = 'Alt+J';
  await ui.emitNative('settings-changed', settings);
  assert.equal(ui.get('#globalShortcut').value, 'Ctrl+Shift+M');
  await ui.click('[data-sync-action="run"]');
  await ui.click('#configSyncAuto');
  assert.equal(operations.at(-2).action, 'run');
  assert.deepEqual(JSON.parse(JSON.stringify(operations.at(-1))), { action: 'auto', enabled: true });
  assert.deepEqual(ui.errors, []);
});

test('AI sync controls disclose the key and enable only the AI item', async t => {
  const operations = [];
  const ui = await app({ native: async (command, args) => {
    if (command === 'load_state') return { state: null, settings: { ...DEFAULT_SETTINGS }, runtime: { warnings: [], storageWritable: true } };
    if (command === 'config_sync') {
      operations.push(args);
      return { registered: true, enabled: args.action === 'enable' && args.enabled, auto_sync: false };
    }
    if (command === 'window_is_maximized') return false;
  } });
  t.after(() => ui.close());
  await ui.click('#settingsButton');
  const panel = ui.get('#configSync').querySelector('.settings-section');
  assert.match(panel.textContent, /API 密钥/);
  assert.equal(panel.querySelector('input').checked, false);
  panel.querySelector('input').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.ok(operations.some(args => args.action === 'enable' && args.configId === 'ai' && args.enabled === true));
});
