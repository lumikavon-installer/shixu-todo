import test from 'node:test';
import assert from 'node:assert/strict';
import { app, flush, seed } from './dom-harness.js';
import { makeEmpty, ensureDefaultProject, getDefaultProjectId } from '../src/model.js';

async function uiFor(t, options) { const ui = await app(options); t.after(() => ui.close()); return ui; }
async function nativeUi(t, handle = () => {}, { devMode = false } = {}) {
  let settings = { globalShortcut: 'Alt+M', closeToTray: true, startAtLogin: false, reminderSoundEnabled: true, reminderSound: 'system' };
  return uiFor(t, { native: async (command, args) => {
    if (command === 'load_state') return { state: makeEmpty(), settings, runtime: { storageWritable: true, trayAvailable: true, warnings: [], devMode } };
    if (command === 'ai_get_config') return { configured: true, hasApiKey: true, baseUrl: 'https://example.invalid/v1', model: 'saved-model' };
    if (command === 'update_settings') { settings = args.settings; return settings; }
    if (command === 'window_is_maximized') return false;
    return handle(command, args);
  } });
}
function context(ui, selector) {
  const event = new ui.window.MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 120, clientY: 160 });
  ui.get(selector).dispatchEvent(event); return event;
}

test('requested defaults: every new-task entry leaves dates blank and selects fixed default, editing preserves fields', async t => {
  const ui = await uiFor(t);
  for (const selector of ['[data-view="today"]', '[data-view="upcoming"]', '[data-view="project:work"]', '#calendarGrid [data-date="2026-10-20"]']) {
    await ui.click(selector); await ui.click('#newTask');
    assert.equal(ui.get('#taskDate').value, ''); assert.equal(ui.get('#taskTime').value, '');
    assert.equal(ui.get('#taskProject').selectedOptions[0].textContent, '默认清单');
    await ui.cancel('#taskDialog');
  }
  await ui.click('[data-view="all"]');
  const existing = seed.tasks.find(task => !task.done);
  await ui.click(`.row-edit[data-edit="${existing.id}"]`);
  assert.equal(ui.get('#taskDate').value, existing.date); assert.equal(ui.get('#taskProject').value, existing.project);
});

test('requested default migration: preserves old tasks and colliding project IDs without startup writes', async t => {
  const source = structuredClone(seed); source.projects.push({ id: 'default', name: '旧项目', color: 'blue' });
  const ui = await uiFor(t, { state: source });
  assert.deepEqual(ui.state(), source, 'read-only boot does not rewrite legacy bytes');
  await ui.create('默认归属');
  const saved = ui.state(), created = saved.tasks.find(task => task.title === '默认归属');
  assert.equal(created.project, getDefaultProjectId(ensureDefaultProject(source)));
  assert.equal(saved.projects.find(project => project.id === 'default').name, '旧项目');
  for (const task of source.tasks) assert.equal(saved.tasks.find(item => item.id === task.id).project, task.project);
  const fixed = ui.get(`[data-project-edit="${created.project}"]`); assert.equal(fixed.hidden, true);
  fixed.click(); await flush(); assert.equal(ui.open('#projectDialog'), false);
});

test('requested task actions: separate icon controls edit or confirm deletion, cancellation and undo are safe', async t => {
  const ui = await uiFor(t); await ui.click('[data-view="all"]');
  const task = seed.tasks.find(task => !task.done);
  assert.equal(ui.get(`.row-edit[data-edit="${task.id}"] svg`).getAttribute('viewBox'), '0 0 24 24');
  await ui.click(`[data-delete="${task.id}"]`); assert.equal(ui.open('#taskDialog'), false); assert.equal(ui.open('#confirmDialog'), true);
  await ui.click('#confirmCancel'); assert.ok(ui.state().tasks.some(item => item.id === task.id));
  await ui.click(`[data-delete="${task.id}"]`); await ui.click('#confirmAccept'); assert.ok(!ui.state().tasks.some(item => item.id === task.id));
  await ui.click('#undoButton'); assert.deepEqual(ui.state().tasks.find(item => item.id === task.id), ensureDefaultProject(seed).tasks.find(item => item.id === task.id));
});

test('requested calendar: custom menu creates chosen date, not stale schedule filter; global native menu prevented', async t => {
  const ui = await uiFor(t, { state: makeEmpty() });
  assert.equal(context(ui, '#pageTitle').defaultPrevented, true); assert.equal(ui.get('#calendarContextMenu').hidden, true);
  await ui.click('[data-view="schedule"]'); await ui.fill('#scheduleDate', '2026-10-01');
  assert.equal(context(ui, '#calendarGrid [data-date="2026-10-20"]').defaultPrevented, true);
  assert.equal(ui.get('#calendarContextMenu').hidden, false); assert.match(ui.text('#calendarAddSchedule'), /2026-10-20/);
  await ui.click('#calendarAddSchedule'); assert.equal(ui.open('#scheduleDialog'), true);
  assert.match(ui.get('#scheduleStart').value, /^2026-10-20T/); assert.match(ui.get('#scheduleEnd').value, /^2026-10-20T/);
  await ui.fill('#scheduleTitle', '右键安排'); await ui.click('#saveSchedule');
  assert.equal(ui.state().schedules[0].start.slice(0, 10), '2026-10-20');
});

