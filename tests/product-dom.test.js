import test from 'node:test';
import assert from 'node:assert/strict';
import { app, seed, KEY, flush } from './dom-harness.js';
import { makeEmpty, BACKUP_KEY, normalizeState, ensureDefaultProject, getDefaultProjectId } from '../src/model.js';

async function withApp(t, options) { const ui = await app(options); t.after(() => ui.close()); return ui; }
const pendingTitles = ui => ui.all('#taskList .task-title').map(el => el.textContent);

test('DOM: seeded reference counts, Chinese date, calendar markers and 25% progress', async t => {
  const ui = await withApp(t);
  assert.equal(ui.text("#pageTitle"), "所有任务");
  await ui.click('[data-view="today"]');
  assert.match(ui.text('#eyebrow'), /2026年10月13日 · 星期二/);
  assert.deepEqual(['today','upcoming','all','completed'].map(v => ui.text(`[data-view="${v}"] .nav-count`)), ['6','3','10','2']);
  assert.equal(ui.all('#taskList .task-row').length, 6);
  assert.match(ui.get('#progressCard').getAttribute('aria-label'), /2项已完成，共8项，完成度25%/);
  assert.equal(ui.text('#calendarGrid [aria-current="date"]'), '13');
  assert.equal(ui.all('#upcomingPreview .upcoming-item').length, 3);
  assert.deepEqual(ui.errors, []);
});

test('DOM: empty first run does not silently insert demonstration tasks', async t => {
  const ui = await withApp(t, { state: null });
  assert.equal(ui.all('#taskList .task-row').length, 0);
  assert.match(ui.text('#taskList'), /轻轻松松/);
  assert.equal(ui.get('#loadDemo').hidden, false);
  assert.equal(ui.state(), null);
  await ui.click('#loadDemo'); assert.equal(ui.open('#confirmDialog'), true);
  await ui.click('#confirmCancel'); assert.equal(ui.state(), null);
  await ui.click('#loadDemo'); await ui.click('#confirmAccept');
  assert.equal(ui.state().tasks.length, 12);
  assert.equal(ui.state().sample, true);
  assert.match(ui.text('#totalCount'), /示例任务/);
});

test('DOM: create task with notes/date/time/list/priority and edit all fields', async t => {
  const ui = await withApp(t);
  await ui.create('QA 新任务', { taskNotes: '中文备注\nsecond line', taskDate: '2026-10-14', taskTime: '09:30', taskProject: 'work', taskPriority: 'high' });
  assert.equal(ui.open('#taskDialog'), false);
  const created = ui.state().tasks.find(x => x.title === 'QA 新任务');
  assert.ok(created); assert.equal(created.notes, '中文备注\nsecond line'); assert.equal(created.time, '09:30');
  await ui.click('[data-view="all"]'); await ui.click(`.task-content[data-edit="${created.id}"]`);
  assert.equal(ui.get('#taskNotes').value, created.notes);
  await ui.fill('#taskTitle', 'QA 编辑后'); await ui.fill('#taskDate', ''); await ui.fill('#taskTime', '');
  await ui.fill('#taskNotes', '修改的备注'); await ui.select('#taskProject', 'life'); await ui.select('#taskPriority', 'low'); await ui.click('#saveTask');
  const edited = ui.state().tasks.find(x => x.id === created.id);
  assert.equal(edited.title, 'QA 编辑后'); assert.equal(edited.project, 'life'); assert.equal(edited.priority, 'low'); assert.equal(edited.date, ''); assert.equal(edited.notes, '修改的备注');
});

test('DOM: completion, reopening, delete and undo preserve the full task', async t => {
  const ui = await withApp(t); const original = structuredClone(normalizeState(seed).tasks[0]);
  await ui.click(`[data-toggle="${original.id}"]`);
  const completed = ui.state().tasks.find(x => x.id === original.id); assert.equal(completed.done, true); assert.equal(completed.completedAt, '2026-10-13T10:00:00.000Z');
  await ui.click('[data-view="completed"]'); await ui.click(`[data-toggle="${original.id}"]`);
  assert.equal(ui.state().tasks.find(x => x.id === original.id).done, false);
  assert.equal(ui.state().tasks.find(x => x.id === original.id).completedAt, null);
  await ui.click('[data-view="all"]'); await ui.click(`.task-content[data-edit="${original.id}"]`); await ui.click('#deleteTask');
  assert.equal(ui.state().tasks.some(x => x.id === original.id), false);
  await ui.click('#undoButton');
  assert.deepEqual(ui.state().tasks.find(x => x.id === original.id), original);
});

