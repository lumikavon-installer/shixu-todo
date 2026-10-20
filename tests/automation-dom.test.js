import test from 'node:test';
import assert from 'node:assert/strict';
import { app, flush } from './dom-harness.js';
import { makeEmpty } from '../src/model.js';

function task(id, title) {
  return { id, title, project: 'default', priority: 'normal', date: '', time: '', notes: '', done: false, created: 1, completedAt: null, reminderAt: null };
}
async function setup(t, deferSave = false) {
  let state = makeEmpty(), revision = 0, release;
  const ui = await app({ native: async (command, args) => {
    if (command === 'load_state') return { state: structuredClone(state), revision, settings: {}, runtime: { revision, warnings: [], storageWritable: true } };
    if (command === 'window_is_maximized') return false;
    if (command === 'save_state') {
      if (args.expectedRevision !== revision) throw new Error('记录版本已更新');
      state = structuredClone(args.state); revision++;
      const saved = { revision };
      if (deferSave) return new Promise(resolve => { release = () => resolve(saved); });
      return saved;
    }
  } });
  t.after(() => ui.close());
  return { ui, current: () => state, revision: () => revision,
    external(action) { action(state); revision++; }, release: () => release() };
}

test('external automation change refreshes records and statistics without modifying an open draft', async t => {
  const h = await setup(t), { ui } = h;
  await ui.click('#newTask'); await ui.fill('#taskTitle', '未保存草稿');
  h.external(state => state.tasks.push(task('remote', '工具新增任务')));
  await ui.emitNative('state-changed', { revision: h.revision() });
  assert.equal(ui.open('#taskDialog'), true);
  assert.equal(ui.get('#taskTitle').value, '未保存草稿');
  await ui.cancel('#taskDialog'); await ui.click('#confirmAccept');
  assert.match(ui.text('#taskList'), /工具新增任务/);
  await ui.click('[data-view="statistics"]');
  assert.equal(ui.all('[data-calendar-period]').length, 3);
  assert.equal(ui.text('[data-calendar-period="day"] h2'), '本日');
  assert.equal(ui.text('[data-calendar-period="week"] h2'), '本周');
  assert.equal(ui.text('[data-calendar-period="month"] h2'), '本月');
  assert.deepEqual(ui.errors, []);
});

test('external changes invalidate an existing editor instead of allowing stale record overwrite', async t => {
  const h = await setup(t), { ui } = h;
  await ui.create('原任务');
  const id = h.current().tasks[0].id;
  await ui.click(`.task-content[data-edit="${id}"]`);
  await ui.fill('#taskTitle', '本地未保存修改');
  h.external(state => { state.tasks[0].notes = '来自工具的新备注'; });
  await ui.emitNative('state-changed', { revision: h.revision() });
  await ui.click('#saveTask');
  assert.equal(ui.open('#taskDialog'), true);
  assert.equal(h.current().tasks[0].title, '原任务');
  assert.equal(h.current().tasks[0].notes, '来自工具的新备注');
  assert.match(ui.text('#toastMessage'), /新修改|版本|重新/);
  assert.deepEqual(ui.errors, []);
});

test('automation events arriving during a delayed UI save cannot be replaced by its older response', async t => {
  const h = await setup(t, true), { ui } = h;
  await ui.click('#newTask'); await ui.fill('#taskTitle', '界面新增');
  ui.get('#saveTask').click(); await flush();
  h.external(state => state.tasks.push(task('external-during-save', '同时新增')));
  await ui.emitNative('state-changed', { revision: h.revision() });
  h.release(); await flush(); await flush();
  assert.equal(h.current().tasks.length, 2);
  assert.match(ui.text('#taskList'), /界面新增/);
  assert.match(ui.text('#taskList'), /同时新增/);
  assert.equal(ui.open('#taskDialog'), false);
  assert.deepEqual(ui.errors, []);
});


test('discarded refresh responses cannot grant a new revision to an old UI snapshot on save retry', async t => {
  let state = makeEmpty(), revision = 0, loads = 0, firstRefresh, secondRefresh;
  const attempts = [];
  const ui = await app({ native: async (command, args) => {
    if (command === 'load_state') {
      loads++;
      const value = { state: structuredClone(state), revision, settings: {}, runtime: { warnings: [], storageWritable: true, revision } };
      if (loads === 2) return new Promise(resolve => { firstRefresh = () => resolve(value); });
      if (loads === 3) return new Promise(resolve => { secondRefresh = () => resolve(value); });
      return value;
    }
    if (command === 'window_is_maximized') return false;
    if (command === 'save_state') {
      attempts.push(args.expectedRevision);
      if (args.expectedRevision !== revision) throw new Error('记录版本已更新');
      state = structuredClone(args.state); revision++;
      return { revision };
    }
  } });
  t.after(() => ui.close());
  await ui.click('#newTask'); await ui.fill('#taskTitle', '不能覆盖新任务的草稿');
  state.tasks.push(task('external-kept', '必须保留的外部任务')); revision++;
  await ui.emitNative('state-changed', { revision });
  await ui.click('#saveTask'); // expectedRevision 0 correctly fails against host revision 1
  firstRefresh(); await flush(); // response is discarded because lastSave changed
  assert.equal(typeof secondRefresh, 'function');
  await ui.click('#saveTask'); // must still use 0 until the matching state is accepted
  assert.deepEqual(attempts, [0, 0]);
  assert.equal(state.tasks[0].id, 'external-kept');
  secondRefresh(); await flush();
  assert.match(ui.text('#taskList'), /必须保留的外部任务/);
  assert.equal(ui.get('#taskTitle').value, '不能覆盖新任务的草稿');
  assert.deepEqual(ui.errors, []);
});