test('requested calendar: compact modal and keyboard context menu support creation and Escape dismissal', async t => {
  const ui = await uiFor(t, { state: makeEmpty(), width: 390 });
  await ui.click('#calendarButton'); const selector = '#mobileCalendarGrid [data-date="2026-10-21"]';
  ui.get(selector).focus(); await ui.key('F10', { shiftKey: true }); assert.equal(ui.get('#calendarContextMenu').hidden, false);
  await ui.key('Escape'); assert.equal(ui.get('#calendarContextMenu').hidden, true); assert.equal(ui.open('#calendarDialog'), true);
  context(ui, selector); await ui.click('#calendarAddSchedule'); assert.equal(ui.open('#calendarDialog'), false);
  assert.equal(ui.open('#scheduleDialog'), true); assert.match(ui.get('#scheduleStart').value, /^2026-10-21T/);
});

test('requested API test: current unsaved values, blank saved key, no save or private context, pending and success feedback', async t => {
  let resolve;
  const ui = await nativeUi(t, command => command === 'test_ai_config' ? new Promise(done => { resolve = done; }) : undefined);
  await ui.click('#settingsButton'); await ui.click('#settingsAiTab'); await ui.fill('#aiModel', 'draft-model'); await ui.click('#testAiConfig');
  assert.equal(ui.get('#testAiConfig').disabled, true); assert.equal(ui.get('#saveAiConfig').disabled, true); assert.match(ui.text('#aiTestResult'), /正在测试/);
  const call = ui.nativeCalls.find(call => call.command === 'test_ai_config');
  assert.deepEqual(JSON.parse(JSON.stringify(call.args)), { config: { baseUrl: 'https://example.invalid/v1', model: 'draft-model', apiKey: '' } });
  assert.equal(ui.nativeCalls.some(call => call.command === 'ai_save_config'), false);
  resolve({ model: 'draft-model', elapsedMs: 12 }); await flush();
  assert.equal(ui.get('#testAiConfig').disabled, false); assert.equal(ui.get('#aiTestResult').dataset.state, 'success');
  assert.match(ui.text('#aiTestResult'), /请保存/); assert.equal(ui.get('#aiConfigSaved').hidden, true);
  await ui.fill('#aiModel', 'another-model'); assert.equal(ui.get('#aiTestResult').hidden, true);
});

test('requested API test: safe error does not clear input or claim success; browser preview cannot request', async t => {
  const ui = await nativeUi(t, command => { if (command === 'test_ai_config') throw new Error('API 鉴权失败（HTTP 401）'); });
  await ui.click('#settingsButton'); await ui.click('#settingsAiTab'); await ui.fill('#aiApiKey', 'synthetic-key'); await ui.click('#testAiConfig');
  assert.equal(ui.get('#aiTestResult').dataset.state, 'error'); assert.match(ui.text('#aiTestResult'), /401/); assert.equal(ui.get('#aiApiKey').value, 'synthetic-key');
  assert.equal(ui.get('#aiConfigSaved').hidden, true);
  const browser = await uiFor(t); await browser.click('#settingsButton'); await browser.click('#settingsAiTab'); assert.equal(browser.get('#testAiConfig').disabled, true);
});

test('requested API test: completed old request cannot populate a reopened settings session', async t => {
  let resolve;
  const ui = await nativeUi(t, command => command === 'test_ai_config' ? new Promise(done => { resolve = done; }) : undefined);
  await ui.click('#settingsButton'); await ui.click('#settingsAiTab'); await ui.click('#testAiConfig');
  await ui.cancel('#settingsDialog'); await ui.click('#settingsButton'); await ui.click('#settingsAiTab');
  resolve({ model: 'old-result', elapsedMs: 10 }); await flush(); assert.equal(ui.get('#aiTestResult').hidden, true);
});

test('requested sound: preview chosen sound once, persist selection and mute without suppressing text reminders', async t => {
  const ui = await nativeUi(t, command => command === 'preview_reminder_sound' ? true : undefined);
  await ui.click('#settingsButton'); await ui.select('#reminderSound', 'alarm'); await ui.click('#previewReminderSound');
  assert.deepEqual(JSON.parse(JSON.stringify(ui.nativeCalls.find(call => call.command === 'preview_reminder_sound').args)), { sound: 'alarm' });
  ui.get('#reminderSoundEnabled').checked = false; ui.get('#reminderSoundEnabled').dispatchEvent(new ui.window.Event('change'));
  assert.equal(ui.get('#previewReminderSound').disabled, true); await ui.click('#saveSettings');
  const saved = ui.nativeCalls.find(call => call.command === 'update_settings').args.settings;
  assert.equal(saved.reminderSoundEnabled, false); assert.equal(saved.reminderSound, 'alarm');
  await ui.click('#settingsButton'); assert.equal(ui.get('#reminderSoundEnabled').checked, false); assert.equal(ui.get('#reminderSound').value, 'alarm');
  await ui.emitNative('reminder', { kind: 'schedule', title: '静音日程' }); assert.match(ui.text('#toastMessage'), /静音日程/);
});

test('requested devtools: visible and functional only in native developer runtime', async t => {
  const dev = await nativeUi(t, command => command === 'window_toggle_devtools' ? true : undefined, { devMode: true });
  assert.equal(dev.get('#devtoolsToggle').hidden, false); await dev.click('#devtoolsToggle'); assert.equal(dev.get('#devtoolsToggle').getAttribute('aria-pressed'), 'true');
  const prod = await nativeUi(t); assert.equal(prod.get('#devtoolsToggle').hidden, true); await prod.click('#devtoolsToggle');
  assert.equal(prod.nativeCalls.some(call => call.command === 'window_toggle_devtools'), false);
});