test('DOM: blank title and time without date stay editable without writing', async t => {
  const ui = await withApp(t); const original = JSON.stringify(ui.state());
  await ui.click('#newTask'); await ui.fill('#taskTitle', '   '); await ui.click('#saveTask');
  assert.equal(ui.open('#taskDialog'), true); assert.match(ui.get('#taskTitle').validationMessage, /空格/);
  await ui.fill('#taskTitle', '有效标题'); await ui.fill('#taskDate', ''); await ui.fill('#taskTime', '12:00'); await ui.click('#saveTask');
  assert.equal(ui.open('#taskDialog'), true); assert.match(ui.get('#taskTime').validationMessage, /日期/); assert.equal(JSON.stringify(ui.state()), original);
  await ui.fill('#taskTime', ''); await ui.key('Enter', { ctrlKey: true });
  assert.equal(ui.open('#taskDialog'), false); assert.equal(ui.state().tasks.length, 13);
});

test('DOM: dirty close offers cancel/confirm; repeat opens reset unsaved values', async t => {
  const ui = await withApp(t); const original = JSON.stringify(ui.state());
  for (let i = 0; i < 5; i++) {
    await ui.click('#newTask'); assert.equal(ui.get('#taskTitle').value, ''); await ui.fill('#taskTitle', `discard ${i}`);
    await ui.cancel('#taskDialog'); assert.equal(ui.open('#confirmDialog'), true);
    await ui.click('#confirmCancel'); assert.equal(ui.open('#taskDialog'), true); assert.equal(ui.get('#taskTitle').value, `discard ${i}`);
    await ui.click('#taskDialog .close-dialog'); await ui.click('#confirmAccept'); assert.equal(ui.open('#taskDialog'), false);
    await ui.click('#searchTrigger'); await ui.cancel('#searchDialog'); assert.equal(ui.open('#searchDialog'), false);
  }
  assert.equal(JSON.stringify(ui.state()), original);
});

test('DOM: keyboard new/search/save and priority tab navigation', async t => {
  const ui = await withApp(t); ui.document.body.focus();
  await ui.key('n'); assert.equal(ui.open('#taskDialog'), true); assert.equal(ui.document.activeElement.id, 'taskTitle');
  await ui.fill('#taskTitle', 'QA keyboard'); await ui.key('Enter', { ctrlKey: true }); assert.equal(ui.open('#taskDialog'), false);
  ui.get('#newTask').focus(); await ui.key('k', { ctrlKey: true }); assert.equal(ui.open('#searchDialog'), true); assert.equal(ui.document.activeElement.id, 'searchInput');
  await ui.cancel('#searchDialog'); ui.get('#filterAll').focus(); await ui.key('ArrowRight'); assert.equal(ui.get('#filterHigh').getAttribute('aria-selected'), 'true');
  await ui.key('Home'); assert.equal(ui.get('#filterAll').getAttribute('aria-selected'), 'true');
});

test('DOM: search covers title, notes, list, completed tasks and empty result', async t => {
  const ui = await withApp(t);
  await ui.click('#searchTrigger');
  for (const query of ['桌面端','信息层级','工作计划','晨间散步']) { await ui.fill('#searchInput', query); assert.ok(ui.all('[data-search-edit]').length > 0, query); }
  await ui.fill('#searchInput', 'not-found-616525'); assert.match(ui.text('#searchResults'), /没有找到/);
  await ui.fill('#searchInput', '晨间散步'); await ui.click('[data-search-edit]'); assert.equal(ui.open('#searchDialog'), false); assert.equal(ui.open('#taskDialog'), true); assert.equal(ui.get('#taskTitle').value, '晨间散步 20 分钟');
});

