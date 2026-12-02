import test from 'node:test';
import assert from 'node:assert/strict';
import { app, KEY } from './dom-harness.js';
import { makeEmpty } from '../src/model.js';

async function uiFor(t, options) { const ui = await app(options); t.after(() => ui.close()); return ui; }

test('settings tabs expose one panel and preserve unsaved desktop fields across pages', async t => {
  const ui = await uiFor(t, { native: async command => command === 'load_state'
    ? { state: makeEmpty(), settings: {}, runtime: { storageWritable: true, warnings: [], trayAvailable: true } }
    : command === 'config_sync' ? { enabled: true, auto_sync: true, registered: true } : {} });
  await ui.click('#settingsButton');
  await ui.fill('#globalShortcut', 'Ctrl+Shift+M');
  for (const [tab, panel] of [['settingsSyncTab', 'configSync'], ['settingsSoundTab', 'settingsSoundPanel'], ['settingsBackupTab', 'settingsBackupPanel'], ['settingsAboutTab', 'settingsAboutPanel'], ['settingsGeneralTab', 'settingsGeneralPanel']]) {
    await ui.click(`#${tab}`);
    assert.equal(ui.get(`#${tab}`).getAttribute('aria-selected'), 'true');
    assert.deepEqual(ui.all('#settingsDialog [role="tabpanel"]').filter(el => !el.hidden).map(el => el.id), [panel]);
  }
  assert.equal(ui.get('#globalShortcut').value, 'Ctrl+Shift+M');
  await ui.click('#settingsSyncTab');
  assert.equal(ui.get('#configSyncEnabled').checked, true);
  assert.ok(ui.get('#configSync').querySelector('[data-ai-enable]'));
  await ui.click('#settingsGeneralTab');
  assert.equal(ui.get('#configSync').hidden, true);
});

test('task list and grid choice survives a new session without modifying tasks or native settings', async t => {
  const native = async command => command === 'load_state' ? { state: makeEmpty(), settings: {}, runtime: { warnings: [], storageWritable: true } } : {};
  const first = await uiFor(t, { native });
  await first.click('#gridView');
  assert.equal(first.get('#gridView').getAttribute('aria-pressed'), 'true');
  assert.equal(first.get('#taskList').classList.contains('grid-view'), true);
  assert.equal(first.nativeCalls.some(call => ['save_state', 'update_settings'].includes(call.command)), false);
  const taskViewRaw = first.window.localStorage.getItem('shixu-task-view-v1');
  const second = await uiFor(t, { native, taskViewRaw });
  assert.equal(second.get('#gridView').getAttribute('aria-pressed'), 'true');
  await second.click('#listView');
  const third = await uiFor(t, { taskViewRaw: second.window.localStorage.getItem('shixu-task-view-v1') });
  assert.equal(third.get('#listView').getAttribute('aria-pressed'), 'true');
  const tasksBefore = third.window.localStorage.getItem(KEY);
  await third.click('#gridView');
  assert.equal(third.window.localStorage.getItem(KEY), tasksBefore);
});

test('invalid view preference falls back to list', async t => {
  const ui = await uiFor(t, { taskViewRaw: 'invalid' });
  assert.equal(ui.get('#listView').getAttribute('aria-pressed'), 'true');
});
