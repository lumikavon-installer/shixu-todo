import test from 'node:test';
import assert from 'node:assert/strict';
import { app, flush } from './dom-harness.js';
import { DEFAULT_SETTINGS } from '../src/storage.js';

test('main preference status follows the bridge and settings without exposing private values', async t => {
  let view = { registered: true, enabled: false, auto_sync: false, manager_auto_sync: false, running: false };
  let completeRun;
  const ui = await app({ native: async (command, args) => {
    if (command === 'load_state') return { state: null, settings: { ...DEFAULT_SETTINGS }, runtime: { trayAvailable: true, warnings: [], storageWritable: true } };
    if (command === 'config_sync') {
      if (args.configId === 'ai') return { registered: true, enabled: false };
      if (args.action === 'run') return new Promise(resolve => { completeRun = resolve; });
      if (args.action === 'enable') view = { ...view, enabled: args.enabled };
      return view;
    }
    if (command === 'window_is_maximized') return false;
  } });
  t.after(() => ui.close());
  assert.equal(ui.text('#mainConfigSyncStatus'), '偏好同步：未启用');
  await ui.click('#mainConfigSync');
  assert.equal(ui.get('#settingsSyncTab').getAttribute('aria-selected'), 'true');
  assert.match(ui.text('#configSyncStatus'), /偏好同步：未启用/);
  await ui.click('#configSyncEnabled');
  assert.equal(ui.text('#mainConfigSyncStatus'), '偏好同步：已启用');
  await ui.click('#settingsGeneralTab');
  await ui.fill('#globalShortcut', 'Ctrl+Shift+M');
  await ui.click('#mainConfigSync');
  assert.equal(ui.get('#globalShortcut').value, 'Ctrl+Shift+M');
  await ui.click('[data-sync-action="run"]');
  assert.equal(ui.text('#mainConfigSyncStatus'), '偏好同步：同步中');
  assert.match(ui.text('#configSyncStatus'), /偏好同步：同步中/);
  completeRun(view);
  await flush();
  assert.equal(ui.text('#mainConfigSyncStatus'), '偏好同步：已启用');
  for (const [next, label] of [
    [{ ...view, running: true }, '管理器同步中'],
    [{ ...view, error_code: 'AGENT_UNAVAILABLE' }, '管理器离线'],
    [{ ...view, error_code: 'SYNC_NETWORK' }, '同步错误'],
    [{ ...view, registered: false }, '等待注册'],
  ]) {
    view = next;
    await ui.click('[data-sync-action="status"]');
    assert.equal(ui.text('#mainConfigSyncStatus'), `偏好同步：${label}`);
    assert.match(ui.text('#configSyncStatus'), new RegExp(`偏好同步：${label}`));
  }
  view = { ...view, error_code: 'private-secret', last_synced_at: 'private-secret' };
  await ui.click('[data-sync-action="status"]');
  assert.equal(ui.text('#configSyncError'), 'SYNC_FAILED');
  assert.doesNotMatch(ui.get('#settingsDialog').textContent, /private-secret/);
  assert.doesNotMatch(ui.get('#mainConfigSync').textContent, /private-secret/);
});

test('AI sync failure is visible on the main status and explains manager-encrypted configuration', async t => {
  const ui = await app({ native: async (command, args) => {
    if (command === 'load_state') return { state: null, settings: { ...DEFAULT_SETTINGS }, runtime: { warnings: [], storageWritable: true } };
    if (command === 'config_sync') {
      if (args.configId === 'ai') throw new Error('SYNC_CONFIG');
      return { registered: true, enabled: true };
    }
    if (command === 'window_is_maximized') return false;
  } });
  t.after(() => ui.close());
  assert.equal(ui.text('#mainConfigSyncStatus'), '偏好同步：同步错误');
  assert.match(ui.get('#configSync').textContent, /管理器加密密钥/);
});

test('main preference status handles an unavailable bridge and browser preview', async t => {
  const ui = await app({ native: async command => {
    if (command === 'load_state') return { state: null, settings: { ...DEFAULT_SETTINGS }, runtime: { warnings: [], storageWritable: true } };
    if (command === 'config_sync') throw new Error('AGENT_UNAVAILABLE private-secret');
    if (command === 'window_is_maximized') return false;
  } });
  t.after(() => ui.close());
  assert.equal(ui.text('#mainConfigSyncStatus'), '偏好同步：管理器离线');
  await ui.click('#mainConfigSync');
  assert.equal(ui.text('#configSyncError'), 'AGENT_UNAVAILABLE');
  const preview = await app();
  t.after(() => preview.close());
  assert.equal(preview.text('#mainConfigSyncStatus'), '偏好同步：桌面版可用');
});