test('DOM: HTML-looking task title and notes remain inert in task list and search', async t => {
  const ui = await withApp(t); const hostile = '<img src=x onerror="window.qaXss=1">';
  await ui.create(hostile, { taskNotes: '<script>window.qaXss=2</script>' });
  await ui.click('[data-view="all"]');
  assert.ok(ui.text('#taskList').includes(hostile)); assert.equal(ui.all('#taskList img').length, 0);
  await ui.click('#searchTrigger'); await ui.fill('#searchInput', 'img'); assert.equal(ui.all('#searchResults img').length, 0);
  assert.equal(ui.window.qaXss, undefined);
});

test('DOM: calendar filtering, month navigation, completed disclosure and all sort orders', async t => {
  const ui = await withApp(t);
  await ui.click('[data-view="today"]');
  await ui.click('#filterHigh'); assert.equal(ui.all('#taskList .task-row').length, 2);
  await ui.click('#filterAll'); await ui.click('[data-completed-toggle]'); assert.equal(ui.all('#taskList .task-row').length, 8);
  await ui.click('#calendarGrid [data-date="2026-10-14"]'); assert.deepEqual(pendingTitles(ui), ['梳理下一版产品需求']);
  await ui.click('#nextMonth'); assert.equal(ui.text('#monthTitle'), '2026年11月'); await ui.click('#prevMonth'); assert.equal(ui.text('#monthTitle'), '2026年10月');
  await ui.click('[data-view="all"]');
  for (const sort of ['created','title','date','smart']) {
    await ui.select('#sortSelect', sort);
    const rank = { high: 0, normal: 1, low: 2 };
    const compare = (a,b) => sort === 'created' ? b.created-a.created : sort === 'title' ? a.title.localeCompare(b.title,'zh-CN') : sort === 'date' ? (a.date||'9999').localeCompare(b.date||'9999')||a.time.localeCompare(b.time) : rank[a.priority]-rank[b.priority]||(a.date||'9999').localeCompare(b.date||'9999')||a.time.localeCompare(b.time);
    const pending = seed.tasks.filter(x => !x.done);
    const expected = [pending.filter(x=>x.priority==='high').sort(compare),pending.filter(x=>x.priority!=='high').sort(compare)].flat().map(x=>x.title);
    assert.deepEqual(pendingTitles(ui), expected, sort);
  }
});

test('DOM: create/rename/recolor list, duplicate rejection, delete transfer and undo', async t => {
  const ui = await withApp(t);
  await ui.click('#addProject'); await ui.fill('#projectName', 'QA 清单'); await ui.select('#projectColor', 'gray'); await ui.click('#saveProject');
  const list = ui.state().projects.find(x => x.name === 'QA 清单'); assert.ok(list); assert.equal(ui.text('#pageTitle'), 'QA 清单');
  await ui.create('QA 清单任务', { taskProject: list.id }); assert.equal(ui.state().tasks.find(x => x.title === 'QA 清单任务').project, list.id);
  await ui.click(`[data-project-edit="${list.id}"]`); await ui.fill('#projectName', '产品设计'); await ui.click('#saveProject'); assert.equal(ui.open('#projectDialog'), true); assert.match(ui.get('#projectName').validationMessage, /同名/);
  await ui.fill('#projectName', 'QA 改名'); await ui.select('#projectColor', 'green'); await ui.click('#saveProject');
  assert.equal(ui.state().projects.find(x=>x.id===list.id).color, 'green');
  await ui.click(`[data-project-edit="${list.id}"]`); await ui.click('#deleteProject'); assert.equal(ui.open('#confirmDialog'), true);
  await ui.click('#confirmCancel'); assert.equal(ui.state().projects.some(x=>x.id===list.id), true);
  await ui.click('#deleteProject'); await ui.select('#reassignProject', 'life'); await ui.click('#confirmAccept');
  assert.equal(ui.state().projects.some(x=>x.id===list.id), false); assert.equal(ui.state().tasks.find(x=>x.title==='QA 清单任务').project, 'life');
  await ui.click('#undoButton'); assert.equal(ui.state().projects.some(x=>x.id===list.id), true); assert.equal(ui.state().tasks.find(x=>x.title==='QA 清单任务').project, list.id);
});

test('DOM: default list is immutable while user lists remain editable and deletable', async t => {
  const state = makeEmpty(), defaultId = getDefaultProjectId(state);
  const original = structuredClone(state.projects.find(p => p.id === defaultId));
  state.projects = [original];
  const ui = await withApp(t, { state });
  assert.equal(ui.get(`[data-project-edit="${defaultId}"]`).hidden, true);
  await ui.click(`[data-project-edit="${defaultId}"]`);
  assert.equal(ui.open('#projectDialog'), false); assert.match(ui.text('#toastMessage'), /默认清单.*不能改名或删除/);
  assert.deepEqual(ui.state().projects, [original]);
  await ui.click('#addProject'); await ui.fill('#projectName', '可编辑清单'); await ui.click('#saveProject');
  const userId = ui.state().projects.find(p => p.name === '可编辑清单').id;
  assert.equal(ui.get(`[data-project-edit="${userId}"]`).hidden, false);
  await ui.click(`[data-project-edit="${userId}"]`); await ui.fill('#projectName', '已改名清单'); await ui.select('#projectColor', 'green'); await ui.click('#saveProject');
  assert.deepEqual(ui.state().projects.find(p => p.id === userId), { id: userId, name: '已改名清单', color: 'green' });
  await ui.click(`[data-project-edit="${userId}"]`); assert.equal(ui.get('#deleteProject').disabled, false);
  await ui.click('#deleteProject'); await ui.click('#confirmAccept');
  assert.deepEqual(ui.state().projects, [original]); assert.equal(getDefaultProjectId(ui.state()), defaultId);
});

test('DOM: JSON export captures an equivalent recoverable backup', async t => {
  const ui = await withApp(t); await ui.click('#settingsButton');
  assert.equal(ui.get('#globalShortcut').disabled, true); assert.match(ui.text('#nativeStatus'), /浏览器预览/);
  await ui.click('#exportData'); assert.equal(ui.downloads.length, 1); assert.match(ui.downloads[0].name, /拾序备份-2026-10-13.json/); assert.deepEqual(JSON.parse(await ui.downloadText()), ensureDefaultProject(normalizeState(seed)));
});

test('DOM: invalid import and canceled valid import never replace stored records', async t => {
  const ui = await withApp(t); const before = JSON.stringify(ui.state()); await ui.click('#settingsButton');
  await ui.import('{bad'); assert.match(ui.text('#toastMessage'), /JSON/); assert.equal(ui.open('#confirmDialog'), false); assert.equal(JSON.stringify(ui.state()), before);
  const invalid = structuredClone(seed); invalid.tasks[0].date = '2026-02-30'; await ui.import(JSON.stringify(invalid)); assert.match(ui.text('#toastMessage'), /日期/); assert.equal(JSON.stringify(ui.state()), before);
  await ui.import(JSON.stringify(makeEmpty())); assert.equal(ui.open('#confirmDialog'), true); await ui.click('#confirmCancel'); assert.equal(JSON.stringify(ui.state()), before);
});

test('DOM: confirmed import saves original backup; restore confirms and restores records', async t => {
  const ui = await withApp(t); const before = JSON.stringify(ui.state()); await ui.click('#settingsButton'); await ui.import(JSON.stringify(makeEmpty())); await ui.click('#confirmAccept');
  assert.equal(ui.state().tasks.length, 0); assert.equal(ui.window.localStorage.getItem(BACKUP_KEY), before); assert.equal(ui.open('#settingsDialog'), false);
  await ui.click('#settingsButton'); assert.equal(ui.get('#restoreBackup').hidden, false); await ui.click('#restoreBackup'); await ui.click('#confirmAccept'); assert.deepEqual(ui.state(), ensureDefaultProject(normalizeState(seed)));
});

test('DOM: quota failure keeps old records, leaves editor open and reports failure', async t => {
  const ui = await withApp(t); const before = JSON.stringify(ui.state());
  ui.window.Storage.prototype.setItem = () => { throw new Error('QA quota exceeded'); };
  await ui.create('QA 不可保存'); assert.equal(ui.open('#taskDialog'), true); assert.match(ui.text('#saveState'), /失败/); assert.match(ui.text('#toastMessage'), /quota/); assert.equal(JSON.stringify(ui.state()), before); assert.equal(ui.get('#taskTitle').value, 'QA 不可保存');
});

test('DOM: corrupted startup protects original data and valid import recovers', async t => {
  const raw = '{broken'; const ui = await withApp(t, { raw });
  assert.equal(ui.get('#newTask').disabled, true); assert.equal(ui.get('#storageAlert').hidden, false); assert.equal(ui.window.localStorage.getItem(KEY), raw);
  await ui.click('#settingsButton'); assert.equal(ui.get('#exportOriginal').hidden, false); await ui.click('#exportOriginal'); assert.equal(await ui.downloadText(), raw);
  await ui.import(JSON.stringify(seed)); await ui.click('#confirmAccept'); assert.deepEqual(ui.state(), ensureDefaultProject(normalizeState(seed))); assert.equal(ui.get('#newTask').disabled, false); assert.equal(ui.window.localStorage.getItem(BACKUP_KEY), raw);
});

test('DOM: restart creates a new runtime reading saved task edits', async t => {
  const first = await withApp(t); await first.create('QA 重启保留', { taskNotes: '重启后仍可读' }); const raw = first.window.localStorage.getItem(KEY); first.close();
  const second = await withApp(t, { raw }); assert.ok(second.state().tasks.some(x => x.title === 'QA 重启保留' && x.notes === '重启后仍可读')); await second.click('[data-view="all"]'); assert.ok(second.text('#taskList').includes('QA 重启保留'));
});

test('DOM: newer external write refreshes display and blocks stale editor save', async t => {
  const ui = await withApp(t); await ui.click(`.task-content[data-edit="${seed.tasks[0].id}"]`); await ui.fill('#taskTitle', 'stale edit');
  const newer = structuredClone(seed); newer.tasks[0].title = '另一窗口的新标题'; const raw = JSON.stringify(newer);
  ui.window.localStorage.setItem(KEY, raw); ui.window.dispatchEvent(new ui.window.StorageEvent('storage', { key: KEY, newValue: raw })); await flush();
  await ui.click('#saveTask'); assert.equal(ui.open('#taskDialog'), true); assert.match(ui.text('#toastMessage'), /重新打开/); assert.equal(ui.state().tasks[0].title, '另一窗口的新标题');
});

test('DOM: mobile navigation closes, keyboard returns focus, compact calendar works', async t => {
  const ui = await withApp(t, { width: 390 }); assert.equal(ui.get('#sidebar').inert, true);
  await ui.click('#menuToggle'); assert.equal(ui.get('#menuToggle').getAttribute('aria-expanded'), 'true'); assert.equal(ui.get('#sidebar').inert, false);
  await ui.click('[data-view="all"]'); assert.equal(ui.get('#menuToggle').getAttribute('aria-expanded'), 'false'); assert.equal(ui.get('#sidebar').inert, true);
  await ui.click('#menuToggle'); await ui.key('Escape'); assert.equal(ui.document.activeElement.id, 'menuToggle'); assert.equal(ui.get('#menuToggle').getAttribute('aria-expanded'), 'false');
  await ui.click('#calendarButton'); assert.equal(ui.open('#calendarDialog'), true); await ui.click('#mobileCalendarGrid [data-date="2026-10-14"]'); assert.equal(ui.open('#calendarDialog'), false); assert.deepEqual(pendingTitles(ui), ['梳理下一版产品需求']);
});

test('DOM: valid external recovery re-enables persistence after a corrupt event', async t => {
  const ui = await withApp(t);
  ui.window.localStorage.setItem(KEY, '{broken-external');
  ui.window.dispatchEvent(new ui.window.StorageEvent('storage', { key: KEY, newValue: '{broken-external' })); await flush();
  assert.equal(ui.get('#newTask').disabled, true);
  const raw = JSON.stringify(seed); ui.window.localStorage.setItem(KEY, raw);
  ui.window.dispatchEvent(new ui.window.StorageEvent('storage', { key: KEY, newValue: raw })); await flush();
  assert.equal(ui.get('#newTask').disabled, false);
  await ui.create('QA 外部恢复后可保存'); assert.equal(ui.open('#taskDialog'), false); assert.ok(ui.state().tasks.some(x=>x.title==='QA 外部恢复后可保存'));
});

test('DOM: corrupt external bytes can be exported and backed up during explicit recovery', async t => {
  const ui = await withApp(t); const raw = '{exact-external-corruption';
  ui.window.localStorage.setItem(KEY, raw); ui.window.dispatchEvent(new ui.window.StorageEvent('storage', { key: KEY, newValue: raw })); await flush();
  await ui.click('#settingsButton'); await ui.click('#exportOriginal'); assert.equal(await ui.downloadText(), raw);
  await ui.import(JSON.stringify(seed)); await ui.click('#confirmAccept'); assert.deepEqual(ui.state(), ensureDefaultProject(normalizeState(seed))); assert.equal(ui.window.localStorage.getItem(BACKUP_KEY), raw);
});

test('DOM: new empty installation exports valid empty data without loading demo', async t => {
  const ui = await withApp(t, { state: null }); await ui.click('#settingsButton'); await ui.click('#exportData');
  assert.deepEqual(JSON.parse(await ui.downloadText()), makeEmpty()); assert.equal(ui.state(), null);
});

const nativeState = () => ({ state: structuredClone(seed), settings: { globalShortcut: 'Alt+M', closeToTray: true, startAtLogin: false }, runtime: { trayAvailable: true, shortcutRegistered: true, storageWritable: true, warnings: [] } });

test('DOM protocol mock: pending native save freezes inputs and quit waits for completion', async t => {
  let finishSave;
  const ui = await withApp(t, { native: async command => {
    if (command === 'load_state') return nativeState();
    if (command === 'save_state') return new Promise(resolve => { finishSave = resolve; });
    if (command === 'quit_app') return null;
    throw new Error(`Unexpected native command ${command}`);
  } });
  await ui.create('QA native pending'); assert.equal(ui.get('#taskTitle').disabled, true); assert.equal(ui.get('#taskNotes').disabled, true); assert.equal(ui.get('#saveTask').disabled, true); assert.match(ui.text('#saveState'), /正在保存/);
  await ui.cancel('#taskDialog'); assert.equal(ui.open('#taskDialog'), true);
  await ui.emitNative('quit-requested'); assert.equal(ui.nativeCalls.some(x=>x.command==='quit_app'), false);
  finishSave(); await flush();
  assert.equal(ui.open('#taskDialog'), false); assert.equal(ui.get('#taskTitle').disabled, false);
  if (ui.open('#confirmDialog')) await ui.click('#confirmAccept');
  assert.equal(ui.nativeCalls.filter(x=>x.command==='quit_app').length, 1);
});

test('DOM protocol mock: native runtime warnings are visible and retained in settings', async t => {
  const ui = await withApp(t, { native: async command => { if (command === 'load_state') return nativeState(); throw new Error(command); } });
  await ui.emitNative('native-warning', 'QA 托盘不可用'); assert.match(ui.text('#toastMessage'), /托盘不可用/);
  await ui.click('#settingsButton'); assert.match(ui.text('#runtimeWarnings'), /托盘不可用/);
});

test('DOM protocol mock: failed settings do not poison later discard-and-quit', async t => {
  const ui = await withApp(t, { native: async command => {
    if (command === 'load_state') return nativeState();
    if (command === 'update_settings') throw new Error('QA shortcut conflict');
    if (command === 'quit_app') return null;
    throw new Error(command);
  } });
  await ui.click('#settingsButton'); await ui.fill('#globalShortcut', 'Ctrl+Shift+Space'); await ui.click('#saveSettings'); assert.equal(ui.open('#settingsDialog'), true); assert.match(ui.text('#settingsError'), /conflict/);
  await ui.emitNative('quit-requested'); assert.equal(ui.open('#confirmDialog'), true); await ui.click('#confirmAccept'); assert.equal(ui.nativeCalls.filter(x=>x.command==='quit_app').length, 1);
});

test('DOM protocol mock: settings saved stays success when runtime refresh fails', async t => {
  let loads = 0;
  const ui = await withApp(t, { native: async (command, args) => {
    if (command === 'load_state') { if (++loads === 1) return nativeState(); throw new Error('QA runtime refresh failed'); }
    if (command === 'update_settings') return args.settings;
    throw new Error(command);
  } });
  await ui.click('#settingsButton'); await ui.fill('#globalShortcut', 'Ctrl+Shift+Space'); await ui.click('#saveSettings');
  assert.equal(ui.open('#settingsDialog'), false); assert.match(ui.text('#toastMessage'), /设置已保存/); assert.match(ui.text('#toastMessage'), /无法重新确认/);
  await ui.click('#settingsButton'); assert.equal(ui.get('#globalShortcut').value, 'Ctrl+Shift+Space');
});

test('DOM protocol mock: pending settings freeze until backend resolves', async t => {
  let finishSettings;
  const ui = await withApp(t, { native: async (command, args) => {
    if (command === 'load_state') return nativeState();
    if (command === 'update_settings') return new Promise(resolve => { finishSettings = () => resolve(args.settings); });
    throw new Error(command);
  } });
  await ui.click('#settingsButton'); await ui.fill('#globalShortcut', 'Ctrl+Shift+Space'); await ui.click('#saveSettings');
  assert.equal(ui.get('#globalShortcut').disabled, true); assert.equal(ui.get('#closeToTray').disabled, true); assert.equal(ui.get('#saveSettings').disabled, true);
  await ui.cancel('#settingsDialog'); assert.equal(ui.open('#settingsDialog'), true);
  finishSettings(); await flush(); assert.equal(ui.open('#settingsDialog'), false);
});

const windowNative = maximized => async command => {
  if (command === 'load_state') return nativeState();
  if (command === 'window_is_maximized') return maximized;
  if (['window_minimize', 'window_toggle_maximize', 'window_close'].includes(command)) return null;
  throw new Error(command);
};

test('DOM: fused window controls render in native, stay hidden in browser preview', async t => {
  const ui = await withApp(t, { native: windowNative(false) });
  assert.equal(ui.get('#windowControls').hidden, false);
  assert.ok(ui.get('#windowControls').classList.contains('is-native'));
  for (const id of ['#winMinimize', '#winToggleMax', '#winClose']) assert.ok(ui.get(`${id} svg`), id);
  assert.equal(ui.get('#winToggleMax').getAttribute('aria-label'), '最大化');
  const preview = await withApp(t);
  assert.equal(preview.get('#windowControls').hidden, true);
});

test('DOM: window controls and Electron breadcrumb double-click toggle maximize without affecting buttons', async t => {
  const ui = await withApp(t, { native: windowNative(false), electron: true });
  await ui.click('#winMinimize'); await ui.click('#winToggleMax'); await ui.click('#winClose');
  ui.get('.topbar').dispatchEvent(new ui.window.MouseEvent('dblclick', { bubbles: true }));
  await flush();
  for (const cmd of ['window_minimize', 'window_toggle_maximize', 'window_close']) assert.ok(ui.nativeCalls.some(x => x.command === cmd), cmd);
  assert.equal(ui.nativeCalls.filter(x => x.command === 'window_toggle_maximize').length, 1, 'Electron handles draggable-region double-click natively');
  ui.get('#breadcrumbTitle').dispatchEvent(new ui.window.MouseEvent('dblclick', { bubbles: true }));
  await flush();
  assert.equal(ui.nativeCalls.filter(x => x.command === 'window_toggle_maximize').length, 2, 'Electron breadcrumb toggles maximize');
  const count = ui.nativeCalls.filter(x => x.command === 'window_toggle_maximize').length;
  ui.get('#winToggleMax').dispatchEvent(new ui.window.MouseEvent('dblclick', { bubbles: true }));
  await flush();
  assert.equal(ui.nativeCalls.filter(x => x.command === 'window_toggle_maximize').length, count, 'button double-click is not a titlebar double-click');
  const tauri = await withApp(t, { native: windowNative(false) });
  tauri.get('.topbar').dispatchEvent(new tauri.window.MouseEvent('dblclick', { bubbles: true }));
  await flush();
  assert.equal(tauri.nativeCalls.filter(x => x.command === 'window_toggle_maximize').length, 0, 'Tauri owns its drag-region double-click');
});

test('DOM: maximized native state restyles toggle and removes window rounding', async t => {
  const ui = await withApp(t, { native: windowNative(true) });
  assert.ok(ui.window.document.body.classList.contains('is-maximized'));
  assert.equal(ui.get('#winToggleMax').getAttribute('aria-label'), '还原');
});
